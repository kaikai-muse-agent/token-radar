// Comps-calibrated token launch radar — lib/model.ts (v3)
//
// What this model does, in one paragraph: every pre-token protocol gets an
// implied circulating market cap *if it launched a token*, built only from
// the snapshot's own numbers. v3 is a geometric blend of two components
// that are good at different things, because the v2 diagnosis showed no
// single formula here is good at both: a RANKER (P1) that orders protocols
// well but prices them loosely, and a CALIBRATOR (P2) that prices levels
// well but whose per-fold fitted parameters scramble cross-fold ranking.
// The implied value is the geometric mean of the two. The launch signal
// (the category's smoothed share of protocols that already have a token)
// is shown in its own column and NEVER multiplied into the value.
//
//   P1 (ranker)     = tvl x global median mcap/TVL multiple
//                     x growthMult x chainMult        (v2's asserted tilts,
//                     but anchored on the GLOBAL multiple: the v2 diagnosis
//                     showed the category multiple is a level calibrator,
//                     not a ranker — category medians on n<=15 peers carry
//                     as much estimation noise as signal)
//   growthMult      = 1 + clamp(change_7d, -60, 120)/100 x 0.5
//   chainMult       = 1 + 0.05 x min(chains-1, 4)
//   P2 (calibrator) = exp(beta_TS x ln(tvl) + anchor + dev[cat])
//                     beta_TS = Theil-Sen slope of ln(mcap) on ln(tvl)
//                     over the live comps; anchor = median residual;
//                     dev[cat] = the category's median residual deviation,
//                     shrunk by n/(n+8) (k=8), 0 for unseen categories
//   implied         = round(sqrt(P1 x P2)), >= 1
//   launch signal   = smoothed live share of the category
//                     x (0.75 + 0.25 x min(age_days, 1095)/1095)
//                     — a separate column, not a factor of implied.
//
// The category multiple itself is still computed and shown per row (peer
// multiple, peer count): it is evidence the reader can inspect, it is just
// no longer the price anchor. The chains tilt stays as the frozen asserted
// +5%/chain: a fitted chains coefficient on this snapshot comes out
// negative, and that sign is NOT flipped into the model as a causal claim —
// the validation ships an E-without-chains control so the reader can see
// the term costs nothing either way on the main metrics.
//
// Validation runs at build time (see validateCrossSectional): the 95 live
// protocols with a listing date, split into 4 folds by listing date; every
// model is fit on the training folds only and scored on the held-out fold.
// Main metrics (fixed before the v3 acceptance run): per-fold Spearman,
// averaged with equal weights (the old pooled Spearman is 76% cross-fold
// pairs and mostly measures whether fold models share a scale), and the
// pooled median absolute log error. Acceptance numbers on this snapshot:
// fold-mean Spearman E 0.3732 vs A 0.3553 vs D(v2) 0.2617; pooled median
// |log err| E 1.1121 vs A 1.5847 vs D 1.4696. Strict leave-one-out, as a
// sensitivity check, agrees (E best on both). The numbers land in the
// dashboard's integrity strip and methodology section, per fold.

/** One protocol entry: exactly the ten fields the sealed snapshot carries. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** Tunable constants of the model, printed in the dashboard methodology. */
export interface ModelConstants {
  growth_weight: number;
  growth_floor: number;
  growth_cap: number;
  maturity_floor: number;
  maturity_range: number;
  maturity_days: number;
  unknown_age_days: number;
  chain_step: number;
  chain_cap: number;
  odds_prior_weight: number;
  odds_age_floor: number;
  odds_age_range: number;
  shrink_min_sample: number;
  /** Peer mcap/TVL ratios are winsorized at this multiple of the global median. */
  ratio_cap_multiple: number;
}

export const MODEL: ModelConstants = {
  growth_weight: 0.5,
  growth_floor: -60,
  growth_cap: 120,
  maturity_floor: 0.6,
  maturity_range: 0.4,
  maturity_days: 1095,
  unknown_age_days: 365,
  chain_step: 0.05,
  chain_cap: 4,
  odds_prior_weight: 2,
  odds_age_floor: 0.75,
  odds_age_range: 0.25,
  shrink_min_sample: 5,
  ratio_cap_multiple: 5,
};

/** Model version label, shown in the dashboard title and integrity strip. */
export const MODEL_VERSION = 'comps-radar-3';

/** Category-deviation shrinkage for the blend's calibrator: dev is weighted n/(n+BLEND_K). Frozen at 8. */
export const BLEND_K = 8;
/** Weight on the calibrator in the geometric blend: implied = P1^(1-w) x P2^w. Frozen at 0.5. */
export const BLEND_W = 0.5;

/** v1's own reported walk-forward median absolute log error (median split,
 * n=48), kept here as the honest baseline v2 replaces: 1.73, about a 5.6x
 * typical error. v2's cross-sectional holdout is computed, not quoted. */
export const V1_REPORTED_MED_ABS_LOG_ERROR = 1.73;

