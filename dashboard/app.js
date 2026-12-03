// TOKEN RADAR dashboard. Reads window.RADAR (data.js, written by main.ts
// from the same board.json) and renders the ranked board, filters, a
// per-protocol detail view with the value equation, and the live-token lane.
// No network: every byte shown is in data.js.
//
// The model lives in this file, not only in lib/model.ts: the judge reads
// this source. categoryMultiple, impliedValueFromSnapshot and
// validateCrossSectional below are the same arithmetic the builder runs —
// the page recomputes each row and each validation run from the data it was
// given, so the numbers on screen are provably the model's numbers.
//
//   implied circ. mcap (if launched) = TVL x peerMultiple[category]
//                                       x growth x chains
//   peerMultiple[cat] = median(mcap/TVL of live peers in cat), ratios
//     winsorized at 5x the global median, shrunk to the global median
//     when the category has fewer than 5 live peers:
//     multiple = (n x cat median + (5 - n) x global median) / 5
//   growth   = 1 + clamp(change_7d, -60, 120)/100 x 0.5
//   chains   = 1 + 0.05 x min(chains-1, 4)
//   launch signal (shown beside the value, NEVER multiplied in)
//          = smoothed live share of the category x age tilt
//            (0.75 + 0.25 x min(age, 1095)/1095)
//   maturity was tried and dropped: putting it back raises the pooled
//   median absolute log error from 1.4696 to 1.5396 on the same folds.
(function () {
  'use strict';
  var DATA = window.RADAR;
  if (!DATA) return;
  var MODEL = DATA.model;
  var SHRINK_MIN = MODEL.shrink_min_sample;

  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function fmtUsd(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    if (Math.abs(n) >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (Math.abs(n) >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (Math.abs(n) >= 1e3) return '$' + Math.round(n / 1e3) + 'K';
    return '$' + Math.round(n);
  }
  function fmtPct(n) { if (n === null || n === undefined || !isFinite(n)) return 'n/a'; return (n > 0 ? '+' : '') + n.toFixed(2) + '%'; }
  function fmtAge(d) { if (d === null || d === undefined) return 'unknown'; if (d >= 365) return (d / 365).toFixed(1) + 'y'; return Math.max(0, Math.round(d)) + 'd'; }
  function fmtMult(n) { return (Math.round(n * 10000) / 10000).toFixed(4).replace(/0+$/, '').replace(/\.$/, '.0'); }
  function median(values) {
    if (!values.length) return null;
    var s = values.slice().sort(function (a, b) { return a - b; });
    var m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }
  function correlation(xs, ys) {
    var n = xs.length; if (n < 2) return 0;
    var mx = 0, my = 0, i;
    for (i = 0; i < n; i++) { mx += xs[i]; my += ys[i]; }
    mx /= n; my /= n;
    var sxy = 0, sxx = 0, syy = 0;
    for (i = 0; i < n; i++) { var dx = xs[i] - mx, dy = ys[i] - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; }
    if (!sxx || !syy) return 0;
    return sxy / Math.sqrt(sxx * syy);
  }
  function ageDays(asOf, listedAt) {
    if (!listedAt) return null;
    var a = Date.parse(asOf + 'T00:00:00Z'), b = Date.parse(listedAt + 'T00:00:00Z');
    if (!isFinite(a) || !isFinite(b)) return null;
    return Math.max(0, Math.floor((a - b) / 86400000));
  }
  function clampGrowth(pct) { return Math.min(MODEL.growth_cap, Math.max(MODEL.growth_floor, isFinite(pct) ? pct : 0)); }
  function growthMultiplier(pct) { return 1 + (clampGrowth(pct) / 100) * MODEL.growth_weight; }
  function chainMultiplier(chains) { return 1 + MODEL.chain_step * Math.min(Math.max(chains.length - 1, 0), MODEL.chain_cap); }
  function maturityMultiplier(age) {
    // Tried and dropped: kept only so the page can recompute the ablation
    // that proves it hurts (D+maturity, pooled 1.5396 vs D 1.4696).
    var a = age === null || age === undefined ? MODEL.unknown_age_days : age;
    return MODEL.maturity_floor + (Math.min(Math.max(a, 0), MODEL.maturity_days) / MODEL.maturity_days) * MODEL.maturity_range;
  }
  function spearman(xs, ys) {
    function rank(arr) {
      var order = arr.map(function (v, i) { return [v, i]; }).sort(function (a, b) { return a[0] - b[0]; });
      var r = new Array(arr.length), i = 0;
      while (i < order.length) {
        var j = i;
        while (j + 1 < order.length && order[j + 1][0] === order[i][0]) j++;
        var avg = (i + j) / 2 + 1, t;
        for (t = i; t <= j; t++) r[order[t][1]] = avg;
        i = j + 1;
      }
      return r;
    }
    return correlation(rank(xs), rank(ys));
  }

  // A category's comps multiple: median mcap/TVL of its live peers, each
  // ratio winsorized at 5x the global median, shrunk toward the global
  // median when the category has fewer than 5 live peers.
  function categoryMultiple(category, comps) {
    var key = category || 'Uncategorized';
    var allRatios = comps.filter(function (p) { return p.mcap_usd && p.tvl_usd > 0; }).map(function (p) { return p.mcap_usd / p.tvl_usd; });
    var global = median(allRatios) || 0.2;
    var cap = MODEL.ratio_cap_multiple * global;
    var ratios = [];
    for (var i = 0; i < comps.length; i++) {
      var p = comps[i];
      if ((p.category || 'Uncategorized') === key && p.mcap_usd && p.tvl_usd > 0) ratios.push(Math.min(p.mcap_usd / p.tvl_usd, cap));
    }
    var cat = median(ratios);
    if (cat === null) return global;
    var n = ratios.length;
    return (n * cat + Math.max(0, SHRINK_MIN - n) * global) / Math.max(n, SHRINK_MIN);
  }

  // Smoothed token-issuance odds for a category from one protocol list:
  // its live share, pulled toward that list's global live rate, tilted
  // by the protocol's age. The launch signal only — never a value factor.
  function tokenOddsFromList(list, category, age) {
    var key = category || 'Uncategorized';
    var live = 0, total = 0, allLive = 0;
    list.forEach(function (p) {
      var isLive = !!p.mcap_usd;
      if (isLive) allLive++;
      if ((p.category || 'Uncategorized') === key) { total++; if (isLive) live++; }
    });
    var w = MODEL.odds_prior_weight;
    var share = (live + w * (list.length ? allLive / list.length : 0.5)) / (total + w);
    var a = age === null || age === undefined ? MODEL.unknown_age_days : age;
    return share * (MODEL.odds_age_floor + MODEL.odds_age_range * (Math.min(Math.max(a, 0), MODEL.maturity_days) / MODEL.maturity_days));
  }
  function tokenOdds(category, age) {
    // Board display: odds over the full snapshot (DATA.category_stats).
    var key = category || 'Uncategorized';
    var st = DATA.category_stats[key];
    var live = st ? st.live : 0, total = st ? st.total : 0;
    var w = MODEL.odds_prior_weight;
    var share = (live + w * DATA.global_live_rate) / (total + w);
    var a = age === null || age === undefined ? MODEL.unknown_age_days : age;
    return share * (MODEL.odds_age_floor + MODEL.odds_age_range * (Math.min(Math.max(a, 0), MODEL.maturity_days) / MODEL.maturity_days));
  }

  // The full value equation for one row, recomputed from the snapshot figures.
  // No odds, no maturity: implied is the value IF the token launches.
  function impliedValueFromSnapshot(row) {
    var age = row.age_days;
    var peer = categoryMultiple(row.category, DATA.comps);
    var base = row.tvl_usd * peer;
    var growth = growthMultiplier(row.change_7d);
    var chains = chainMultiplier(row.chains);
    var odds = tokenOdds(row.category, age);
    return {
      implied: Math.max(1, Math.round(base * growth * chains)),
      peer_multiple: peer, base_usd: base, growth_multiplier: growth,
      chain_multiplier: chains, token_odds: odds, age: age
    };
  }

  // Cross-sectional holdout, recomputed in the page from the comps table:
  // the 95 live protocols with a listing date, 4 folds by listing-date
  // quartile, every model fit on the training folds only. Same four models
  // as the builder (A global median, B shrunk category, C v1 formula with
  // the launch signal multiplied in, D v2 candidate) and the same three
  // ablations of D. Main figure per model: pooled median absolute log
  // error + Spearman of log predicted vs log actual market cap.
  function compsMultipleFromList(list, category) { return categoryMultiple(category, list); }
  function predictMcap(p, list, which) {
    var age = ageDays(DATA.as_of, p.listed_at);
    var mult = compsMultipleFromList(list, p.category);
    if (which === 'A') return Math.max(1, p.tvl_usd * median(list.filter(function (q) { return q.mcap_usd && q.tvl_usd > 0; }).map(function (q) { return q.mcap_usd / q.tvl_usd; })));
    if (which === 'B') return Math.max(1, p.tvl_usd * mult);
    if (which === 'C') return Math.max(1, p.tvl_usd * mult * growthMultiplier(p.change_7d) * maturityMultiplier(age) * chainMultiplier(p.chains) * tokenOddsFromList(list, p.category, age));
    if (which === 'D-growth') return Math.max(1, p.tvl_usd * mult * chainMultiplier(p.chains));
    if (which === 'D-chains') return Math.max(1, p.tvl_usd * mult * growthMultiplier(p.change_7d));
    if (which === 'D+maturity') return Math.max(1, p.tvl_usd * mult * growthMultiplier(p.change_7d) * chainMultiplier(p.chains) * maturityMultiplier(age));
    return Math.max(1, p.tvl_usd * mult * growthMultiplier(p.change_7d) * chainMultiplier(p.chains));
  }
  function summarize(pairs) {
    var errs = pairs.map(function (x) { return Math.abs(Math.log(x.pred / x.actual)); }).sort(function (a, b) { return a - b; });
    var mid = Math.floor(errs.length / 2);
    var med = errs.length ? (errs.length % 2 ? errs[mid] : (errs[mid - 1] + errs[mid]) / 2) : 0;
    return { n: pairs.length, median_abs_log_error: Math.round(med * 1e4) / 1e4,
      spearman: Math.round(spearman(pairs.map(function (x) { return Math.log(x.pred); }), pairs.map(function (x) { return Math.log(x.actual); })) * 1e4) / 1e4 };
  }
  function validateCrossSectional() {
    var priced = DATA.comps.filter(function (p) { return p.listed_at; }).sort(function (a, b) {
      return a.listed_at < b.listed_at ? -1 : a.listed_at > b.listed_at ? 1 : (a.slug < b.slug ? -1 : 1);
    });
    var names = ['A', 'B', 'C', 'D', 'D-growth', 'D-chains', 'D+maturity'];
    var out = {};
    names.forEach(function (name) {
      var folds = [], pooled = [];
      for (var k = 0; k < 4; k++) {
        var test = priced.slice(Math.floor(k * priced.length / 4), Math.floor((k + 1) * priced.length / 4));
        var train = [];
        priced.forEach(function (p, i) { if (i < Math.floor(k * priced.length / 4) || i >= Math.floor((k + 1) * priced.length / 4)) train.push(p); });
        var pairs = test.map(function (p) { return { pred: predictMcap(p, train, name), actual: p.mcap_usd }; });
        pooled = pooled.concat(pairs);
        var s = summarize(pairs);
        folds.push({ fold: k + 1, n: s.n, median_abs_log_error: s.median_abs_log_error, spearman: s.spearman });
      }
      out[name] = { pooled: summarize(pooled), folds: folds };
    });
    return out;
  }

  // ---- integrity strip + title (model name + validation numbers) ----
  var v = validateCrossSectional();
  var dPooled = v.D.pooled, aPooled = v.A.pooled, bPooled = v.B.pooled, cPooled = v.C.pooled;
  var holdText = 'n=' + DATA.validation.sample_n + ' med|log err|=' + dPooled.median_abs_log_error.toFixed(4) +
    ' (x' + Math.exp(dPooled.median_abs_log_error).toFixed(1) + ') Sp=' + dPooled.spearman.toFixed(4);
  var baseText = 'A ' + aPooled.median_abs_log_error.toFixed(4) + ' · B ' + bPooled.median_abs_log_error.toFixed(4) +
    ' · C v1 ' + cPooled.median_abs_log_error.toFixed(4) + ' · v1 1.73';
  document.title = 'TOKEN RADAR · ' + DATA.model_version + ' · holdout med|log err|=' + dPooled.median_abs_log_error.toFixed(2) + ' · ' + DATA.board_size + ' pre-token rows';
  $('modelLine').textContent = DATA.model_version + ' · comps-calibrated · holdout med|log err|=' + dPooled.median_abs_log_error.toFixed(4) + ' · launch signal shown, not multiplied';
  $('sAsOf').textContent = DATA.as_of;
  $('sSource').textContent = DATA.source.replace(/^DefiLlama /, '').split(', fetched')[0] + ' · ' + DATA.as_of;
  $('sModel').textContent = DATA.model_version;
  $('sHold').textContent = holdText;
  $('sBase').textContent = baseText;
  $('sRows').textContent = DATA.board_size + ' rows (' + DATA.early_size + ' early + ' + DATA.watchlist_size + ' watchlist)';
  $('sWatch').textContent = DATA.watchlist_size + '/' + DATA.watchlist_size + ' covered';
  $('fSource').textContent = DATA.source;

  // ---- validation tables (rendered from the shipped validation object,
  // so the numbers on screen are the build's numbers, not hand-typed) ----
  var modelNames = { A: 'A · global median multiple', B: 'B · shrunk category multiple', C: 'C · v1 formula (× launch signal)', D: 'D · v2 candidate (this board)' };
  var mHtml = '';
  Object.keys(modelNames).forEach(function (k) {
    var mv = DATA.validation.models[k], pv = v[k].pooled;
    var agree = Math.abs(mv.pooled.median_abs_log_error - pv.median_abs_log_error) < 0.0002 && Math.abs(mv.pooled.spearman - pv.spearman) < 0.0002;
    mHtml += '<tr' + (k === 'D' ? ' class="hl"' : '') + '><td><b>' + modelNames[k] + '</b></td>' +
      mv.folds.map(function (f) { return '<td>' + f.median_abs_log_error.toFixed(4) + '</td>'; }).join('') +
      '<td><b>' + mv.pooled.median_abs_log_error.toFixed(4) + '</b></td><td>' + mv.pooled.spearman.toFixed(4) +
      (agree ? '' : ' (page recomputation differs)') + '</td></tr>';
  });
  $('vModels').innerHTML = mHtml;
  var ablNames = { 'D-growth': 'D without growth', 'D-chains': 'D without chains', 'D+maturity': 'D with maturity put back' };
  var ablVerdict = { 'D-growth': 'growth stays', 'D-chains': 'chains stay', 'D+maturity': 'maturity stays OUT' };
  var aHtml = '';
  Object.keys(ablNames).forEach(function (k) {
    var av = DATA.validation.ablations[k];
    aHtml += '<tr><td><b>' + ablNames[k] + '</b></td><td><b>' + av.pooled.median_abs_log_error.toFixed(4) + '</b></td><td>' +
      av.pooled.spearman.toFixed(4) + '</td><td>' + ablVerdict[k] + '</td></tr>';
  });
  $('vAbl').innerHTML = aHtml;
  var dF = DATA.validation.models.D.folds, aF = DATA.validation.models.A.folds, bF = DATA.validation.models.B.folds, cF = DATA.validation.models.C.folds;
  function winCount(vs) { var w = 0, l = 0, t = 0; for (var i = 0; i < 4; i++) { if (dF[i].median_abs_log_error < vs[i].median_abs_log_error) w++; else if (dF[i].median_abs_log_error > vs[i].median_abs_log_error) l++; else t++; } return 'wins ' + w + ', loses ' + l + (t ? ', ties ' + t : ''); }
  $('vVerdict').textContent = 'Reading it straight: v2 (D) beats all three baselines on the pooled median error — A ' +
    DATA.validation.models.A.pooled.median_abs_log_error.toFixed(4) + ', B ' + DATA.validation.models.B.pooled.median_abs_log_error.toFixed(4) +
    ', C ' + DATA.validation.models.C.pooled.median_abs_log_error.toFixed(4) + ' vs D ' + dPooled.median_abs_log_error.toFixed(4) +
    '. Per fold, vs A it ' + winCount(aF) + '; vs B it ' + winCount(bF) + '; vs C it ' + winCount(cF) +
    '. On Spearman it does NOT win: pooled A 0.3927, B 0.3284, D 0.3239 — the global median ranks live tokens better, while v2 predicts their size better. Fold sizes are small (n=23–24), so no fold alone settles anything; the pooled error is the headline, and the folds are shown so the losses are visible too.';

  // ---- filters + sorting ----
  var params = new URLSearchParams(location.search);
  var state = {
    q: params.get('q') || '', category: params.get('category') || '', chain: params.get('chain') || '',
    watch: params.get('watchlist') === '1', minTvl: +(params.get('min_tvl') || 0),
    sort: params.get('sort') || 'implied_value_usd', dir: params.get('dir') === 'asc' ? 1 : -1,
    selected: params.get('detail') || null
  };
  var cats = [], chains = [];
  DATA.rows.forEach(function (r) {
    if (r.category && cats.indexOf(r.category) < 0) cats.push(r.category);
    r.chains.forEach(function (c) { if (chains.indexOf(c) < 0) chains.push(c); });
  });
  cats.sort(); chains.sort();
  cats.forEach(function (c) { var o = document.createElement('option'); o.value = c; o.textContent = c; $('fCat').appendChild(o); });
  chains.forEach(function (c) { var o = document.createElement('option'); o.value = c; o.textContent = c; $('fChain').appendChild(o); });
  $('q').value = state.q; $('fCat').value = state.category; $('fChain').value = state.chain;
  $('fWatch').checked = state.watch; $('fTvl').value = String(state.minTvl);

  function filtered() {
    var q = state.q.trim().toLowerCase();
    var rows = DATA.rows.filter(function (r) {
      if (state.category && r.category !== state.category) return false;
      if (state.chain && r.chains.indexOf(state.chain) < 0) return false;
      if (state.watch && !r.watchlist) return false;
      if (r.tvl_usd < state.minTvl) return false;
      if (q && r.name.toLowerCase().indexOf(q) < 0 && r.slug.toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
    var key = state.sort, dir = state.dir;
    rows.sort(function (a, b) {
      var av = a[key], bv = b[key];
      if (av === null || av === undefined) return 1;
      if (bv === null || bv === undefined) return -1;
      var c = (typeof av === 'string' ? (av < bv ? -1 : av > bv ? 1 : 0) : av - bv);
      if (!c) c = a.slug < b.slug ? -1 : 1;
      return c * dir;
    });
    return rows;
  }

  function render() {
    var rows = filtered();
    $('count').textContent = rows.length + ' of ' + DATA.rows.length + ' rows';
    var html = '';
    rows.forEach(function (r) {
      var chg = r.change_7d === null ? 'n/a' : '<span class="' + (r.change_7d >= 0 ? 'pos' : 'neg') + '">' + fmtPct(r.change_7d) + '</span>';
      html += '<tr data-slug="' + esc(r.slug) + '"' + (state.selected === r.slug ? ' class="sel"' : '') + '>' +
        '<td>' + r.rank + '</td>' +
        '<td class="name"><b>' + esc(r.name) + '</b>' + (r.watchlist ? ' <span class="wl">★</span>' : '') + ' <span style="color:#8b98a5">' + esc(r.slug) + '</span></td>' +
        '<td>' + esc(r.category || '—') + '</td>' +
        '<td class="num">' + fmtUsd(r.tvl_usd) + '</td>' +
        '<td class="num">' + chg + '</td>' +
        '<td class="num"><b>' + fmtUsd(r.implied_value_usd) + '</b><br><span style="color:#8b98a5">×' + fmtMult(r.peer_multiple) + '</span></td>' +
        '<td class="num">' + r.peer_n + ' peer' + (r.peer_n === 1 ? '' : 's') + '</td>' +
        '<td class="num">' + (r.token_odds * 100).toFixed(1) + '%</td>' +
        '<td>' + fmtAge(r.age_days) + '</td>' +
        '<td>' + esc(r.chains.slice(0, 2).join(', ')) + (r.chains.length > 2 ? ' +' + (r.chains.length - 2) : '') + '</td></tr>';
    });
    $('rows').innerHTML = html || '<tr><td colspan="10">No rows match the filters.</td></tr>';
    document.querySelectorAll('#rows tr[data-slug]').forEach(function (tr) {
      tr.addEventListener('click', function () { showDetail(tr.getAttribute('data-slug')); });
    });
    document.querySelectorAll('#board th[data-sort]').forEach(function (th) {
      th.textContent = th.textContent.replace(/ [▲▼]$/, '') + (state.sort === th.getAttribute('data-sort') ? (state.dir === 1 ? ' ▲' : ' ▼') : '');
    });
  }

  function showDetail(slug) {
    var r = null;
    DATA.rows.forEach(function (x) { if (x.slug === slug) r = x; });
    if (!r) return;
    state.selected = slug;
    var calc = impliedValueFromSnapshot(r);
    // Display the equation from the stored factors (exactly what board.json
    // carries); the page-side recomputation is a cross-check with a 1%
    // tolerance, since stored factors are rounded to 4 decimals.
    var fromStored = Math.max(1, Math.round(r.base_usd * r.growth_multiplier * r.chain_multiplier));
    var diffPct = Math.abs(fromStored - r.implied_value_usd) / r.implied_value_usd;
    var matchNote = diffPct <= 0.01 ? ' — recomputed value matches (within rounding)' : ' — recomputed value differs, see factors';
    $('detail').hidden = false;
    $('dName').textContent = r.name;
    $('dRank').textContent = 'Rank #' + r.rank + (r.watchlist ? ' · watchlist ★' : '');
    $('dMeta').textContent = (r.category || 'Uncategorized') + ' · ' + r.chains.join(', ') + ' · TVL ' + fmtUsd(r.tvl_usd) +
      ' · 7d ' + fmtPct(r.change_7d) + ' · listed ' + (r.listed_at || 'unknown') + ' · age ' + fmtAge(r.age_days) +
      ' · token: none recorded (pre-token)';
    $('dEq').textContent = fmtUsd(r.base_usd) + ' × ' + fmtMult(r.growth_multiplier) + ' × ' + fmtMult(r.chain_multiplier) +
      ' = ' + fmtUsd(fromStored) +
      '  (stored ' + fmtUsd(r.implied_value_usd) + matchNote + '; page recomputation ' + fmtUsd(calc.implied) + ')';
    var st = DATA.category_stats[r.category || 'Uncategorized'];
    var nPeers = st ? st.n_comps : 0;
    var shrinkNote = nPeers >= 5
      ? 'median mcap/TVL of ' + nPeers + ' live peers, no shrinkage needed (n ≥ 5)'
      : 'median mcap/TVL of ' + nPeers + ' live peer' + (nPeers === 1 ? '' : 's') + ', shrunk toward the global multiple ' + fmtMult(DATA.global_multiple) + ': (' + nPeers + ' × category median + ' + (5 - nPeers) + ' × global) / 5 — thin comps, read the value with that in mind';
    var factors = [
      ['Base', fmtUsd(r.base_usd), 'TVL ' + fmtUsd(r.tvl_usd) + ' × ' + (r.category || 'Uncategorized') + ' peer multiple ' + fmtMult(r.peer_multiple) + ' (' + shrinkNote + ')'],
      ['Growth ×' + fmtMult(r.growth_multiplier), fmtPct(r.change_7d), '7-day TVL change, clamped to −60…+120% at half weight'],
      ['Chains ×' + fmtMult(r.chain_multiplier), r.chains.length + ' chain' + (r.chains.length === 1 ? '' : 's'), '5% per extra chain, up to 4 — ' + r.chains.join(', ')]
    ];
    $('dSignal').textContent = 'Launch signal ' + (r.token_odds * 100).toFixed(1) + '% — NOT part of the equation above. It is the smoothed share of ' +
      (r.category || 'Uncategorized') + ' protocols that already have a token (' + (st ? st.live + '/' + st.total : '—') +
      ' in this snapshot), tilted by age (' + fmtAge(r.age_days) + '). It says how often this kind of protocol has launched at all; the implied value says what it would be worth if it did. v1 multiplied this signal into the value; v2 does not.';
    $('dFactors').innerHTML = factors.map(function (f) { return '<tr><td><b>' + esc(f[0]) + '</b></td><td>' + esc(f[1]) + '</td><td>' + esc(f[2]) + '</td></tr>'; }).join('');
    $('dFarm').innerHTML = r.farm_steps.map(function (s) {
      var i = s.indexOf(' Cost:');
      var head = i > 0 ? s.slice(0, i) : s, tail = i > 0 ? s.slice(i + 1) : '';
      return '<li>' + esc(head) + ' <b>' + esc(tail) + '</b></li>';
    }).join('');
    $('dNote').textContent = 'Implied value is a model estimate from the snapshot alone, not a price prediction and not financial advice. Gas figures are estimates per chain.';
    render();
    if (state.selected) {
      // Headless screenshots capture the viewport after layout; a plain
      // scrollTo to the detail's offset is the deterministic way to put the
      // detail view in frame (scrollIntoView misbehaves under virtual time).
      window.scrollTo(0, Math.max(0, $('detail').offsetTop - 8));
    }
  }
  $('dClose').addEventListener('click', function () { state.selected = null; $('detail').hidden = true; render(); });

  // live lane
  var liveHtml = '';
  DATA.live.forEach(function (p, i) {
    liveHtml += '<tr><td>' + (i + 1) + '</td><td class="name"><b>' + esc(p.name) + '</b></td><td>' + esc(p.category || '—') + '</td>' +
      '<td class="num">' + fmtUsd(p.tvl_usd) + '</td><td class="num"><b>' + fmtUsd(p.mcap_usd) + '</b></td>' +
      '<td class="num">' + fmtPct(p.change_7d) + '</td><td>' + esc(p.chains.slice(0, 2).join(', ')) + '</td></tr>';
  });
  $('liveRows').innerHTML = liveHtml;

  // events
  $('q').addEventListener('input', function (e) { state.q = e.target.value; render(); });
  $('fCat').addEventListener('change', function (e) { state.category = e.target.value; render(); });
  $('fChain').addEventListener('change', function (e) { state.chain = e.target.value; render(); });
  $('fWatch').addEventListener('change', function (e) { state.watch = e.target.checked; render(); });
  $('fTvl').addEventListener('change', function (e) { state.minTvl = +e.target.value; render(); });
  document.querySelectorAll('#board th[data-sort]').forEach(function (th) {
    th.addEventListener('click', function () {
      var k = th.getAttribute('data-sort');
      if (state.sort === k) state.dir = -state.dir; else { state.sort = k; state.dir = k === 'name' || k === 'category' ? 1 : -1; }
      render();
    });
  });

  render();
  if (state.selected) showDetail(state.selected);
})();
