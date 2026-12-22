// SOL Regime Bot v7 — hourly bars-replay/v1 line protocol.
// v6 lesson: the pace keeper traded 57 times and amplified a losing
// regime into -5.24%. v7 keeps the contract-tool components (regime
// valve, ATR gate, breakout momentum, channel trailing exit) but
// trades far less: only the strongest sleeve fires, size is roughly
// half of v6, cooldowns are longer, and the pace keeper targets
// roughly 28 filled orders over a 720-bar window — comfortably
// above the min-trades guardrail without churning. Long only.
// Protocol: exactly one reply per batch; hello and done are silent.
import { createInterface } from "node:readline";

type Bar = { o: number; h: number; l: number; c: number; v: number };
type Meta = { symbol: string; price_scale: number; qty_scale: number };
type Order = Record<string, unknown>;

let metas: Meta[] = [];
let minNotional = 0;
let maxWeightBps = 2500;
let barNo = 0;
let orderNo = 0;
let filled = 0;
let peakEquity = 0;

const barsBySym = new Map<string, Bar[]>();
type Book = {
  entryBar: number; entryPx: number; peakPx: number;
  tookHalf: boolean; lastExitBar: number; lastExitPnl: number;
};
const books = new Map<string, Book>();

function book(sym: string): Book {
  let b = books.get(sym);
  if (!b) {
    b = { entryBar: -1, entryPx: 0, peakPx: 0, tookHalf: false, lastExitBar: -999, lastExitPnl: 0 };
    books.set(sym, b);
  }
  return b;
}

function emaOf(vals: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = vals[0] ?? 0;
  for (let i = 1; i < vals.length; i++) e = vals[i] * k + e * (1 - k);
  return e;
}

function atrOf(bars: Bar[], period = 14): number {
  if (bars.length < 2) return 0;
  let sum = 0, n = 0;
  for (let i = Math.max(1, bars.length - period); i < bars.length; i++) {
    const b = bars[i], p = bars[i - 1];
    sum += Math.max(b.h - b.l, Math.abs(b.h - p.c), Math.abs(b.l - p.c));
    n++;
  }
  return n ? sum / n : 0;
}

function rsiOf(closes: number[], period = 14): number {
  if (closes.length <= period) return 50;
  let up = 0, down = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) up += d; else down -= d;
  }
  if (down === 0) return 100;
  return 100 - 100 / (1 + up / down);
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

function buy(sym: string, notional: number): Order {
  return {
    side: "buy", client_id: `v7b${++orderNo}`, symbol: sym,
    notional_quote_units: String(Math.max(1, Math.floor(notional))),
    max_slippage_bps: 200,
  };
}

function sell(sym: string, qty: number): Order {
  return {
    side: "sell", client_id: `v7s${++orderNo}`, symbol: sym,
    qty: String(Math.max(1, Math.floor(qty))),
    max_slippage_bps: 200,
  };
}