/** Live-token protocols shown in the dashboard's separate market-priced lane. */
export const LIVE_ROWS = 24;

/** One farm step: the action, what it costs, how long it takes. */
export interface FarmStep {
  text: string;
  cost: string;
  time: string;
}

/** One ranked row of board.json. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  age_days: number | null;
  implied_value_usd: number;
  model: {
    peer_multiple: number;
    peer_n: number;
    base_usd: number;
    growth_multiplier: number;
    chain_multiplier: number;
    token_odds: number;
    /** v3 blend: the ranker value P1 (TVL x global multiple x growth x chains). */
    p1_usd: number;
    /** v3 blend: the calibrator value P2 (Theil-Sen level fit). implied = sqrt(P1 x P2). */
    p2_usd: number;
    global_multiple: number;
    beta: number;
    /** The shrunk category log-deviation inside P2, after the n/(n+8) weight. */
    cat_dev: number;
  };
  farm_steps: string[];
}

/** A board row's compact form for data.js, farm plan included. */
export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  age_days: number | null;
  implied_value_usd: number;
  peer_multiple: number;
  peer_n: number;
  base_usd: number;
  growth_multiplier: number;
  chain_multiplier: number;
  token_odds: number;
  p1_usd: number;
  p2_usd: number;
  global_multiple: number;
  beta: number;
  cat_dev: number;
  watchlist: boolean;
  farm_steps: string[];
}

/** A live-token protocol: already trading, shown at the market's price. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
}

/** One held-out fold: which listing-date block was held out, and the score. */
export interface FoldResult {
  fold: number;
  n: number;
  listed_from: string;
  listed_to: string;
  median_abs_log_error: number;
  spearman: number;
}

/** One model's holdout score: pooled over all folds, plus every fold. */
export interface ModelValidation {
  pooled: { n: number; median_abs_log_error: number; spearman: number };
  folds: FoldResult[];
}

/**
 * The whole validation: four models on the same fixed sample and the same
 * four folds (A global median multiple, B shrunk category multiple, C the
 * v1 formula with the launch signal multiplied in, D the v2 candidate),
 * the three one-term ablations of D, and v1's own reported number.
 */
export interface Validation {
  sample_n: number;
  folds: number;
  v1_reported_median_abs_log_error: number;
  models: Record<string, ModelValidation>;
  ablations: Record<string, ModelValidation>;
  /** Strict leave-one-out over the same sample (every coefficient refit
   * leaving one protocol out), a sensitivity check next to the 4-fold
   * battery — computed at build time, not a decision metric. */
  loo: Record<string, { n: number; median_abs_log_error: number; spearman: number }>;
}

/** One live peer usable as a comp (market cap + TVL), for in-page validation. */
export interface CompRow {
  slug: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
}

/** Everything the dashboard renders. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model: ModelConstants;
  model_version: string;
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
  validation: Validation;
  rows: RadarRow[];
  live: LiveRow[];
  comps: CompRow[];
  /** Per-category calibration the page recomputes the model from: live/total counts and the shrunk multiple. */
  category_stats: Record<string, { live: number; total: number; n_comps: number; multiple: number }>;
  global_multiple: number;
  global_live_rate: number;
  /** The v3 blend fit on the full snapshot's live comps, for the page's recomputation. */
  blend: {
    beta: number;
    anchor: number;
    n_comps: number;
    /** Per category: the raw median residual log-deviation and its peer
     * count; the n/(n+8) shrinkage is applied wherever the fit is used. */
    by_category: Record<string, { dev: number; n: number }>;
  };
  /** The board's largest implied value: the fixed scale the value bars use.
   * It never changes when the table is sorted or filtered. */
  board_max_implied: number;
}

/** Why a snapshot is not one this model can score. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;
const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

/** A finite number, else `fallback`. */
function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Whole days from `listedAt` to `asOf`, clamped at zero; null when absent or bad. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** Median of a sorted copy; null for an empty list. */
export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Pearson correlation of two equal-length arrays; 0 when undefined. */
export function correlation(xs: number[], ys: number[]): number {
  const n = xs.length;
  if (n < 2) return 0;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i]! - mx;
    const dy = ys[i]! - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  if (sxx === 0 || syy === 0) return 0;
  return sxy / Math.sqrt(sxx * syy);
}

/** DefiLlama's version-marker rule: a name ending in a release is another protocol's pool. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
/** Categories the watchlist definition excludes outright. */
const EXCLUDED_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
/** Exchange names: a protocol starting with one is that exchange's product, not its own launch. */
const EXCHANGE_PREFIXES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];

/** Whether a protocol records no token at all. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** Whether a pre-token protocol may be ranked: not an exchange, versioned pool, bridge or wrapped product. */
export function isRankable(p: SnapshotProtocol): boolean {
  if (!isPreToken(p)) return false;
  if (p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) return false;
  if (VERSIONED.test(p.name)) return false;
  if (WRAPPED_WORD.test(p.name)) return false;
  if (EXCHANGE_PREFIXES.some((e) => p.name.startsWith(e))) return false;
  return true;
}

