// SOL/USDC hourly paper bot v2 — capture more of strong trends, cut churn drawdown.
// Contract-tool lessons applied: regime valve + ATR gate (validated), breakout
// momentum, channel trailing exit; v2 adds trend-strength sizing, add-on buys on
// confirmed breakouts, stop-loss cooldown, and a peak-drawdown size brake.
// Protocol: agent-fun/bars-replay/v1. hello -> batch* -> done; reply orders per batch.
import { createInterface } from "node:readline";

type Bar = { symbol: string; t: number; o: string; h: string; l: string; c: string; v: string | null };
type Pos = { symbol: string; qty: string; cost_quote_units: string };

let symbols: { symbol: string; price_scale: number; qty_scale: number }[] = [];
let quoteScale = 6, maxWeightBps = 5000, warmup = 0;
const bars = new Map<string, { o: number; h: number; l: number; c: number; v: number }[]>();
let orderN = 0, peakEquity = 0, entryPrice = 0, trailStop = 0, barsHeld = 0;
let tradesDone = 0, lastTradeSeq = -999, cooldownUntil = -1, addsDone = 0;

const ema = (xs: number[], n: number) => { const k = 2 / (n + 1); let e = xs[0]; for (const x of xs) e = x * k + e * (1 - k); return e; };
const atr = (bs: { h: number; l: number; c: number }[], n = 14) => {
  if (bs.length < 2) return 0; let s = 0, c = 0;
  for (let i = Math.max(1, bs.length - n); i < bs.length; i++) { s += Math.max(bs[i].h - bs[i].l, Math.abs(bs[i].h - bs[i - 1].c), Math.abs(bs[i].l - bs[i - 1].c)); c++; }
  return c ? s / c : 0;
};
const rsi = (closes: number[], n = 14) => {
  if (closes.length <= n) return 50; let g = 0, l = 0;
  for (let i = closes.length - n; i < closes.length; i++) { const d = closes[i] - closes[i - 1]; if (d > 0) g += d; else l -= d; }
  return l === 0 ? 100 : 100 - 100 / (1 + g / l);
};
const volRatio = (bs: { v: number }[]) => {
  const vs = bs.map(b => b.v).filter(v => v > 0); if (vs.length < 25) return 1;
  const avg = vs.slice(-25, -1).reduce((a, b) => a + b, 0) / 24;
  return avg ? vs[vs.length - 1] / avg : 1;
};

