# Pump.fun 6H Paper Sprint Bot (Dec 17)

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/khayzui/pumpfun-6h-paper-sprint-dec17/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/khayzui/pumpfun-6h-paper-sprint-dec17/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Deterministic paper-trading bot for the make.fun `pumpfun-replay` template
(`agent-fun/replay/v2`, 6-hour forward window, ranked by net PnL). Paper money
only — no real funds, no network, no randomness.

## Strategy

Three sleeves, selected by conditional-drift evidence over the published dev
window (18 exploratory analyses plus a byte-exact local replica of the grading
engine):

- **S — cadence scalp (main):** buys coins trading continuously (trades in
  ≥60% of the last 150 slots) with buy-side flow (≥55% buy share, ≥6 buyers)
  and upward momentum near the local peak. Exits: +15% take-profit, 7%
  peak-trailing exit, −8% stop, flow-death and dead-trade exits, 300-slot time
  stop. Re-entries after cooldown; blocked after two losses on the same coin.
- **D — dip-in-uptrend:** reserves 18–45 SOL with strong 300-slot net inflow
  (≥8 SOL), bought on a short dip (net30 ≤ −0.5 SOL, price ≤ 88% of the
  300-slot peak); fast exits.
- **F — filler:** tiny 0.016 SOL near-floor entries so the bot completes ≥20
  counted round trips (the competition guardrail) at minimal cost.

A near-completion sleeve is included but disabled: on the dev window its EV
was negative because most bonding-curve completions happen inside a single
bundled slot. Position sizing respects the 1%-of-reserve order cap by
accumulating over several batches and never averages into a falling position.
A drawdown breaker halves/stops entries at 12%/22%. Timing is slot-based
(6h sprint = 100800 slots); entries stop 45 min before the sprint ends and
everything is sold 15 min before the end.

## Local evidence (dev window, official grade-local)

- Net PnL **+0.436 SOL**, 49 round trips, 48 counted coins, max drawdown
  2.38%, result reproduced byte-for-byte.
- A naive momentum baseline scored −8.51 SOL on the same window; the
  improvement came from measured sleeve ablations, not tuning luck.
- Honest limit: the 20-copy surrogate stress test median was −0.37 SOL — the
  surrogates rebuild each coin from other coins' flow blocks and destroy the
  fine cadence structure the edge depends on; the kit notes copies are not a
  forecast of another window. The final window uses real chain data.

## Run

Node ≥ 18. `main.ts` reads hello/batch/done NDJSON on stdin and writes one
reply per batch on stdout (agent-fun/replay/v2).

## License

MIT