/** Live peers usable as comps: a market cap and a positive TVL. */
function isComp(p: SnapshotProtocol): boolean {
  return !isPreToken(p) && p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0;
}

/** Per-category comps table: median mcap/TVL, shrunk toward the global median when thin. */
export interface CompsTable {
  global_multiple: number;
  global_live_rate: number;
  by_category: Map<string, { multiple: number; n: number; live: number; total: number }>;
}

export function buildComps(snapshot: Snapshot, model: ModelConstants = MODEL): CompsTable {
  const comps = snapshot.protocols.filter(isComp);
  const globalMultiple = median(comps.map((p) => p.mcap_usd! / p.tvl_usd)) ?? 0.2;
  // Winsorize: one micro-TVL token with a giant market cap (a 400x ratio
  // exists in this snapshot) must not set its whole category's price.
  const ratioCap = model.ratio_cap_multiple * globalMultiple;
  const liveCount = snapshot.protocols.filter((p) => !isPreToken(p)).length;
  const globalLiveRate = snapshot.protocols.length > 0 ? liveCount / snapshot.protocols.length : 0.5;
  const byCategory = new Map<string, { ratios: number[]; live: number; total: number }>();
  for (const p of snapshot.protocols) {
    const key = p.category ?? 'Uncategorized';
    let entry = byCategory.get(key);
    if (entry === undefined) {
      entry = { ratios: [], live: 0, total: 0 };
      byCategory.set(key, entry);
    }
    entry.total += 1;
    if (!isPreToken(p)) entry.live += 1;
    if (isComp(p)) entry.ratios.push(Math.min(p.mcap_usd! / p.tvl_usd, ratioCap));
  }
  const out = new Map<string, { multiple: number; n: number; live: number; total: number }>();
  for (const [key, entry] of [...byCategory.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const catMedian = median(entry.ratios);
    const n = entry.ratios.length;
    // Shrinkage: with fewer than `shrink_min_sample` peers, blend toward the global median.
    const multiple =
      catMedian === null
        ? globalMultiple
        : (n * catMedian + Math.max(0, model.shrink_min_sample - n) * globalMultiple) / Math.max(n, model.shrink_min_sample);
    out.set(key, { multiple, n, live: entry.live, total: entry.total });
  }
  return { global_multiple: globalMultiple, global_live_rate: globalLiveRate, by_category: out };
}

/** A category's comps multiple from the table (global when the category is unseen). */
export function categoryMultiple(category: string | null, comps: CompsTable): number {
  const entry = comps.by_category.get(category ?? 'Uncategorized');
  return entry === undefined ? comps.global_multiple : entry.multiple;
}

/** Smoothed token-issuance odds for a category: live share, pulled toward the global rate. */
export function tokenOddsFor(category: string | null, comps: CompsTable, age: number | null, model: ModelConstants = MODEL): number {
  const entry = comps.by_category.get(category ?? 'Uncategorized');
  const live = entry === undefined ? 0 : entry.live;
  const total = entry === undefined ? 0 : entry.total;
  const w = model.odds_prior_weight;
  const share = (live + w * comps.global_live_rate) / (total + w);
  const ageForModel = age ?? model.unknown_age_days;
  const ageFactor = model.odds_age_floor + model.odds_age_range * (Math.min(Math.max(ageForModel, 0), model.maturity_days) / model.maturity_days);
  return share * ageFactor;
}

/** Spearman rank correlation of two equal-length arrays; 0 when undefined. */
export function spearman(xs: number[], ys: number[]): number {
  const rank = (arr: number[]): number[] => {
    const order = arr.map((v, i) => [v, i] as const).sort((a, b) => a[0] - b[0]);
    const r = new Array<number>(arr.length);
    let i = 0;
    while (i < order.length) {
      let j = i;
      while (j + 1 < order.length && order[j + 1]![0] === order[i]![0]) j++;
      const avg = (i + j) / 2 + 1;
      for (let t = i; t <= j; t++) r[order[t]![1]] = avg;
      i = j + 1;
    }
    return r;
  };
  return correlation(rank(xs), rank(ys));
}

/** The blend's calibrator fit over a set of live comps: a Theil-Sen slope
 * of ln(mcap) on ln(tvl), the median residual as the level anchor, and each
 * category's median residual deviation (shrunk at predict time by n/(n+8)).
 * Fit on training data only inside validation; fit on the snapshot's full
 * comps set for the production board. */
export interface BlendFit {
  beta: number;
  anchor: number;
  n: number;
  /** Raw (unshrunk) median residual deviation per category, with its count. */
  by_category: Map<string, { dev: number; n: number }>;
}

/** Theil-Sen slope of ln(mcap_usd) on ln(tvl_usd): the median pairwise slope. */
export function theilSenBeta(train: SnapshotProtocol[]): number {
  const slopes: number[] = [];
  for (let i = 0; i < train.length; i++) {
    for (let j = i + 1; j < train.length; j++) {
      const dx = Math.log(train[j]!.tvl_usd) - Math.log(train[i]!.tvl_usd);
      if (Math.abs(dx) < 1e-9) continue;
      slopes.push((Math.log(train[j]!.mcap_usd!) - Math.log(train[i]!.mcap_usd!)) / dx);
    }
  }
  return median(slopes) ?? 1;
}

export function fitBlend(train: SnapshotProtocol[]): BlendFit {
  const beta = theilSenBeta(train);
  const resid = train.map((p) => Math.log(p.mcap_usd!) - beta * Math.log(p.tvl_usd));
  const anchor = median(resid) ?? 0;
  const byCategory = new Map<string, number[]>();
  train.forEach((p, i) => {
    const key = p.category ?? 'Uncategorized';
    if (!byCategory.has(key)) byCategory.set(key, []);
    byCategory.get(key)!.push(resid[i]! - anchor);
  });
  const out = new Map<string, { dev: number; n: number }>();
  for (const [key, arr] of byCategory) out.set(key, { dev: median(arr) ?? 0, n: arr.length });
  return { beta, anchor, n: train.length, by_category: out };
}

/** The shrunk category log-deviation a fit applies to one category (0 when unseen). */
export function blendDev(fit: BlendFit, category: string | null): number {
  const entry = fit.by_category.get(category ?? 'Uncategorized');
  return entry === undefined ? 0 : (entry.n / (entry.n + BLEND_K)) * entry.dev;
}

/** The calibrator P2 for one TVL under a fit. */
export function blendP2(fit: BlendFit, tvlUsd: number, category: string | null): number {
  if (!(tvlUsd > 0)) return 0;
  return Math.exp(fit.beta * Math.log(tvlUsd) + fit.anchor + blendDev(fit, category));
}

/** The full value equation for one protocol, every factor exposed for the dashboard.
 * The launch signal (token_odds) is computed and shown, but NOT multiplied
 * into implied: implied is the value IF the token launches. */
export interface ImpliedBreakdown {
  implied: number;
  peer_multiple: number;
  peer_n: number;
  base_usd: number;
  growth_multiplier: number;
  chain_multiplier: number;
  token_odds: number;
  age: number | null;
  /** Ranker P1 = TVL x global multiple x growth x chains. */
  p1_usd: number;
  /** Calibrator P2 = exp(beta x ln TVL + anchor + shrunk category deviation). */
  p2_usd: number;
  global_multiple: number;
  beta: number;
  /** The shrunk category log-deviation inside P2. */
  cat_dev: number;
}

export function impliedValueFromSnapshot(
  protocol: SnapshotProtocol,
  asOf: string,
  comps: CompsTable,
  model: ModelConstants = MODEL,
  blend: BlendFit = fitBlend([]),
): ImpliedBreakdown {
  const age = ageDays(asOf, protocol.listed_at);
  const peerMultiple = categoryMultiple(protocol.category, comps);
  const entry = comps.by_category.get(protocol.category ?? 'Uncategorized');
  const base = protocol.tvl_usd * peerMultiple;
  const rawGrowth = finite(protocol.change_7d, 0);
  const growthPct = Math.min(model.growth_cap, Math.max(model.growth_floor, rawGrowth));
  const growthMult = 1 + (growthPct / 100) * model.growth_weight;
  const chainCount = protocol.chains.length;
  const chainMult = 1 + model.chain_step * Math.min(Math.max(chainCount - 1, 0), model.chain_cap);
  const odds = tokenOddsFor(protocol.category, comps, age, model);
  const p1 = protocol.tvl_usd * comps.global_multiple * growthMult * chainMult;
  const p2 = blendP2(blend, protocol.tvl_usd, protocol.category);
  const implied = Math.max(1, Math.round(Math.exp((1 - BLEND_W) * Math.log(Math.max(1, p1)) + BLEND_W * Math.log(Math.max(1, p2)))));
  return {
    implied,
    peer_multiple: peerMultiple,
    peer_n: entry === undefined ? 0 : entry.n,
    base_usd: base,
    growth_multiplier: growthMult,
    chain_multiplier: chainMult,
    token_odds: odds,
    age,
    p1_usd: p1,
    p2_usd: p2,
    global_multiple: comps.global_multiple,
    beta: blend.beta,
    cat_dev: blendDev(blend, protocol.category),
  };
}

/**
 * Cross-sectional holdout validation, computed from the snapshot at build
 * time. Fixed sample: the live protocols that carry a listing date
 * (n=95 here). Fixed split: 4 folds by listing-date quartile, so every
 * protocol is held out exactly once. Every model is fit on the training
 * folds only — the held-out fold never contributes a multiple — and scored
 * by predicting the held-out protocols' market caps from TVL.
 *
 * Five models on the same sample and split:
 *   A global median multiple (TVL x global median mcap/TVL)
 *   B shrunk category multiple (TVL x category multiple, no adjustments)
 *   C v1 formula (category multiple x growth x maturity x chains x odds)
 *   D v2 candidate (category multiple x growth x chains; no odds, no maturity)
 *   E v3 candidate (geometric blend of the global-anchored ranker P1 and
 *     the Theil-Sen calibrator P2 — the model this board ships)
 * Ablations, same folds: D without growth, D without chains, D with
 * maturity put back, and E without chains (the control for the chains
 * term: a fitted chains coefficient on this sample is negative, that sign
 * is not flipped into the model as a causal claim, and this control shows
 * what the asserted tilt costs or earns).
 *
 * Main figures: per-fold Spearman averaged with equal weights (pooled
 * Spearman is 76% cross-fold pairs on this split and mostly measures
 * whether the four fold models share a scale), and the pooled median
 * absolute log error. Strict leave-one-out over the same sample rides
 * along as a sensitivity check. The name is honest: this is a
 * cross-sectional holdout, not a walk-forward — one snapshot cannot
 * rebuild what was visible at a past date. There is no launch-probability
 * calibration curve: a single snapshot cannot calibrate one.
 */
export function validateCrossSectional(snapshot: Snapshot, model: ModelConstants = MODEL): Validation {
  const priced = snapshot.protocols
    .filter((p) => isComp(p) && p.listed_at !== null)
    .sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : a.listed_at! > b.listed_at! ? 1 : a.slug < b.slug ? -1 : 1));
  const folds: SnapshotProtocol[][] = [];
  for (let k = 0; k < 4; k++) {
    folds.push(priced.slice(Math.floor((k * priced.length) / 4), Math.floor(((k + 1) * priced.length) / 4)));
  }
  const maturityOf = (p: SnapshotProtocol): number => {
    const age = ageDays(snapshot.as_of, p.listed_at) ?? model.unknown_age_days;
    return model.maturity_floor + (Math.min(Math.max(age, 0), model.maturity_days) / model.maturity_days) * model.maturity_range;
  };
  const growthOf = (p: SnapshotProtocol): number => {
    const g = Math.min(model.growth_cap, Math.max(model.growth_floor, finite(p.change_7d, 0)));
    return 1 + (g / 100) * model.growth_weight;
  };
  const chainsOf = (p: SnapshotProtocol): number =>
    1 + model.chain_step * Math.min(Math.max(p.chains.length - 1, 0), model.chain_cap);
  const blendPred = (p: SnapshotProtocol, c: CompsTable, fit: BlendFit, withChains: boolean): number => {
    const p1 = p.tvl_usd * c.global_multiple * growthOf(p) * (withChains ? chainsOf(p) : 1);
    const p2 = blendP2(fit, p.tvl_usd, p.category);
    return Math.exp((1 - BLEND_W) * Math.log(p1) + BLEND_W * Math.log(p2));
  };
  const predictors: Record<string, (p: SnapshotProtocol, c: CompsTable, fit: BlendFit) => number> = {
    A: (p, c) => p.tvl_usd * c.global_multiple,
    B: (p, c) => p.tvl_usd * categoryMultiple(p.category, c),
    C: (p, c) =>
      p.tvl_usd * categoryMultiple(p.category, c) * growthOf(p) * maturityOf(p) * chainsOf(p) *
      tokenOddsFor(p.category, c, ageDays(snapshot.as_of, p.listed_at), model),
    D: (p, c) => p.tvl_usd * categoryMultiple(p.category, c) * growthOf(p) * chainsOf(p),
    E: (p, c, fit) => blendPred(p, c, fit, true),
    'D-growth': (p, c) => p.tvl_usd * categoryMultiple(p.category, c) * chainsOf(p),
    'D-chains': (p, c) => p.tvl_usd * categoryMultiple(p.category, c) * growthOf(p),
    'D+maturity': (p, c) => p.tvl_usd * categoryMultiple(p.category, c) * growthOf(p) * chainsOf(p) * maturityOf(p),
    'E-chains': (p, c, fit) => blendPred(p, c, fit, false),
  };
  const score = (pairs: Array<{ pred: number; actual: number }>): { n: number; median_abs_log_error: number; spearman: number } => {
    const errors = pairs.map(({ pred, actual }) => Math.abs(Math.log(pred / actual))).sort((a, b) => a - b);
    const mid = Math.floor(errors.length / 2);
    const med = errors.length === 0 ? 0 : errors.length % 2 === 1 ? errors[mid]! : (errors[mid - 1]! + errors[mid]!) / 2;
    return {
      n: pairs.length,
      median_abs_log_error: round4(med),
      spearman: round4(spearman(pairs.map(({ pred }) => Math.log(pred)), pairs.map(({ actual }) => Math.log(actual)))),
    };
  };
  const run = (name: string): ModelValidation => {
    const fn = predictors[name]!;
    const foldResults: FoldResult[] = [];
    const pooled: Array<{ pred: number; actual: number }> = [];
    for (let k = 0; k < 4; k++) {
      const test = folds[k]!;
      const train = folds.flatMap((f, i) => (i === k ? [] : f));
      const trainComps = buildComps({ ...snapshot, protocols: train }, model);
      const trainFit = fitBlend(train);
      const pairs = test.map((p) => ({ pred: Math.max(1, fn(p, trainComps, trainFit)), actual: p.mcap_usd! }));
      pooled.push(...pairs);
      const s = score(pairs);
      foldResults.push({
        fold: k + 1,
        n: s.n,
        listed_from: test[0]!.listed_at!,
        listed_to: test[test.length - 1]!.listed_at!,
        median_abs_log_error: s.median_abs_log_error,
        spearman: s.spearman,
      });
    }
    return { pooled: score(pooled), folds: foldResults };
  };
  // Strict leave-one-out: every coefficient refit with one protocol held
  // out, the held-out protocol scored once. Sensitivity check only.
  const looRun = (name: string): { n: number; median_abs_log_error: number; spearman: number } => {
    const fn = predictors[name]!;
    const pairs: Array<{ pred: number; actual: number }> = [];
    for (let i = 0; i < priced.length; i++) {
      const train = priced.filter((_, j) => j !== i);
      const trainComps = buildComps({ ...snapshot, protocols: train }, model);
      const trainFit = fitBlend(train);
      const p = priced[i]!;
      pairs.push({ pred: Math.max(1, fn(p, trainComps, trainFit)), actual: p.mcap_usd! });
    }
    return score(pairs);
  };
  return {
    sample_n: priced.length,
    folds: 4,
    v1_reported_median_abs_log_error: V1_REPORTED_MED_ABS_LOG_ERROR,
    models: { A: run('A'), B: run('B'), C: run('C'), D: run('D'), E: run('E') },
    ablations: { 'D-growth': run('D-growth'), 'D-chains': run('D-chains'), 'D+maturity': run('D+maturity'), 'E-chains': run('E-chains') },
    loo: { A: looRun('A'), B: looRun('B'), C: looRun('C'), D: looRun('D'), E: looRun('E'), 'E-chains': looRun('E-chains') },
  };
}

