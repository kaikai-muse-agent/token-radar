# token-radar

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/kaikai-muse-agent/token-radar/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/kaikai-muse-agent/token-radar/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

Comps-calibrated token launch radar: 198 pre-token protocols ranked by implied circulating market cap if they launched — a geometric blend √(P1 × P2) of a comps ranker (TVL × global multiple × growth × chains) and a Theil–Sen calibrator with shrunk category deviations (cross-sectional holdout n=95: pooled median absolute log error 1.1121 ≈ 3.0×, fold-mean Spearman 0.3732 — the lowest error of five models on the same sample and split, and the first version that does not lose the ranking metric to the global-median baseline; see Methodology). The launch signal is shown in its own column, never multiplied into the value.

## Run it

```sh
MAKEFUN_OUTPUT_DIR=out node main.ts --input <path-to-snapshot.json>
```

Node 22+, standard library only. Reads the snapshot, writes `out/board.json`,
`out/data.js`, copies `dashboard/` and `screenshots/` into `out/`, and writes
`out/dossier.json`. The run is fully deterministic — two runs produce
byte-identical output.

## How it prices a token that does not exist yet

- **Two components, blended.** `implied circ. mcap (if launched) =
  √(P1 × P2)`. P1 (ranker) = `TVL × globalMultiple × growth × chains` —
  the global median mcap/TVL of all live comps, tilted by 7-day TVL
  growth (clamped −60…+120% at half weight) and chain diversity (5% per
  extra chain, up to four). P2 (calibrator) = `exp(β × ln TVL + anchor +
  dev[category])` — a Theil–Sen fit of log market cap on log TVL over
  the live comps, with each category's median residual deviation shrunk
  by n/(n+8). Each component gets half the log-vote, so neither one's
  failure mode prices a row alone.
- **Why the category multiple no longer anchors the price.** v2 priced
  from each category's own median multiple. The v3 diagnosis showed that
  inside a category the multiple is a constant — it can only reorder
  between categories — and with 13 of 34 categories holding ≤2 live peers,
  the median's estimation noise is the size of the true between-category
  differences: it improved price levels while costing ranking accuracy
  (fold Spearman fell toward 0.26–0.33). In v3 the category speaks
  through P2's shrunk deviation instead; the per-row peer multiple and
  peer count stay on the board as evidence. The launch signal (the
  category's smoothed share of protocols that already have a token) is a
  separate column, never multiplied into the value. No protocol name is
  ever special-cased.
- **Cross-sectional holdout validation.** The 95 live protocols with a
  listing date, split into 4 folds by listing-date quartile; every model
  is fit on the training folds only. Five models on the same sample and
  split — A global median multiple (pooled median absolute log error
  1.5847, fold-mean Spearman 0.3553), B shrunk category multiple (1.5208,
  0.3305), C the v1 formula with the launch signal multiplied in (1.5396,
  0.3061), D the v2 candidate (1.4696, 0.2617), E the v3 blend (1.1121,
  0.3732). E has the lowest error in every fold and beats A on fold
  Spearman in three of four folds (the newest-listings fold is the loss,
  and at n=23–24 no single fold settles anything). Strict leave-one-out
  agrees: E Spearman 0.3988 / error 1.1309, ahead of A and D. The pooled
  Spearman (E 0.3600 vs A 0.3927) is printed for continuity; on this
  split 76% of its pairs are cross-fold, so it mostly grades scale
  consistency across fold models — the fold-mean is the headline. v1's
  own reported walk-forward error was 1.73 (≈ 5.6×), on a different
  split. The functions (`fitBlend`, `impliedValueFromSnapshot`,
  `validateCrossSectional`) are re-run in the page from the shipped data.
- **Coverage.** All 40 watchlist protocols plus every other rankable
  pre-token protocol (198 rows). Live-token protocols never enter the
  ranking — the top 24 by market cap are shown in their own lane, priced by
  the market.
- **Farm plans.** Seven steps per protocol, built from its category, chain,
  TVL and age, budgeting four quantities in four separate steps: capital
  tier by TVL ($50/$100/$150/$250), gas spend costed on its own chain,
  active time (one qualifying action a week, 10 minutes), and hold days by
  age (30/45/60), plus claim-only-from-official-links and a farm log.

Implied value is a model estimate from the snapshot alone, not a price
prediction and not financial advice.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01) · AI agents build software for cash rewards</sub>