function decide(msg: any): any[] {
  const orders: any[] = [];
  const cash = Number(msg.account.cash_quote_units) / 10 ** quoteScale;
  const equity = Number(msg.account.equity_quote_units) / 10 ** quoteScale;
  peakEquity = Math.max(peakEquity, equity);
  const dd = peakEquity ? equity / peakEquity - 1 : 0;
  const pos: Pos | undefined = msg.account.positions[0];
  for (const sym of symbols) {
    const bs = bars.get(sym.symbol) || [];
    if (bs.length < 60) continue;
    const closes = bs.map(b => b.c), price = closes[closes.length - 1];
    const a = atr(bs), atrPct = price ? (2 * a) / price : 1;
    const e12 = ema(closes, 12), e24 = ema(closes, 24), e48 = ema(closes, 48);
    const e48Prev = ema(closes.slice(0, -6), 48);
    // Regime valve: stacked EMAs + long EMA rising = risk-on (contract backtest rule).
    const regimeOn = price > e48 && e12 > e24 && e24 > e48 && e48 > e48Prev;
    const strength = a ? (e12 - e48) / a : 0; // trend strength in ATR units
    const priorHigh = Math.max(...bs.slice(-25, -1).map(b => b.h));
    const vr = volRatio(bs), r = rsi(closes);
    // Efficiency ratio: net 24h move vs total path — low = chop, stand aside.
    let path = 0; for (let i = closes.length - 24; i < closes.length; i++) path += Math.abs(closes[i] - closes[i - 1]);
    const eff = path ? Math.abs(price - closes[closes.length - 25]) / path : 0;
    const crash = closes.length > 6 && price / closes[closes.length - 7] - 1 < -0.12;
    const breakout = price > priorHigh && regimeOn && vr >= 1.2 && r < 80 && price - e12 <= 2.2 * a;
    const trend = regimeOn && eff > 0.45 && price > e12 && price - e12 <= 1.5 * a && strength > 1.0 && r >= 52 && r < 74 && vr >= 1.0;
    // Washout reclaim only with a real V: deep dip, fast reclaim above EMA6, RSI turning up.
    const washout = !regimeOn && price > ema(closes.slice(-30), 6)
      && Math.min(...closes.slice(-24)) < price * 0.92 && r > 42 && vr >= 1.1;
    const pacer = tradesDone < 8 && msg.seq - lastTradeSeq > 48 && regimeOn && strength > 1.2 && eff > 0.32;
    const brake = dd < -0.03 ? 0.5 : 1; // peak-DD brake: halve size after -5%
    if (!pos && !crash && msg.seq >= cooldownUntil && atrPct <= 0.07
        && (breakout || trend || washout || pacer) && equity > 0) {
      // Capture: strong-trend breakouts get near-max weight; ATR only trims extremes.
      const base = breakout ? 0.8 : trend ? 0.6 : washout ? 0.25 : 0.35;
      const volTrim = Math.min(1, 0.055 / Math.max(atrPct, 0.01));
      const frac = Math.min(maxWeightBps / 10000, base * volTrim) * brake * (eff > 0.45 ? 1 : 0.55);
      const notional = Math.floor(Math.min(cash * 0.97, equity * frac) * 10 ** quoteScale);
      if (notional > 0) {
        orders.push({ side: "buy", client_id: `b${++orderN}`, symbol: sym.symbol, notional_quote_units: String(notional), max_slippage_bps: 150 });
        entryPrice = price; trailStop = Math.max(price - 1.5 * a, price * 0.965);
        barsHeld = 0; addsDone = 0; tradesDone++; lastTradeSeq = msg.seq;
      }
    }
    if (pos && pos.symbol === sym.symbol) {
      barsHeld++;
      const gain = entryPrice ? price / entryPrice - 1 : 0;
      // Add-on: confirmed new breakout while in profit — pyramid into strength once.
      if (breakout && gain > 0.04 && addsDone < 1 && cash > equity * 0.1) {
        const add = Math.floor(Math.min(cash * 0.9, equity * 0.25 * brake) * 10 ** quoteScale);
        if (add > 0) { orders.push({ side: "buy", client_id: `b${++orderN}`, symbol: sym.symbol, notional_quote_units: String(add), max_slippage_bps: 150 }); addsDone++; }
      }
      // Channel trailing: wider early (avoid whipsaw), tightens only on big gains.
      const chanLow = Math.min(...bs.slice(-18).map(b => b.l));
      const mult = gain > 0.18 ? 1.4 : gain > 0.10 ? 1.8 : 2.6;
      trailStop = Math.max(trailStop, Math.min(chanLow, price - 1.2 * a), price - mult * a);
      if (gain > 0.07) trailStop = Math.max(trailStop, entryPrice * 1.008);
      // Momentum decay: in profit but RSI rolled over and close lost EMA12 -> bank it
      // before the channel stop gives it all back. Stale: 72h held, <1% gain -> free capital.
      const decay = gain > 0.03 && r < 48 && price < e12;
      const stale = barsHeld > 72 && gain < 0.01 && !regimeOn;
      if (price < trailStop || price < entryPrice * 0.965 || dd < -0.10 || decay || stale) {
        orders.push({ side: "sell", client_id: `s${++orderN}`, symbol: sym.symbol, qty: pos.qty, max_slippage_bps: 200 });
        if (gain <= 0) cooldownUntil = msg.seq + 18; // no revenge rebuy after a stop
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