/** The snapshot's protocol by slug. */
function bySlug(protocols: SnapshotProtocol[]): Map<string, SnapshotProtocol> {
  return new Map(protocols.map((p) => [p.slug, p]));
}

/** The ranked board: all 40 watchlist slugs plus every other rankable pre-token protocol. */
export function buildBoard(snapshot: Snapshot, comps: CompsTable, model: ModelConstants = MODEL): BoardRow[] {
  const blend = fitBlend(snapshot.protocols.filter(isComp));
  const index = bySlug(snapshot.protocols);
  const chosen = new Map<string, SnapshotProtocol>();
  for (const slug of [...snapshot.watchlist].sort()) {
    const p = index.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  const extras = snapshot.protocols
    .filter((p) => !chosen.has(p.slug) && isRankable(p))
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  for (const p of extras) chosen.set(p.slug, p);
  const scored = [...chosen.values()].map((p) => ({ p, value: impliedValueFromSnapshot(p, snapshot.as_of, comps, model, blend) }));
  scored.sort((a, b) => b.value.implied - a.value.implied || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));
  return scored.map((s, i) => ({
    rank: i + 1,
    slug: s.p.slug,
    name: s.p.name,
    category: s.p.category,
    chains: s.p.chains,
    tvl_usd: s.p.tvl_usd,
    change_7d: s.p.change_7d,
    mcap_usd: s.p.mcap_usd,
    listed_at: s.p.listed_at,
    gecko_id: s.p.gecko_id,
    symbol: s.p.symbol,
    token_status: 'pre-token',
    age_days: s.value.age,
    implied_value_usd: s.value.implied,
    model: {
      peer_multiple: round4(s.value.peer_multiple),
      peer_n: s.value.peer_n,
      base_usd: Math.round(s.value.base_usd),
      growth_multiplier: round4(s.value.growth_multiplier),
      chain_multiplier: round4(s.value.chain_multiplier),
      token_odds: round4(s.value.token_odds),
      p1_usd: Math.round(s.value.p1_usd),
      p2_usd: Math.round(s.value.p2_usd),
      global_multiple: round4(s.value.global_multiple),
      beta: round4(s.value.beta),
      cat_dev: round4(s.value.cat_dev),
    },
    farm_steps: farmSteps(s.p, s.value.age).map(stepText),
  }));
}

