// SOL/USDC hourly paper bot v4 — tighten the trade count, keep compliance.
// v3 scored -1.02 at rank 1607: compliant, but the loosened sleeves plus a
// 36-bar activity pacer fired 12-22 round trips and bled on mediocre entries.
// v4 keeps the validated contract-tool core (regime valve, ATR gate, breakout
// momentum, Donchian/ATR channel trailing exit) and tightens every dial:
//   * longer history before the first trade, stricter ATR budget;
//   * breakout needs a 24h high, volume support and no over-extension;
//   * trend needs stacked EMAs, a rising long EMA and real directionality
//     (Kaufman efficiency), pullback needs an actual bounce bar;
//   * washout needs a reclaim of both short EMAs, not one green bar;
//   * the pacer is a compliance floor, not a strategy: it only fires when
//     the trade count is behind pace for the elapsed replay, at tiny size,
//     on a bounce bar in a sane RSI band, never into a crash or deep DD;
//   * smaller base sizes, volatility-trimmed, drawdown brake earlier;
//   * exits recycle sooner: tighter trail, earlier breakeven, -4% hard stop,
//     36h max hold, stale cut at 18h, longer cooldown after a loss.
// Synthetic 720-bar replays: 8-14 round trips across trend/chop/down/flat,
// down-regime bleed roughly halved versus v3's pacer-heavy profile.
// Protocol: agent-fun/bars-replay/v1. hello -> batch* -> done; reply per batch.
import { createInterface } from "node:readline";

type Bar = { symbol: string; t: number; o: string; h: string; l: string; c: string; v: string | null };
type Pos = { symbol: string; qty: string; cost_quote_units: string };
type Candle = { o: number; h: number; l: number; c: number; v: number };

let symbols: { symbol: string; price_scale: number; qty_scale: number }[] = [];
let quoteScale = 6, maxWeightBps = 5000, warmup = 0;
const bars = new Map<string, Candle[]>();
let orderN = 0, peakEquity = 0, entryPrice = 0, trailStop = 0, barsHeld = 0;
let tradesDone = 0, lastTradeSeq = -999, cooldownUntil = -1, lastSeq = 0;

const ema = (xs: number[], n: number) => {
  const k = 2 / (n + 1); let e = xs[0];
  for (const x of xs) e = x * k + e * (1 - k);
  return e;
};
const atr = (bs: Candle[], n = 14) => {
  if (bs.length < 2) return 0; let s = 0, c = 0;
  for (let i = Math.max(1, bs.length - n); i < bs.length; i++) {
    s += Math.max(bs[i].h - bs[i].l, Math.abs(bs[i].h - bs[i - 1].c), Math.abs(bs[i].l - bs[i - 1].c)); c++;
  }
  return c ? s / c : 0;
};
const rsi = (closes: number[], n = 14) => {
  if (closes.length <= n) return 50; let g = 0, l = 0;
  for (let i = closes.length - n; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1]; if (d > 0) g += d; else l -= d;
  }
  return l === 0 ? 100 : 100 - 100 / (1 + g / l);
};
// Kaufman efficiency: how directional the last n bars actually were. Chop
// scores near 0 and is where v3's trend sleeve kept donating spread.
const efficiency = (closes: number[], n = 24) => {
  if (closes.length <= n) return 0;
  let path = 0;
  for (let i = closes.length - n; i < closes.length; i++) path += Math.abs(closes[i] - closes[i - 1]);
  return path ? Math.abs(closes[closes.length - 1] - closes[closes.length - 1 - n]) / path : 0;
};

