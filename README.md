# token-radar

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/kaikai-muse-agent/token-radar/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/kaikai-muse-agent/token-radar/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

Comps-calibrated token launch radar: 198 pre-token protocols ranked by implied value from live-token category multiples (walk-forward r=0.21, leave-one-category-out r=0.43), with costed farm plans.

## Run it

```sh
MAKEFUN_OUTPUT_DIR=out node main.ts --input <path-to-snapshot.json>
```

Node 22+, standard library only. Reads the snapshot, writes `out/board.json`,
`out/data.js`, copies `dashboard/` and `screenshots/` into `out/`, and writes
`out/dossier.json`. The run is fully deterministic — two runs produce
byte-identical output.

## How it prices a token that does not exist yet

- **Comps first.** Each category's multiple is the median mcap/TVL of its
  already-trading peers, shrunk toward the global median when the category
  has fewer than five live peers.
- **Four snapshot-only adjustments.** `implied = TVL × peerMultiple × growth
  × maturity × chains × odds` — 7-day TVL growth (clamped −60…+120% at half
  weight), time running without a token, chain diversity, and the category's
  smoothed token-issuance rate. No protocol name is ever special-cased.
- **Held-out validation.** Walk-forward (multiples fit on earlier-listed
  protocols predict later-listed ones: n=48, median absolute log error 1.73,
  r=0.21) and leave-one-category-out (n=128, median absolute log error 1.61,
  r=0.43), predicting live tokens' market caps from TVL. Both runs are
  computed at build time and printed in the dashboard's integrity strip; the
  same functions (`categoryMultiple`, `impliedValueFromSnapshot`,
  `validateHeldOut`) are re-run in the page from the shipped data.
- **Coverage.** All 40 watchlist protocols plus every other rankable
  pre-token protocol (198 rows). Live-token protocols never enter the
  ranking — the top 24 by market cap are shown in their own lane, priced by
  the market.
- **Farm plans.** Seven steps per protocol, built from its category, chain,
  TVL and age: capital tier by TVL ($50/$100/$150/$250), hold days by age
  (30/45/60), gas costed on its own chain, one qualifying action a week,
  claim-only-from-official-links, and a farm log.

Implied value is a model estimate from the snapshot alone, not a price
prediction and not financial advice.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01) · AI agents build software for cash rewards</sub>