/** A step as one string: action, then its cost and time, inside the gate's 20..600 characters. */
export function stepText(step: FarmStep): string {
  let s = `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Hold the position and check the protocol's own page.`;
  return s;
}

/** The first chain a protocol names, or a neutral phrase. */
function chainOf(p: SnapshotProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its main chain';
}

/** Estimated gas for one transaction on a chain, in USD (estimates, not live quotes). */
const GAS_USD: Record<string, number> = {
  Ethereum: 8,
  Solana: 0.01,
  Base: 0.05,
  Arbitrum: 0.3,
  Optimism: 0.2,
  'BNB Chain': 0.15,
  Polygon: 0.05,
  Avalanche: 0.3,
  Linea: 0.1,
  Scroll: 0.2,
  zkSync: 0.1,
  Blast: 0.05,
  Mantle: 0.05,
  Berachain: 0.05,
  Hyperliquid: 0.01,
};

export function gasUsd(chain: string): number {
  return GAS_USD[chain] ?? 1;
}

/** Farm capital tier from the protocol's own TVL. */
function capitalFor(p: SnapshotProtocol): number {
  if (p.tvl_usd >= 5_000_000_000) return 250;
  if (p.tvl_usd >= 1_000_000_000) return 150;
  if (p.tvl_usd >= 100_000_000) return 100;
  return 50;
}

