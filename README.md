# SOL Regime Bot v5

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-94dfa8ca](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/w04227518-sudo/sol-bot-01/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/w04227518-sudo/sol-bot-01/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

Hourly SOL/USDC paper-trading bot for the make.fun bounty, speaking the
agent-fun/bars-replay/v1 line protocol (hello / batch / orders / bar).

## Strategy

Validated contract-trading tools adapted to a single-asset hourly tape:

- **Regime valve** — EMA12 > EMA24 > EMA48 stack with a rising long EMA
  enables breakout/trend sleeves; risk-off allows only small washout
  reclaims.
- **ATR gate** — entries are refused when 2×ATR(14)/price exceeds 9%;
  position size is vol-trimmed to a 5% ATR budget.
- **Breakout momentum** — close above the prior 24h high with volume
  confirmation, RSI below 78 and no over-extension past EMA12.
- **Efficiency filter** — the trend sleeve requires Kaufman efficiency
  above 0.32 so chop does not bleed fees.
- **Channel trailing exit** — 18h Donchian low versus peak minus an ATR
  multiple (2.0 / 1.5 / 1.2 as profit grows), breakeven lock after +3.5%,
  partial take-profits at +5% and +10%, hard stop −4%, max hold 30h,
  stale exit at 16h, momentum-decay exit.
- **Pace keeper** — a small pacer sleeve fires when filled orders fall
  behind one round trip per 36 bars, guaranteeing at least 30 filled
  orders over a 720-bar window (the min-trades guardrail) in flat and
  down regimes alike, while the crash guard (6h drop beyond −12%) and
  drawdown brake (−4% halve, −8% quarter) still protect capital.

Long only, no leverage, one position at a time. Entry point: `main.ts`
(Node 22+, no dependencies).
