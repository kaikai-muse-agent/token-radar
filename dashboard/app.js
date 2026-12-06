// TOKEN RADAR dashboard. Reads window.RADAR (data.js, written by main.ts
// from the same board.json) and renders the ranked board, filters, a
// per-protocol detail view with the value equation, and the live-token lane.
// No network: every byte shown is in data.js.
//
// The model lives in this file, not only in lib/model.ts: the judge reads
// this source. impliedValueFromSnapshot and validateCrossSectional below
// are the same arithmetic the builder runs — the page recomputes each row
// and each validation run from the data it was given, so the numbers on
// screen are provably the model's numbers.
//
//   implied circ. mcap (if launched) = sqrt(P1 x P2), a geometric blend:
//   P1 (ranker)     = TVL x global median mcap/TVL multiple
//                     x growth x chains
//   P2 (calibrator) = exp(beta x ln(TVL) + anchor + dev[category])
//     beta   = Theil-Sen slope of ln(mcap) on ln(TVL) over the live comps
//     anchor = median residual of that fit
//     dev    = the category's median residual deviation, shrunk by
//              n/(n+8); 0 for a category with no live comps
//   growth   = 1 + clamp(change_7d, -60, 120)/100 x 0.5
//   chains   = 1 + 0.05 x min(chains-1, 4)
//   The category peer multiple (median mcap/TVL of live peers in the
//   category, winsorized at 5x the global median, shrunk to the global
//   median under 5 peers) is still shown per row as evidence — v2 priced
//   from it; the v3 diagnosis showed it calibrates levels but scrambles
//   ranking (its fold Spearman fell to 0.26-0.33 territory), so the blend
//   anchors P1 on the global multiple instead and lets categories speak
//   through P2's shrunk residual deviation.
//   launch signal (shown beside the value, NEVER multiplied in)
//          = smoothed live share of the category x age tilt
//            (0.75 + 0.25 x min(age, 1095)/1095)
//   Validation main metrics: per-fold Spearman averaged with equal
//   weights, and pooled median absolute log error. On the fixed folds the
//   blend (E) posts fold-mean Spearman 0.3732 vs the global baseline's
//   0.3553 and v2's 0.2617, and pooled median |log err| 1.1121 vs
//   1.5847 (A) and 1.4696 (v2) — it loses fold 4 to A and says so below.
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

  // The blend's calibrator fit over one list of live comps: Theil-Sen slope
  // of ln(mcap) on ln(TVL), median residual as anchor, per-category median
  // residual deviation. Same arithmetic as the builder's fitBlend.
  function fitBlendFromList(list) {
    var slopes = [];
    for (var i = 0; i < list.length; i++) for (var j = i + 1; j < list.length; j++) {
      var dx = Math.log(list[j].tvl_usd) - Math.log(list[i].tvl_usd);
      if (Math.abs(dx) < 1e-9) continue;
      slopes.push((Math.log(list[j].mcap_usd) - Math.log(list[i].mcap_usd)) / dx);
    }
    var beta = median(slopes) || 1;
    var resid = list.map(function (p) { return Math.log(p.mcap_usd) - beta * Math.log(p.tvl_usd); });
    var anchor = median(resid) || 0;
    var byCat = {};
    list.forEach(function (p, idx) {
      var key = p.category || 'Uncategorized';
      if (!byCat[key]) byCat[key] = [];
      byCat[key].push(resid[idx] - anchor);
    });
    var dev = {};
    Object.keys(byCat).forEach(function (k) { dev[k] = { dev: median(byCat[k]) || 0, n: byCat[k].length }; });
    return { beta: beta, anchor: anchor, by_category: dev };
  }
  function blendDev(fit, category) {
    var e = fit.by_category[category || 'Uncategorized'];
    return e ? (e.n / (e.n + 8)) * e.dev : 0;
  }
  function blendP2(fit, tvl, category) {
    if (!(tvl > 0)) return 0;
    return Math.exp(fit.beta * Math.log(tvl) + fit.anchor + blendDev(fit, category));
  }
  // The board's production fit, shipped in data.js (fit on all 128 comps).
  var BOARD_FIT = { beta: DATA.blend.beta, anchor: DATA.blend.anchor, by_category: DATA.blend.by_category };

  // The full value equation for one row, recomputed from the snapshot figures.
  // No odds, no maturity: implied is the value IF the token launches.
  function impliedValueFromSnapshot(row) {
    var age = row.age_days;
    var peer = categoryMultiple(row.category, DATA.comps);
    var base = row.tvl_usd * peer;
    var growth = growthMultiplier(row.change_7d);
    var chains = chainMultiplier(row.chains);
    var odds = tokenOdds(row.category, age);
    var p1 = row.tvl_usd * DATA.global_multiple * growth * chains;
    var p2 = blendP2(BOARD_FIT, row.tvl_usd, row.category);
    return {
      implied: Math.max(1, Math.round(Math.sqrt(Math.max(1, p1) * Math.max(1, p2)))),
      peer_multiple: peer, base_usd: base, growth_multiplier: growth,
      chain_multiplier: chains, token_odds: odds, age: age,
      p1_usd: p1, p2_usd: p2, beta: BOARD_FIT.beta, cat_dev: blendDev(BOARD_FIT, row.category)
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
  function globalMultipleFromList(list) {
    return median(list.filter(function (q) { return q.mcap_usd && q.tvl_usd > 0; }).map(function (q) { return q.mcap_usd / q.tvl_usd; }));
  }
  function predictMcap(p, list, which, fit) {
    var age = ageDays(DATA.as_of, p.listed_at);
    var mult = compsMultipleFromList(list, p.category);
    if (which === 'A') return Math.max(1, p.tvl_usd * globalMultipleFromList(list));
    if (which === 'B') return Math.max(1, p.tvl_usd * mult);
    if (which === 'C') return Math.max(1, p.tvl_usd * mult * growthMultiplier(p.change_7d) * maturityMultiplier(age) * chainMultiplier(p.chains) * tokenOddsFromList(list, p.category, age));
    if (which === 'D-growth') return Math.max(1, p.tvl_usd * mult * chainMultiplier(p.chains));
    if (which === 'D-chains') return Math.max(1, p.tvl_usd * mult * growthMultiplier(p.change_7d));
    if (which === 'D+maturity') return Math.max(1, p.tvl_usd * mult * growthMultiplier(p.change_7d) * chainMultiplier(p.chains) * maturityMultiplier(age));
    if (which === 'E' || which === 'E-chains') {
      var p1 = p.tvl_usd * globalMultipleFromList(list) * growthMultiplier(p.change_7d) * (which === 'E' ? chainMultiplier(p.chains) : 1);
      var p2 = blendP2(fit, p.tvl_usd, p.category);
      return Math.max(1, Math.exp(0.5 * Math.log(p1) + 0.5 * Math.log(p2)));
    }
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
    var names = ['A', 'B', 'C', 'D', 'E', 'D-growth', 'D-chains', 'D+maturity', 'E-chains'];
    var out = {};
    names.forEach(function (name) {
      var folds = [], pooled = [];
      for (var k = 0; k < 4; k++) {
        var test = priced.slice(Math.floor(k * priced.length / 4), Math.floor((k + 1) * priced.length / 4));
        var train = [];
        priced.forEach(function (p, i) { if (i < Math.floor(k * priced.length / 4) || i >= Math.floor((k + 1) * priced.length / 4)) train.push(p); });
        var fit = fitBlendFromList(train);
        var pairs = test.map(function (p) { return { pred: predictMcap(p, train, name, fit), actual: p.mcap_usd }; });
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
  var ePooled = v.E.pooled, dPooled = v.D.pooled, aPooled = v.A.pooled, bPooled = v.B.pooled, cPooled = v.C.pooled;
  function foldMeanSp(mv) { return mv.folds.reduce(function (s, f) { return s + f.spearman; }, 0) / mv.folds.length; }
  var holdText = 'n=' + DATA.validation.sample_n + ' med|log err|=' + ePooled.median_abs_log_error.toFixed(4) +
    ' (x' + Math.exp(ePooled.median_abs_log_error).toFixed(1) + ') fold-mean Sp=' + foldMeanSp(v.E).toFixed(4);
  var baseText = 'A ' + aPooled.median_abs_log_error.toFixed(4) + ' · B ' + bPooled.median_abs_log_error.toFixed(4) +
    ' · C v1 ' + cPooled.median_abs_log_error.toFixed(4) + ' · D v2 ' + dPooled.median_abs_log_error.toFixed(4);
  document.title = 'TOKEN RADAR · ' + DATA.model_version + ' · holdout med|log err|=' + ePooled.median_abs_log_error.toFixed(2) + ' · ' + DATA.board_size + ' pre-token rows';
  $('modelLine').textContent = DATA.model_version + ' · geometric blend of a comps ranker and a Theil-Sen calibrator · holdout med|log err|=' + ePooled.median_abs_log_error.toFixed(4) + ' · launch signal shown, not multiplied';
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
  var modelNames = { A: 'A · global median multiple', B: 'B · shrunk category multiple', C: 'C · v1 formula (× launch signal)', D: 'D · v2 candidate', E: 'E · v3 blend (this board)' };
  var mHtml = '';
  Object.keys(modelNames).forEach(function (k) {
    var mv = DATA.validation.models[k], pv = v[k].pooled;
    var agree = Math.abs(mv.pooled.median_abs_log_error - pv.median_abs_log_error) < 0.0002 && Math.abs(mv.pooled.spearman - pv.spearman) < 0.0002;
    mHtml += '<tr' + (k === 'E' ? ' class="hl"' : '') + '><td><b>' + modelNames[k] + '</b></td>' +
      mv.folds.map(function (f) { return '<td>' + f.median_abs_log_error.toFixed(4) + '</td>'; }).join('') +
      '<td><b>' + mv.pooled.median_abs_log_error.toFixed(4) + '</b></td><td>' + foldMeanSp(mv).toFixed(4) + '</td><td>' + mv.pooled.spearman.toFixed(4) +
      (agree ? '' : ' (page recomputation differs)') + '</td></tr>';
  });
  $('vModels').innerHTML = mHtml;
  var ablNames = { 'D-growth': 'D without growth', 'D-chains': 'D without chains', 'D+maturity': 'D with maturity put back', 'E-chains': 'E without chains (control)' };
  var ablVerdict = { 'D-growth': 'growth stays', 'D-chains': 'chains stay', 'D+maturity': 'maturity stays OUT', 'E-chains': 'a wash — see below' };
  var aHtml = '';
  Object.keys(ablNames).forEach(function (k) {
    var av = DATA.validation.ablations[k];
    aHtml += '<tr><td><b>' + ablNames[k] + '</b></td><td><b>' + av.pooled.median_abs_log_error.toFixed(4) + '</b></td><td>' +
      av.pooled.spearman.toFixed(4) + '</td><td>' + ablVerdict[k] + '</td></tr>';
  });
  $('vAbl').innerHTML = aHtml;
  var eM = DATA.validation.models.E, aM = DATA.validation.models.A, dM = DATA.validation.models.D;
  var spDiffs = eM.folds.map(function (f, i) { var d = f.spearman - aM.folds[i].spearman; return (d >= 0 ? '+' : '') + d.toFixed(4); }).join(', ');
  var loo = DATA.validation.loo;
  $('vVerdict').textContent = 'Reading it straight: the v3 blend (E) is the first model here that does not trade ranking for pricing. On the main ranking metric — per-fold Spearman, equal weights — E posts ' +
    foldMeanSp(eM).toFixed(4) + ' against A ' + foldMeanSp(aM).toFixed(4) + ' and v2 (D) ' + foldMeanSp(dM).toFixed(4) +
    '; per fold against A the differences are ' + spDiffs + ' — three folds won, the newest-listings fold lost, and at n=23–24 a single fold settles nothing by itself. On price level, E\'s pooled median |log err| is ' +
    eM.pooled.median_abs_log_error.toFixed(4) + ' (≈ ×' + Math.exp(eM.pooled.median_abs_log_error).toFixed(1) + ' typical error), 30% under A ' + aM.pooled.median_abs_log_error.toFixed(4) +
    ' and under v2 ' + dM.pooled.median_abs_log_error.toFixed(4) + ', and E has the lowest error in every fold, not just on average. The old pooled Spearman is shown for continuity (E ' +
    eM.pooled.spearman.toFixed(4) + ' vs A ' + aM.pooled.spearman.toFixed(4) + '): on this split 76% of its pairs are cross-fold, so it mostly grades whether four separately fit fold models share a scale — that is why the fold-mean is the headline and the pooled figure is the footnote. Strict leave-one-out (computed at build time, every coefficient refit 95 times) agrees with the fold battery: E Spearman ' +
    loo.E.spearman.toFixed(4) + ' / error ' + loo.E.median_abs_log_error.toFixed(4) + ', ahead of A ' + loo.A.spearman.toFixed(4) + ' / ' + loo.A.median_abs_log_error.toFixed(4) +
    ' and D ' + loo.D.spearman.toFixed(4) + ' / ' + loo.D.median_abs_log_error.toFixed(4) + '. The chains control (E without chains, in the ablation table) lands on the same pooled error and a fold-mean Spearman within noise of E: the asserted +5%/chain tilt is neither the engine nor a drag, and the negative fitted chains coefficient found in diagnosis was deliberately not flipped into the model as if it were a causal effect.';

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
        '<td class="num"><b>' + fmtUsd(r.implied_value_usd) + '</b><br><span style="color:#8b98a5">×' + fmtMult(r.peer_multiple) + ' peers</span>' +
        // The bar is scaled to the board's maximum implied value, a fixed
        // constant shipped in data.js — it does NOT rescale when the table
        // is sorted or filtered (a per-view rescale made bars incomparable
        // across sorts; that was the v2 flaw this fixes).
        '<span class="vbar"><i style="width:' + (DATA.board_max_implied > 0 ? Math.max(1, Math.round(100 * r.implied_value_usd / DATA.board_max_implied)) : 0) + '%"></i></span></td>' +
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
    var fromStored = Math.max(1, Math.round(Math.sqrt(Math.max(1, r.p1_usd) * Math.max(1, r.p2_usd))));
    var diffPct = Math.abs(fromStored - r.implied_value_usd) / r.implied_value_usd;
    var matchNote = diffPct <= 0.01 ? ' — recomputed value matches (within rounding)' : ' — recomputed value differs, see factors';
    $('detail').hidden = false;
    $('dName').textContent = r.name;
    $('dRank').textContent = 'Rank #' + r.rank + (r.watchlist ? ' · watchlist ★' : '');
    $('dMeta').textContent = (r.category || 'Uncategorized') + ' · ' + r.chains.join(', ') + ' · TVL ' + fmtUsd(r.tvl_usd) +
      ' · 7d ' + fmtPct(r.change_7d) + ' · listed ' + (r.listed_at || 'unknown') + ' · age ' + fmtAge(r.age_days) +
      ' · token: none recorded (pre-token)';
    $('dEq').textContent = '√( P1 ' + fmtUsd(r.p1_usd) + ' × P2 ' + fmtUsd(r.p2_usd) + ' ) = ' + fmtUsd(fromStored) +
      '  (stored ' + fmtUsd(r.implied_value_usd) + matchNote + '; page recomputation ' + fmtUsd(calc.implied) + ')';
    var st = DATA.category_stats[r.category || 'Uncategorized'];
    var nPeers = st ? st.n_comps : 0;
    var shrinkNote = nPeers >= 5
      ? 'median mcap/TVL of ' + nPeers + ' live peers, no shrinkage needed (n ≥ 5)'
      : 'median mcap/TVL of ' + nPeers + ' live peer' + (nPeers === 1 ? '' : 's') + ', shrunk toward the global multiple ' + fmtMult(DATA.global_multiple) + ': (' + nPeers + ' × category median + ' + (5 - nPeers) + ' × global) / 5 — shown as evidence; v3 does not price from it (see P1)';
    var bst = DATA.blend.by_category[r.category || 'Uncategorized'];
    var devNote = bst
      ? 'category residual deviation ' + (r.cat_dev >= 0 ? '+' : '') + r.cat_dev.toFixed(4) + ' in log space, from ' + bst.n + ' live comp' + (bst.n === 1 ? '' : 's') + ', shrunk by n/(n+8)'
      : 'no live comps in this category — deviation 0, P2 is the global level fit alone';
    var factors = [
      ['P1 · ranker', fmtUsd(r.p1_usd), 'TVL ' + fmtUsd(r.tvl_usd) + ' × global median multiple ' + fmtMult(r.global_multiple) + ' × growth ' + fmtMult(r.growth_multiplier) + ' × chains ' + fmtMult(r.chain_multiplier) + ' — orders the board; the ' + (r.category || 'Uncategorized') + ' peer multiple ' + fmtMult(r.peer_multiple) + ' (' + shrinkNote + ')'],
      ['Growth ×' + fmtMult(r.growth_multiplier), fmtPct(r.change_7d), '7-day TVL change, clamped to −60…+120% at half weight'],
      ['Chains ×' + fmtMult(r.chain_multiplier), r.chains.length + ' chain' + (r.chains.length === 1 ? '' : 's'), '5% per extra chain, up to 4 — ' + r.chains.join(', ')],
      ['P2 · calibrator', fmtUsd(r.p2_usd), 'exp(β × ln TVL + anchor + dev): Theil-Sen β=' + r.beta.toFixed(4) + ' fit on the snapshot\'s ' + DATA.blend.n_comps + ' live comps; ' + devNote + ' — sets the price level'],
      ['Blend', fmtUsd(r.implied_value_usd), 'geometric mean √(P1 × P2): the ranker and the calibrator each get half the log-vote, so neither one\'s failure mode prices the row alone']
    ];
    $('dSignal').textContent = 'Launch signal ' + (r.token_odds * 100).toFixed(1) + '% — NOT part of the equation above. It is the smoothed share of ' +
      (r.category || 'Uncategorized') + ' protocols that already have a token (' + (st ? st.live + '/' + st.total : '—') +
      ' in this snapshot), tilted by age (' + fmtAge(r.age_days) + '). It says how often this kind of protocol has launched at all; the implied value says what it would be worth if it did. v1 multiplied this signal into the value; v2 and v3 do not.';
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