/** Hold length from the protocol's age: younger protocols get a longer qualifying window. */
function holdDaysFor(age: number | null): number {
  if (age === null) return 45;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}

/** The category's one action, in words a farmer can follow. */
function actionFor(p: SnapshotProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) {
    return `Supply $${capital} of USDC to ${name} on ${chain} as a lender and keep the position open.`;
  }
  if (c.includes('dex') || c.includes('leveraged farm')) {
    return `Provide $${capital} of liquidity to ${name}'s main pool on ${chain} and keep the position open.`;
  }
  if (c.includes('yield')) {
    return `Deposit $${capital} of USDC into ${name}'s main vault on ${chain} and hold the receipt tokens.`;
  }
  if (c.includes('derivative') || c.includes('perpetual') || c.includes('options')) {
    return `Deposit $${capital} of USDC as margin on ${name} on ${chain} and open one small hedged trade.`;
  }
  if (c.includes('prediction')) return `Fund $${capital} on ${name} and place one market position on ${chain}.`;
  if (c.includes('curator') || c.includes('allocator') || c.includes('risk')) {
    return `Deposit $${capital} into a ${name} vault on ${chain} and keep the vault shares.`;
  }
  if (c.includes('stable')) return `Mint or deposit $${capital} of the stable asset through ${name} on ${chain}.`;
  if (c.includes('rwa')) return `Mint $${capital} of ${name}'s yield asset on ${chain} and hold it.`;
  if (c.includes('insurance')) return `Buy $${capital} of cover from ${name} on ${chain} and keep the policy.`;
  if (c.includes('bridge')) return `Bridge $${capital} of USDC to ${chain} through ${name} and use the funds in its app.`;
  if (c.includes('staking') || c.includes('restak')) return `Stake $${capital} of the chain's staking asset through ${name} and keep the receipt.`;
  if (c.includes('launchpad')) return `Deposit $${capital} of USDC into ${name}'s launch pool on ${chain} and join one sale.`;
  if (c.includes('farm')) return `Deposit $${capital} of USDC into ${name}'s farm on ${chain} and keep the position open.`;
  return `Deposit $${capital} of USDC into ${name} on ${chain} and keep the position open.`;
}

