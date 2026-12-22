# SOL Regime Bot v8

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-94dfa8ca](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/w04227518-sudo/sol-bot-01/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/w04227518-sudo/sol-bot-01/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

Hourly SOL/USDC paper-trading bot for the make.fun bounty, speaking the
agent-fun/bars-replay/v1 line protocol: hello and done are read silently,
each batch gets exactly one reply line echoing its seq, orders inside.

## Why v8

v6 was compliant (57 filled orders) but lost 5.24% at full size. v7
tightened entries and throttled the pace keeper; on real data only 4
orders filled, below the min-trades guardrail, so it finished
non-compliant with no prize eligibility. Synthetic validation had
overestimated fills roughly eightfold because its regimes kept
producing bounce bars the real tape did not.

v8 keeps v6's loose entry sleeves at roughly half size and makes the
pace keeper a hard floor instead of a signal: filled orders are held
to a schedule of one round trip per 18 bars by unconditional small
pace buys that exit after 5 bars. Only a crash bar or a deep drawdown
defers a pace buy, and the deficit carries forward.

## Strategy

- **Regime valve** — EMA12 > EMA24 > EMA48 with price above EMA12
  enables breakout and trend sleeves; risk-off allows only small
  washout entries.
- **ATR gate** — no sleeve entry when 2×ATR(14)/price exceeds 9%;
  size is vol-trimmed toward a 5% ATR budget.
- **Breakout momentum** — close above the prior 24h high on volume,
  RSI under 78, not stretched more than 2.5 ATR past EMA12.
- **Efficiency filter** — trend entries need Kaufman efficiency above
  0.32 so chop does not bleed fees.
- **Channel trailing exit** — 18h Donchian low versus peak minus an
  ATR multiple, breakeven lock after +3.5%, half take-profit at +6%,
  hard stop −4%, max hold 30h, stale and momentum-decay exits.
- **Hard pace floor** — one round trip per 18 bars after warmup,
  capped near 44 filled orders; pace size 5%, 5-bar time exit.
- **Drawdown brake** — size halves past −4% drawdown, quarters past
  −8%, instead of halting and breaking the pace schedule.

Long only, no leverage, one position at a time. Entry point: `main.ts`
(Node 22+, no dependencies).

## Run it

```sh
node main.ts
```

It reads newline-delimited JSON on stdin and writes one reply per batch
on stdout; nothing else is printed.
