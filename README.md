# SOL Regime Bot v7

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-94dfa8ca](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/w04227518-sudo/sol-bot-01/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/w04227518-sudo/sol-bot-01/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

Hourly SOL/USDC paper-trading bot for the make.fun bars-replay/v1
harness. Long only, deterministic, one reply per batch message
(hello and done are silent).

## Strategy

Contract-plan components adapted to hourly bars:

- **Regime valve** — EMA12 > EMA24 > EMA48 stack with price above
  EMA12 defines risk-on; entries outside it are refused.
- **ATR gate** — no entry when 2×ATR(14)/price exceeds 7%.
- **Breakout momentum** — 24-bar high break with volume ≥1.3×
  average, Kaufman efficiency >0.35, RSI 52–72.
- **Channel/ATR trailing exit** — 14-bar channel low or peak minus
  an ATR multiple (tightening as profit grows), hard stop −3%,
  half off at +5%, time stop at 24 bars.
- **Pace keeper, throttled** — v6 traded 57 times and amplified a
  losing regime; v7 targets roughly 28 filled orders per 720 bars
  with tiny size, at most two concurrent positions, and a hard cap
  of 34 filled orders.

Position size is ATR-scaled and roughly half of v6, halved again
past 3% drawdown, and entries stop entirely past 6% drawdown.