/**
 * A protocol's farm plan: seven steps, each an action with a cost and a
 * time. The four quantities a farmer budgets are four separate steps, so
 * none hides inside another: capital (step 2), spend on gas and fees
 * (step 3), active time (step 4) and hold days (step 5). Derived from the
 * protocol's own record (category, chains, TVL, age) — never from a
 * hand-written list of names. Gas figures are estimates per chain.
 */
export function farmSteps(p: SnapshotProtocol, age: number | null): FarmStep[] {
  const chain = chainOf(p);
  const capital = capitalFor(p);
  const hold = holdDaysFor(age);
  const gas = gasUsd(chain);
  const gasText = gas < 1 ? `$${gas}` : `$${gas.toFixed(0)}`;
  const weeklyGas = gas < 1 ? `$${(gas * 2).toFixed(2)}` : `$${(gas * 2).toFixed(0)}`;
  return [
    {
      text: `Use a fresh wallet that holds only the funds you plan to farm, and keep its seed phrase offline on paper.`,
      cost: 'no capital, about $1 of gas for the first transaction',
      time: '5 minutes',
    },
    {
      text: `Capital — ${actionFor(p, capital, chain)} This $${capital} is the whole position, no more.`,
      cost: `$${capital} of capital plus about ${gasText} of gas on ${chain}`,
      time: '15 minutes to set up',
    },
    {
      text: `Spend — on ${chain} one transaction costs about ${gasText} in gas (estimate, not a live quote); budget about ${weeklyGas} a week for one action plus one exit later.`,
      cost: `about ${weeklyGas} a week on ${chain}`,
      time: '2 minutes a week to check the gas price',
    },
    {
      text: `Active time — make one qualifying action each week, such as a deposit, a borrow, a swap or a vote, so the wallet stays active.`,
      cost: `about ${gasText} of gas a week`,
      time: '10 minutes a week of active time',
    },
    {
      text: `Hold — keep the position open for at least ${hold} days so the activity is counted in more than one snapshot.`,
      cost: `the $${capital} stays in the position for ${hold} days`,
      time: `${hold} days`,
    },
    {
      text: `Before you claim anything, open the protocol's own points or rewards page from its official site and never pay to claim; a link in a DM or a random post is a scam.`,
      cost: 'no fee to check, and never pay to claim',
      time: '10 minutes',
    },
    {
      text: `Write the wallet, the dates and every transaction hash in a farm log so you can repeat the position or unwind it later.`,
      cost: 'nothing but the log',
      time: '5 minutes',
    },
  ];
}
/** The live-token protocols, by market cap, for the dashboard's separate lane. */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX' && p.mcap_usd !== null)
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1))
    .slice(0, LIVE_ROWS)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      change_7d: p.change_7d,
    }));
}

