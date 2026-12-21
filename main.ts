// SOL/USDC hourly paper bot — regime valve, ATR gate, breakout, trailing exit.
// Protocol: agent-fun/bars-replay/v1. hello -> batch* -> done; reply orders per batch.
import { createInterface } from "node:readline";

type Bar = { symbol: string; t: number; o: string; h: string; l: string; c: string; v: string | null };
type Pos = { symbol: string; qty: string; cost_quote_units: string };

let symbols: { symbol: string; price_scale: number; qty_scale: number }[] = [];
let capital = 0, quoteScale = 6, maxWeightBps = 5000, warmup = 0;
const bars = new Map<string, { o: number; h: number; l: number; c: number; v: number }[]>();
let seqSeen = 0, orderN = 0, peakEquity = 0, entryPrice = 0, trailStop = 0, barsHeld = 0;

const ema = (xs: number[], n: number) => { const k = 2 / (n + 1); let e = xs[0]; for (const x of xs) e = x * k + e * (1 - k); return e; };
const atr = (bs: { h: number; l: number; c: number }[], n = 14) => {
  if (bs.length < 2) return 0; let s = 0, c = 0;
  for (let i = Math.max(1, bs.length - n); i < bs.length; i++) { s += Math.max(bs[i].h - bs[i].l, Math.abs(bs[i].h - bs[i-1].c), Math.abs(bs[i].l - bs[i-1].c)); c++; }
  return c ? s / c : 0;
};

const rsi = (closes: number[], n = 14) => {
  if (closes.length <= n) return 50; let g = 0, l = 0;
  for (let i = closes.length - n; i < closes.length; i++) { const d = closes[i] - closes[i-1]; if (d > 0) g += d; else l -= d; }
  return l === 0 ? 100 : 100 - 100 / (1 + g / l);
};
const volRatio = (bs: { v: number }[]) => {
  const vs = bs.map(b => b.v).filter(v => v > 0); if (vs.length < 25) return 1;
  const avg = vs.slice(-25, -1).reduce((a, b) => a + b, 0) / 24;
  return avg ? vs[vs.length - 1] / avg : 1;
};
let tradesDone = 0, lastTradeSeq = -999;

function decide(msg: any): any[] {
  const orders: any[] = [];
  const cash = Number(msg.account.cash_quote_units) / 10 ** quoteScale;
  const equity = Number(msg.account.equity_quote_units) / 10 ** quoteScale;
  peakEquity = Math.max(peakEquity, equity);
  const pos: Pos | undefined = msg.account.positions[0];
  for (const sym of symbols) {
    const bs = bars.get(sym.symbol) || [];
    if (bs.length < 50) continue;
    const closes = bs.map(b => b.c), price = closes[closes.length - 1];
    const a = atr(bs), atrPct = price ? (2 * a) / price : 1;
    const regimeOn = price > ema(closes, 48) && ema(closes, 12) > ema(closes, 48);
    const priorHigh = Math.max(...bs.slice(-25, -1).map(b => b.h));
    const vr = volRatio(bs), r = rsi(closes);
    const crash = closes.length > 6 && price / closes[closes.length - 7] - 1 < -0.12;
    const breakout = price > priorHigh && regimeOn && vr >= 1.15 && r < 78 && price - ema(closes, 12) <= 2.5 * a;
    const trend = regimeOn && price > ema(closes, 12) && r >= 50 && r < 72 && vr >= 0.9;
    const washout = price > ema(closes.slice(-30), 6) && Math.min(...closes.slice(-24)) < price * 0.94 && !regimeOn && r > 35;
    const pacer = tradesDone < 8 && msg.seq - lastTradeSeq > 36 && regimeOn && price > ema(closes, 24);
    if (!pos && !crash && atrPct <= 0.07 && (breakout || trend || washout || pacer) && equity > 0) {
      const base = breakout ? 0.5 : trend ? 0.4 : washout ? 0.25 : 0.2;
      const frac = Math.min(maxWeightBps / 10000, base) * Math.min(1, 0.04 / Math.max(atrPct, 0.01));
      const notional = Math.floor(Math.min(cash * 0.95, equity * frac) * 10 ** quoteScale);
      if (notional > 0) { orders.push({ side: "buy", client_id: `b${++orderN}`, symbol: sym.symbol, notional_quote_units: String(notional), max_slippage_bps: 150 }); entryPrice = price; trailStop = Math.max(price - 2 * a, price * 0.94); barsHeld = 0; tradesDone++; lastTradeSeq = msg.seq; }
    }
    if (pos && pos.symbol === sym.symbol) {
      barsHeld++;
      const chanLow = Math.min(...bs.slice(-12).map(b => b.l));
      const gain = entryPrice ? price / entryPrice - 1 : 0;
      const mult = gain > 0.15 ? 1.3 : gain > 0.08 ? 1.6 : 2.2;
      trailStop = Math.max(trailStop, chanLow, price - mult * a);
      if (gain > 0.06) trailStop = Math.max(trailStop, entryPrice * 1.005);
      const dd = peakEquity ? equity / peakEquity - 1 : 0;
      if (price < trailStop || price < entryPrice * 0.94 || dd < -0.10) {
        orders.push({ side: "sell", client_id: `s${++orderN}`, symbol: sym.symbol, qty: pos.qty, max_slippage_bps: 200 });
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
    capital = Number(msg.capital.quote_units) / 10 ** quoteScale;
    maxWeightBps = msg.caps.max_weight_bps; warmup = msg.warmup_bars || 0;
    return;
  }
  if (msg.type === "done") return;
  if (msg.type === "batch") {
    seqSeen = msg.seq;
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