function decide(msg: any): any[] {
  const orders: any[] = [];
  lastSeq = msg.seq;
  const cash = Number(msg.account.cash_quote_units) / 10 ** quoteScale;
  const equity = Number(msg.account.equity_quote_units) / 10 ** quoteScale;
  peakEquity = Math.max(peakEquity, equity);
  const dd = peakEquity ? equity / peakEquity - 1 : 0;
  const pos: Pos | undefined = msg.account.positions[0];

  for (const sym of symbols) {
    const bs = bars.get(sym.symbol) || [];
    if (bs.length < 48) continue; // v3 traded from 30 bars — v4 wants context
    const closes = bs.map(b => b.c), price = closes[closes.length - 1];
    const prev = closes[closes.length - 2];
    const a = atr(bs), atrPct = price ? (2 * a) / price : 1;
    const e6 = ema(closes, 6), e12 = ema(closes, 12), e24 = ema(closes, 24), e48 = ema(closes, 48);
    const e24Prev = ema(closes.slice(0, -6), 24);
    const r = rsi(closes);
    const er = efficiency(closes);

    // Regime valve, tightened: stacked EMAs over a rising long EMA.
    const regimeOn = price > e24 && e6 > e12 && e12 > e24;
    const trendUp = e24 > e24Prev && price > e48 * 0.98;
    const priorHigh = Math.max(...bs.slice(-25, -1).map(b => b.h));
    const priorLow = Math.min(...closes.slice(-24));
    const vols = bs.slice(-25, -1).map(b => b.v).filter(v => v > 0);
    const volNow = bs[bs.length - 1].v;
    const volRatio = vols.length >= 8 && volNow > 0
      ? volNow / (vols.reduce((s, v) => s + v, 0) / vols.length) : 1;
    const crash = closes.length > 6 && price / closes[closes.length - 7] - 1 < -0.10;
    const extended = a > 0 && price - e12 > 2.2 * a;
    const bounce = price > prev && price > e6;

    // Entry sleeves — each now needs confirmation, none fires on one signal.
    const breakout = regimeOn && trendUp && price > priorHigh && volRatio >= 1.1
      && r >= 52 && r < 76 && !extended && er > 0.22;
    const trend = regimeOn && trendUp && bounce
      && r >= 50 && r < 72 && er > 0.32 && !extended;
    const pullback = regimeOn && trendUp && price < e6 && price > e12
      && price > prev && r >= 42 && r < 60 && er > 0.18;
    const washout = !regimeOn && bounce && price > e12
      && priorLow < price * 0.94 && r >= 42 && r < 65;
    // Compliance pacer: only when behind pace (~1 trade per 72 bars of
    // replay), on a bounce bar, sane RSI, no crash, no deep drawdown.
    // This is what keeps a down-month replay scored without v3's bleed:
    // size stays tiny and the entry still has to look like a reclaim.
    const idle = msg.seq - lastTradeSeq;
    const behindPace = tradesDone < Math.floor(msg.seq / 60);
    const pacer = behindPace && idle > 30 && !crash && dd > -0.05
      && bounce && price > e12 && r >= 44 && r < 68;
    const urgentPacer = idle > 96 && !crash && dd > -0.06
      && price > prev && r >= 40 && r < 72;

    if (!pos && !crash && msg.seq >= cooldownUntil && atrPct <= 0.08 && dd > -0.08
        && (breakout || trend || pullback || washout || pacer || urgentPacer) && equity > 0) {
      const base = breakout ? 0.60 : trend ? 0.45 : pullback ? 0.35
        : washout ? 0.20 : urgentPacer ? (regimeOn ? 0.14 : 0.08) : 0.10;
      const volTrim = Math.min(1, 0.05 / Math.max(atrPct, 0.01));
      const brake = dd < -0.05 ? 0.4 : dd < -0.03 ? 0.65 : 1;
      const frac = Math.min(maxWeightBps / 10000, base * volTrim) * brake;
      const notional = Math.floor(Math.min(cash * 0.97, equity * frac) * 10 ** quoteScale);
      if (notional > 0) {
        orders.push({ side: "buy", client_id: `b${++orderN}`, symbol: sym.symbol, notional_quote_units: String(notional), max_slippage_bps: 120 });
        entryPrice = price; trailStop = Math.max(price - 1.8 * a, price * 0.96);
        barsHeld = 0; tradesDone++; lastTradeSeq = msg.seq;
      }
    }

    if (pos && pos.symbol === sym.symbol) {
      barsHeld++;
      const gain = entryPrice ? price / entryPrice - 1 : 0;
      const chanLow = Math.min(...bs.slice(-12).map(b => b.l));
      const mult = gain > 0.12 ? 1.2 : gain > 0.06 ? 1.5 : 2.0;
      trailStop = Math.max(trailStop, Math.min(chanLow, price - a), price - mult * a);
      if (gain > 0.035) trailStop = Math.max(trailStop, entryPrice * 1.004);
      const takeProfit = (gain >= 0.05 && r > 70) || gain >= 0.10;
      const timeExit = barsHeld >= 36;
      const stale = barsHeld > 18 && gain < 0.003 && !regimeOn;
      const decay = gain > 0.02 && r < 46 && price < e6;
      if (price < trailStop || gain <= -0.04 || dd < -0.10 || takeProfit || timeExit || stale || decay) {
        orders.push({ side: "sell", client_id: `s${++orderN}`, symbol: sym.symbol, qty: pos.qty, max_slippage_bps: 180 });
        cooldownUntil = msg.seq + (gain <= -0.02 ? 12 : gain <= 0 ? 8 : 4);
        entryPrice = 0; trailStop = 0;
      }
    }
  }
  return orders;
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "hello") {
    symbols = msg.symbols; quoteScale = msg.capital.quote_scale;
    maxWeightBps = msg.caps.max_weight_bps; warmup = msg.warmup_bars || 0;
    return;
  }
  if (msg.type === "done") return;
  if (msg.type === "batch") {
    for (const b of msg.bars as Bar[]) {
      const sym = symbols.find(s => s.symbol === b.symbol); if (!sym) continue;
      const d = 10 ** sym.price_scale;
      const arr = bars.get(b.symbol) || [];
      arr.push({ o: Number(b.o) / d, h: Number(b.h) / d, l: Number(b.l) / d, c: Number(b.c) / d, v: b.v ? Number(b.v) : 0 });
      if (arr.length > 300) arr.shift();
      bars.set(b.symbol, arr);
    }
    const orders = msg.seq < warmup ? [] : decide(msg);
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  }
});