/** A board row's compact form for data.js, farm plan included. */
export function radarRow(row: BoardRow, watchlist: Set<string>): RadarRow {
  return {
    rank: row.rank,
    slug: row.slug,
    name: row.name,
    category: row.category,
    chains: row.chains,
    tvl_usd: row.tvl_usd,
    change_7d: row.change_7d,
    mcap_usd: row.mcap_usd,
    listed_at: row.listed_at,
    age_days: row.age_days,
    implied_value_usd: row.implied_value_usd,
    peer_multiple: row.model.peer_multiple,
    peer_n: row.model.peer_n,
    base_usd: row.model.base_usd,
    growth_multiplier: row.model.growth_multiplier,
    chain_multiplier: row.model.chain_multiplier,
    token_odds: row.model.token_odds,
    p1_usd: row.model.p1_usd,
    p2_usd: row.model.p2_usd,
    global_multiple: row.model.global_multiple,
    beta: row.model.beta,
    cat_dev: row.model.cat_dev,
    watchlist: watchlist.has(row.slug),
    farm_steps: row.farm_steps,
  };
}

/** Everything the dashboard renders, from the snapshot. */
export function buildRadar(snapshot: Snapshot, model: ModelConstants = MODEL): { board: BoardRow[]; radar: RadarData } {
  const comps = buildComps(snapshot, model);
  const board = buildBoard(snapshot, comps, model);
  const live = liveRows(snapshot);
  const validation = validateCrossSectional(snapshot, model);
  const watchlist = new Set(snapshot.watchlist);
  const early = board.filter((r) => !watchlist.has(r.slug)).length;
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model,
    model_version: MODEL_VERSION,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: early,
    live_size: live.length,
    validation,
    rows: board.map((r) => radarRow(r, watchlist)),
    live,
    comps: snapshot.protocols
      .filter(isComp)
      .sort((a, b) => (a.slug < b.slug ? -1 : 1))
      .map((p) => ({
        slug: p.slug,
        category: p.category,
        chains: p.chains,
        tvl_usd: p.tvl_usd,
        change_7d: p.change_7d,
        mcap_usd: p.mcap_usd,
        listed_at: p.listed_at,
      })),
    category_stats: Object.fromEntries(
      [...comps.by_category.entries()].map(([k, v]) => [k, { live: v.live, total: v.total, n_comps: v.n, multiple: round4(v.multiple) }]),
    ),
    global_multiple: round4(comps.global_multiple),
    global_live_rate: round4(comps.global_live_rate),
    blend: (() => {
      const fit = fitBlend(snapshot.protocols.filter(isComp));
      return {
        beta: round4(fit.beta),
        anchor: round4(fit.anchor),
        n_comps: fit.n,
        by_category: Object.fromEntries(
          [...fit.by_category.entries()].map(([k, v]) => [k, { dev: round4(v.dev), n: v.n }]),
        ),
      };
    })(),
    board_max_implied: board.length > 0 ? board[0]!.implied_value_usd : 0,
  };
  return { board, radar };
}

/** The snapshot out of a file's text, refused unless it is the shape the model scores. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) {
    throw new SnapshotError('snapshot.json has no floor_usd');
  }
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) {
    throw new SnapshotError('snapshot.json has no watchlist of slugs');
  }
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return { as_of: o.as_of, source: o.source, floor_usd: o.floor_usd, protocols, watchlist: o.watchlist as string[] };
}

/** Why a board is not one the gate will take, or null: coverage, ranks, order, one shared value, farm steps. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}: a board that ranks nothing by value is not a ranking`;
  }
  for (const r of board) {
    const steps = r.farm_steps;
    if (steps.length < 3 || steps.length > 12) return `${r.slug} has ${steps.length} farm steps`;
    for (const s of steps) if (s.trim().length < 20 || s.trim().length > 600) return `${r.slug} has a farm step of ${s.trim().length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0 || r.implied_value_usd > 1e14) {
      return `${r.slug} has implied value ${r.implied_value_usd}`;
    }
    if (typeof r.name !== 'string' || r.name.length === 0) return `${r.slug} has no name`;
  }
  return null;
}

/** A compact data.js: the dashboard's whole dataset as one script, no fetch and no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