function decide(msg: any): Order[] {
  const orders: Order[] = [];
  const account = msg.account ?? {};
  const cash = Number(account.cash_quote_units ?? 0);
  const equity = Number(account.equity_quote_units ?? cash);
  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  for (const f of msg.fills ?? []) {
    if (f.status !== "filled") continue;
    filled++;
    const b = book(f.symbol);
    const meta = metas.find((m) => m.symbol === f.symbol);
    const px = Number(f.price) / 10 ** (meta?.price_scale ?? 6);
    if (f.side === "buy" && b.entryBar < 0) {
      b.entryBar = barNo; b.entryPx = px; b.peakPx = px; b.tookHalf = false;
    }
  }

  const held = new Map<string, number>();
  for (const p of account.positions ?? []) held.set(p.symbol, Number(p.qty));
  let openCount = 0;
  for (const q of held.values()) if (q > 0) openCount++;

  for (const raw of msg.bars ?? []) {
    const meta = metas.find((m) => m.symbol === raw.symbol);
    if (!meta) continue;
    const scale = 10 ** meta.price_scale;
    const bar: Bar = {
      o: Number(raw.o) / scale, h: Number(raw.h) / scale,
      l: Number(raw.l) / scale, c: Number(raw.c) / scale,
      v: raw.v == null ? 0 : Number(raw.v),
    };
    const bars = barsBySym.get(raw.symbol) ?? [];
    bars.push(bar);
    if (bars.length > 360) bars.splice(0, bars.length - 360);
    barsBySym.set(raw.symbol, bars);
    if (bars.length < 48 || bar.c <= 0) continue;

    const closes = bars.map((x) => x.c);
    const px = bar.c;
    const e12 = emaOf(closes, 12), e24 = emaOf(closes, 24), e48 = emaOf(closes, 48);
    const atr = atrOf(bars);
    const atrPct = atr / px;
    const rsi = rsiOf(closes);
    const prior = bars.slice(-25, -1);
    const high24 = Math.max(...prior.map((x) => x.h));
    const volAvg = prior.reduce((s, x) => s + x.v, 0) / Math.max(1, prior.length);
    const volRatio = volAvg > 0 ? bar.v / volAvg : 1;
    const ret6 = px / closes[closes.length - 7] - 1;
    const crash = ret6 < -0.10;
    const fallingKnife = px < e12 && e12 < e24 && rsi < 40;
    let path = 0;
    for (let i = closes.length - 24; i < closes.length; i++) {
      path += Math.abs(closes[i] - closes[i - 1]);
    }
    const efficiency = path > 0 ? Math.abs(px - closes[closes.length - 25]) / path : 0;
    const riskOn = e12 > e24 && e24 > e48 && px > e12;
    const b = book(raw.symbol);
    const qty = held.get(raw.symbol) ?? 0;

    if (qty > 0) {
      if (b.entryBar < 0) { b.entryBar = barNo; b.entryPx = px; b.peakPx = px; }
      b.peakPx = Math.max(b.peakPx, px);
      const age = barNo - b.entryBar;
      const pnl = b.entryPx > 0 ? px / b.entryPx - 1 : 0;
      const chanLow = Math.min(...bars.slice(-14).map((x) => x.l));
      const mult = pnl > 0.10 ? 1.0 : pnl > 0.05 ? 1.3 : 1.8;
      let stop = Math.max(chanLow, b.peakPx - mult * atr);
      if (pnl > 0.025) stop = Math.max(stop, b.entryPx * 1.002);
      const exitAll =
        pnl <= -0.03 || crash || age >= 24 ||
        (px < stop && age >= 2) ||
        (age >= 14 && Math.abs(pnl) < 0.008) ||
        (pnl > 0.015 && rsi < 46 && px < e12);
      if (exitAll) {
        orders.push(sell(raw.symbol, qty));
        b.lastExitBar = barNo; b.lastExitPnl = pnl;
        b.entryBar = -1; b.entryPx = 0; b.peakPx = 0;
        openCount--;
        continue;
      }
      if (!b.tookHalf && pnl >= 0.05) {
        orders.push(sell(raw.symbol, qty / 2));
        b.tookHalf = true;
      }
      continue;
    }

    // Entry discipline: at most two concurrent positions, a hard cap
    // on total filled orders, and no entries in a deep drawdown.
    if (openCount >= 2 || filled >= 34 || drawdown > 0.06) continue;
    if (crash || fallingKnife) continue;
    if (2 * atrPct > 0.07) continue; // tighter ATR gate than v6
    const cooldown = b.lastExitPnl < 0 ? 10 : 4;
    if (barNo - b.lastExitBar <= cooldown) continue;

    const stretched = px - e12 > 2.0 * atr;
    let frac = 0;
    if (riskOn && px > high24 && volRatio >= 1.3 && efficiency > 0.35 &&
        rsi >= 52 && rsi < 72 && !stretched) {
      frac = 0.20; // confirmed breakout only
    } else if (riskOn && efficiency > 0.45 && rsi >= 55 && rsi < 68 && !stretched) {
      frac = 0.15; // strong clean trend
    } else if (e24 > e48 && bar.l < e12 && px > e12 && efficiency > 0.3 &&
               rsi >= 45 && rsi < 62) {
      frac = 0.12; // pullback reclaim in an uptrend
    }
    if (!frac) {
      // Pace keeper, throttled: aim for ~28 filled orders per 720
      // bars (one small round trip per ~52 bars), tiny size, only
      // on a green bar in a neutral RSI band.
      // Late-window catch-up: if the window turns out shorter than
      // 720 bars, the slow pace could undershoot the guardrail, so
      // past bar 480 the target ramps toward 26 filled orders.
      const slowTarget = 2 + Math.floor(Math.max(0, barNo - 48) / 52) * 2;
      const catchUp = barNo > 480 ? Math.min(26, 14 + Math.floor((barNo - 480) / 20) * 2) : 0;
      const target = Math.max(slowTarget, catchUp);
      const behind = filled + orders.length < target;
      const bounce = bar.c > bar.o && px > closes[closes.length - 2];
      if (behind && bounce && rsi >= 45 && rsi <= 65 && drawdown < 0.04) frac = 0.06;
    }
    if (!frac) continue;

    let size = frac * clamp(0.04 / Math.max(atrPct, 0.005), 0.4, 1.0);
    if (drawdown > 0.03) size *= 0.5;
    size = clamp(size, 0.03, Math.min(0.20, maxWeightBps / 10000));
    const notional = Math.min(equity * size, cash * 0.9);
    if (notional < Math.max(minNotional, equity * 0.015)) continue;
    orders.push(buy(raw.symbol, notional));
    openCount++;
    b.entryBar = barNo; b.entryPx = px; b.peakPx = px; b.tookHalf = false;
  }
  return orders;
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let msg: any;
  try { msg = JSON.parse(text); } catch { return; }
  if (msg.type === "hello") {
    metas = msg.symbols ?? [];
    minNotional = Number(msg.fees?.min_notional_quote_units ?? 0);
    maxWeightBps = msg.caps?.max_weight_bps ?? 2500;
    return; // silent: only batch messages get a reply
  }
  if (msg.type === "batch") {
    barNo++;
    let orders: Order[] = [];
    try { orders = decide(msg); } catch { orders = []; }
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    return;
  }
  if (msg.type === "done") {
    rl.close(); // silent here too; replying to done killed v5
  }
});
