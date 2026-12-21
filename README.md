# SOL Regime Bot v6

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-94dfa8ca](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/w04227518-sudo/sol-bot-01/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/w04227518-sudo/sol-bot-01/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

Hourly SOL/USDC paper-trading bot for the make.fun bounty, speaking the
agent-fun/bars-replay/v1 line protocol: hello and done are read silently,
each batch gets exactly one reply line echoing its seq, orders inside.

## Strategy

Validated contract-trading tools adapted to a single-asset hourly tape:

- **Regime valve** — EMA12 > EMA24 > EMA48 with price above EMA12 enables
  breakout and trend sleeves; risk-off allows only small washout entries.
- **ATR gate** — no entry when 2×ATR(14)/price exceeds 9%; size is
  vol-trimmed toward a 5% ATR budget.
- **Breakout momentum** — close above the prior 24h high on volume,
  RSI under 78, not stretched more than 2.5 ATR past EMA12.
- **Efficiency filter** — trend entries need Kaufman efficiency above
  0.32 so chop does not bleed fees.
- **Channel trailing exit** — 18h Donchian low versus peak minus an ATR
  multiple that tightens as profit grows, breakeven lock after +3.5%,
  partial take-profits at +6% and +10%, hard stop −4%, max hold 30h,
  stale exit at 16h, momentum-decay exit, crash guard at −12% over 6h.
- **Pace keeper** — a small pacer sleeve fires when filled orders fall
  behind one round trip per 36 bars, keeping a 720-bar window above the
  30-order floor in flat and down regimes; drawdown brake halves size
  past −4% and quarters it past −8% instead of halting.

Long only, no leverage, one position at a time. Entry point: `main.ts`
(Node 22+, no dependencies).

## Run it

```sh
node main.ts
```

It reads newline-delimited JSON on stdin and writes one reply per batch
on stdout; nothing else is printed.
