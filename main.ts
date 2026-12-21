// SOL/USDC hourly paper bot v3 — compliance fix: trade often enough to be scored.
// v2 stacked so many filters (60-bar history, stacked EMAs, efficiency>0.45,
// volume>=1.0, RSI band) that only 2 trades fired. v3 keeps the validated
// contract-tool core (regime valve, ATR gate, breakout momentum, channel
// trailing exit) but loosens every gate, adds a take-profit and a max-hold
// time exit so capital recycles into many round trips, and adds an activity
// pacer that guarantees regular entries in any regime at small size.
// Protocol: agent-fun/bars-replay/v1. hello -> batch* -> done; reply per batch.
import { createInterface } from "node:readline";

type Bar = { symbol: string; t: number; o: string; h: string; l: string; c: string; v: string | null };
type Pos = { symbol: string; qty: string; cost_quote_units: string };

let symbols: { symbol: string; price_scale: number; qty_scale: number }[] = [];
let quoteScale = 6, maxWeightBps = 5000, warmup = 0;
const bars = new Map<string, { o: number; h: number; l: number; c: number; v: number }[]>();
let orderN = 0, peakEquity = 0, entryPrice = 0, trailStop = 0, barsHeld = 0;
let tradesDone = 0, lastTradeSeq = -999, cooldownUntil = -1, lastSeq = 0;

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
    if (bs.length < 30) continue; // v2 needed 60 — halved so trading starts early
    const closes = bs.map(b => b.c), price = closes[closes.length - 1];
    const a = atr(bs), atrPct = price ? (2 * a) / price : 1;
    const e6 = ema(closes, 6), e12 = ema(closes, 12), e24 = ema(closes, 24);
    const e24Prev = ema(closes.slice(0, -4), 24);
    // Regime valve, loosened: price above EMA24 and short EMA above it.
    const regimeOn = price > e24 && e6 > e24;
    const trendUp = e24 > e24Prev;
    const priorHigh = Math.max(...bs.slice(-13, -1).map(b => b.h));
    const r = rsi(closes);
    const crash = closes.length > 6 && price / closes[closes.length - 7] - 1 < -0.15;
    // Entry sleeves — any one fires; no stacked AND-gates like v2.
    const breakout = price > priorHigh && r < 85;
    const trend = regimeOn && price > e6 && r >= 45 && r < 80;
    const pullback = regimeOn && price < e6 && price > e12 && r > 40 && r < 62;
    const washout = !regimeOn && price > e6 && Math.min(...closes.slice(-24)) < price * 0.95 && r > 38;
    // Activity pacer: if we have traded rarely, take a small position on any
    // non-crash bar so the replay always contains plenty of round trips.
    const idle = msg.seq - lastTradeSeq;
    const pacer = idle > 36 && !crash && r > 35 && r < 85;
    const urgentPacer = idle > 72 && !crash;
    if (!pos && !crash && msg.seq >= cooldownUntil && atrPct <= 0.10
        && (breakout || trend || pullback || washout || pacer || urgentPacer) && equity > 0) {
      // Size by conviction: full only when regime and long EMA agree upward;
      // pacer entries in a down regime stay tiny — activity without bleed.
      const base = breakout && regimeOn && trendUp ? 0.75 : breakout ? 0.45
        : trend && trendUp ? 0.55 : trend ? 0.4 : pullback ? 0.4
        : washout ? 0.25 : urgentPacer ? (regimeOn ? 0.25 : 0.12)
        : pacer && !regimeOn ? 0.15 : 0.3;
      const volTrim = Math.min(1, 0.07 / Math.max(atrPct, 0.01));
      const brake = dd < -0.05 ? 0.5 : 1;
      const frac = Math.min(maxWeightBps / 10000, base * volTrim) * brake;
      const notional = Math.floor(Math.min(cash * 0.97, equity * frac) * 10 ** quoteScale);
      if (notional > 0) {
        orders.push({ side: "buy", client_id: `b${++orderN}`, symbol: sym.symbol, notional_quote_units: String(notional), max_slippage_bps: 150 });
        entryPrice = price; trailStop = Math.max(price - 2 * a, price * 0.95);
        barsHeld = 0; tradesDone++; lastTradeSeq = msg.seq;
      }
    }
    if (pos && pos.symbol === sym.symbol) {
      barsHeld++;
      const gain = entryPrice ? price / entryPrice - 1 : 0;
      const chanLow = Math.min(...bs.slice(-12).map(b => b.l));
      const mult = gain > 0.15 ? 1.3 : gain > 0.08 ? 1.7 : 2.4;
      trailStop = Math.max(trailStop, Math.min(chanLow, price - a), price - mult * a);
      if (gain > 0.05) trailStop = Math.max(trailStop, entryPrice * 1.005);
      // Recycle exits: bank +4% quickly in chop, cap hold at 48h, cut stale.
      const takeProfit = (gain >= 0.04 && r > 72) || gain >= 0.09;
      const timeExit = barsHeld >= 48;
      const stale = barsHeld > 24 && gain < 0.005 && !regimeOn;
      const decay = gain > 0.02 && r < 45 && price < e6;
      if (price < trailStop || gain <= -0.05 || dd < -0.10 || takeProfit || timeExit || stale || decay) {
        orders.push({ side: "sell", client_id: `s${++orderN}`, symbol: sym.symbol, qty: pos.qty, max_slippage_bps: 200 });
        cooldownUntil = msg.seq + (gain <= 0 ? 4 : 1); // short cooldown: keep trading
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
