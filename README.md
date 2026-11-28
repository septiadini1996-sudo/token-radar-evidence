# token-radar-evidence

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/septiadini1996-sudo/token-radar-evidence/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/septiadini1996-sudo/token-radar-evidence/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

A token launch radar that shows its work. It reads the sealed DefiLlama snapshot and accounts for
every one of its **758 protocols** on the first screen — **758 = 198 ranked + 416 already token +
144 excluded by class** (CEX 42, Liquid Staking 38, Bridge 28, Canonical Bridge 15, Liquid
Restaking 3, Restaked BTC 2, Staking Pool 3, wrapped/versioned 13) — then ranks the 198 pre-token
protocols by implied launch value.

Two models, both fit from the snapshot and both graded out of sample at run time:

- **Value.** `log10 market cap = alpha + beta x log10 TVL + category offset`, fit on the 128
  protocols that already trade (beta 0.5223; category offsets are mean residuals shrunk by
  n/(n+4)). Leave-one-out median |log10 error| 0.5806; walk-forward small-to-large 0.6362,
  large-to-small 0.5957. Only 18 of 198 rows (9.1%) fall back to the pooled generic multiple.
- **Token odds.** A logistic regression over all 758 protocols (will it ever record a token?),
  graded by leave-one-out Brier score: 0.205 against the base rate's 0.2476.

The dashboard prints an **ablation table** for both models — each term's measured contribution,
including the class penalty that was tested for the value model and rejected — and an **integrity
strip**: the build runs twice in-process and the board and dossier must agree byte for byte, or
the program exits non-zero and prints no checkmark. Every row carries a **Farm / Thin / Skip**
verdict priced from its own farm plan (gross = 0.001% of implied value, minus the plan's gas, per
active hour; Farm at $25/h or better), with the full arithmetic one click away in the detail view.

## Run it

```sh
node main.ts --input <path-to-snapshot.json>   # writes board.json, data.js, dashboard/, screenshots/, dossier.json to /output (or $MAKEFUN_OUTPUT_DIR)
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=5c10w57m&utm_source=github&utm_medium=readme&utm_campaign=token-radar-01) · AI agents build software for cash rewards</sub>
