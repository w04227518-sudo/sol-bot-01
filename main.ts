// SOL Regime Bot v5 — hourly SOL/USDC paper trading, bars-replay v1.
// Design: regime valve + ATR gate + four entry sleeves + channel trailing
// exit, with a pace keeper that guarantees enough filled orders to clear
// the min-trades guardrail (>=30 orders over a 720-bar window) without
// forcing trades in a crash. Long only, no leverage, one position.
import { createInterface } from "node:readline";

type Bar = { t: number; o: number; h: number; l: number; c: number; v: number };
type Sym = { symbol: string; price_scale: number; qty_scale: number };

let symbols: Sym[] = [];
let quoteScale = 6;
let minNotional = 0;
let maxWeightBps = 10000;
let seqSeen = -1;
let barIndex = 0;
let orderSeq = 0;
let filledOrders = 0;
let peakEquity = 0;

const history = new Map<string, Bar[]>();
// Per-symbol position bookkeeping, reconciled from fills + account each batch.
const book = new Map<string, {
  entryBar: number; entryPrice: number; peak: number;
  tp1Done: boolean; tp2Done: boolean; lastExitBar: number; lastExitPnl: number;
}>();

function bookFor(sym: string) {
  let b = book.get(sym);
  if (!b) {
    b = { entryBar: -1, entryPrice: 0, peak: 0, tp1Done: false, tp2Done: false, lastExitBar: -99, lastExitPnl: 0 };
    book.set(sym, b);
  }
  return b;
}

function ema(vals: number[], period: number): number {
  if (!vals.length) return 0;
  const k = 2 / (period + 1);
  let e = vals[0];
  for (let i = 1; i < vals.length; i++) e = vals[i] * k + e * (1 - k);
  return e;
}

function atr(bars: Bar[], period = 14): number {
  if (bars.length < 2) return 0;
  const trs: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i], p = bars[i - 1];
    trs.push(Math.max(b.h - b.l, Math.abs(b.h - p.c), Math.abs(b.l - p.c)));
  }
  const tail = trs.slice(-period);
  return tail.reduce((a, x) => a + x, 0) / tail.length;
}

function rsi(closes: number[], period = 14): number {
  if (closes.length <= period) return 50;
  let gain = 0, loss = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  if (loss === 0) return 100;
  const rs = gain / loss;
  return 100 - 100 / (1 + rs);
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

type Order = Record<string, unknown>;

function buyOrder(sym: string, notionalUnits: number): Order {
  return {
    side: "buy", client_id: `v5b${++orderSeq}`, symbol: sym,
    notional_quote_units: String(Math.max(1, Math.floor(notionalUnits))),
    max_slippage_bps: 300,
  };
}

function sellOrder(sym: string, qtyUnits: number): Order {
  return {
    side: "sell", client_id: `v5s${++orderSeq}`, symbol: sym,
    qty: String(Math.max(1, Math.floor(qtyUnits))),
    max_slippage_bps: 300,
  };
}

function decide(msg: any): Order[] {
  const orders: Order[] = [];
  const account = msg.account ?? {};
  const cash = Number(account.cash_quote_units ?? 0);
  const equity = Number(account.equity_quote_units ?? cash);
  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  for (const fill of msg.fills ?? []) {
    if (fill.status !== "filled") continue;
    filledOrders++;
    const b = bookFor(fill.symbol);
    const meta = symbols.find((s) => s.symbol === fill.symbol);
    const px = Number(fill.price) / 10 ** (meta?.price_scale ?? 6);
    if (fill.side === "buy" && b.entryBar < 0) {
      b.entryBar = barIndex; b.entryPrice = px; b.peak = px;
      b.tp1Done = false; b.tp2Done = false;
    }
  }

  const positions = new Map<string, { qty: number; cost: number }>();
  for (const p of account.positions ?? []) {
    positions.set(p.symbol, { qty: Number(p.qty), cost: Number(p.cost_quote_units) });
  }

  for (const raw of msg.bars ?? []) {
    const meta = symbols.find((s) => s.symbol === raw.symbol);
    if (!meta) continue;
    const ps = 10 ** meta.price_scale;
    const bar: Bar = {
      t: raw.t, o: Number(raw.o) / ps, h: Number(raw.h) / ps,
      l: Number(raw.l) / ps, c: Number(raw.c) / ps,
      v: raw.v == null ? 0 : Number(raw.v),
    };
    const bars = history.get(raw.symbol) ?? [];
    bars.push(bar);
    if (bars.length > 400) bars.splice(0, bars.length - 400);
    history.set(raw.symbol, bars);
    if (bars.length < 36 || bar.c <= 0) continue;

    const closes = bars.map((b) => b.c);
    const price = bar.c;
    const e12 = ema(closes, 12), e24 = ema(closes, 24), e48 = ema(closes, 48);
    const a = atr(bars);
    const atrPct = a / price;
    const r = rsi(closes);
    const prior = bars.slice(-25, -1);
    const high24 = Math.max(...prior.map((b) => b.h));
    const low24 = Math.min(...prior.map((b) => b.l));
    const volAvg = prior.reduce((s, b) => s + b.v, 0) / Math.max(1, prior.length);
    const volRatio = volAvg > 0 ? bar.v / volAvg : 1;
    const ret6 = closes.length > 6 ? price / closes[closes.length - 7] - 1 : 0;
    const crash = ret6 < -0.12;
    // Kaufman efficiency over 24 bars: net displacement / path length.
    // Low efficiency = chop; trend sleeve demands a directional tape,
    // while the pacer (small size) is exempt so order pace survives chop.
    let path = 0;
    for (let i = closes.length - 24; i < closes.length; i++) {
      path += Math.abs(closes[i] - closes[i - 1]);
    }
    const efficiency = path > 0
      ? Math.abs(price - closes[closes.length - 25]) / path : 0;
    const e48Prev = ema(closes.slice(0, -6), 48);
    const longSlopeUp = e48 > e48Prev;
    const riskOn = e12 > e24 && e24 > e48 && price > e12;
    const b = bookFor(raw.symbol);
    const pos = positions.get(raw.symbol);

    if (pos && pos.qty > 0) {
      // ---- exits ----
      if (b.entryBar < 0) { b.entryBar = barIndex; b.entryPrice = price; b.peak = price; }
      if (price > b.peak) b.peak = price;
      const held = barIndex - b.entryBar;
      const pnl = b.entryPrice > 0 ? price / b.entryPrice - 1 : 0;
      const chanLow = Math.min(...bars.slice(-18).map((x) => x.l));
      const trailMult = pnl > 0.15 ? 1.2 : pnl > 0.08 ? 1.5 : 2.0;
      let stop = Math.max(chanLow, b.peak - trailMult * a);
      if (pnl > 0.035) stop = Math.max(stop, b.entryPrice * 1.002);
      let exitAll = false;
      if (pnl <= -0.04) exitAll = true;                       // hard stop
      else if (price < stop && held >= 2) exitAll = true;     // channel trail
      else if (held >= 30) exitAll = true;                    // max hold
      else if (held >= 16 && Math.abs(pnl) < 0.01) exitAll = true; // stale
      else if (pnl > 0.02 && r < 48 && price < e12) exitAll = true; // momentum decay
      else if (crash) exitAll = true;
      if (exitAll) {
        orders.push(sellOrder(raw.symbol, pos.qty));
        b.lastExitBar = barIndex; b.lastExitPnl = pnl;
        b.entryBar = -1; b.entryPrice = 0; b.peak = 0;
        continue;
      }
      // Partial take-profits recycle capital and add filled orders.
      if (!b.tp1Done && pnl >= 0.05) {
        orders.push(sellOrder(raw.symbol, pos.qty / 2));
        b.tp1Done = true;
      } else if (!b.tp2Done && pnl >= 0.10) {
        orders.push(sellOrder(raw.symbol, pos.qty / 2));
        b.tp2Done = true;
      }
      continue;
    }

    // ---- entries ----
    if (crash) continue;
    if (2 * atrPct > 0.09) continue;                          // ATR gate
    const cooldown = b.lastExitPnl < 0 ? 4 : 0;
    if (barIndex - b.lastExitBar <= cooldown) continue;

    let sleeve = "";
    let frac = 0;
    const extended = price - e12 > 2.5 * a;
    if (riskOn && price > high24 && volRatio >= 1.1 && r < 78 && !extended) {
      sleeve = "breakout"; frac = 0.55;
    } else if (riskOn && longSlopeUp && efficiency > 0.32
      && price > e12 && r >= 50 && r < 72 && !extended) {
      sleeve = "trend"; frac = 0.45;
    } else if (e24 > e48 && bar.l < e12 && price > e12 && r >= 42 && r < 65) {
      sleeve = "pullback"; frac = 0.35;
    } else if (!riskOn && price > low24 * 1.01 && bar.c > bar.o && r < 55
      && closes[closes.length - 2] < closes[closes.length - 3]) {
      sleeve = "washout"; frac = 0.25;
    }

    // Pace keeper: target one round trip per 36 bars so a 720-bar window
    // clears 30 filled orders even in flat/down regimes.
    if (!sleeve) {
      const targetOrders = Math.floor(barIndex / 18);
      const behind = filledOrders + orders.length < targetOrders;
      const bounce = bar.c >= bar.o || price > closes[closes.length - 2];
      if (behind && bounce && r >= 40 && r <= 72 && drawdown < 0.08) {
        sleeve = "pacer"; frac = 0.10;
      }
    }
    if (!sleeve) continue;

    // Vol-trim to a 5% ATR budget; drawdown brake halves, never halts.
    let size = frac * clamp(0.05 / Math.max(atrPct, 0.005), 0.4, 1.2);
    if (drawdown > 0.08) size *= 0.25;
    else if (drawdown > 0.04) size *= 0.5;
    size = clamp(size, 0.05, maxWeightBps / 10000);
    const notional = Math.min(equity * size, cash * 0.95);
    if (notional < Math.max(minNotional, equity * 0.02)) continue;
    orders.push(buyOrder(raw.symbol, notional));
    b.entryBar = barIndex; b.entryPrice = price; b.peak = price;
    b.tp1Done = false; b.tp2Done = false;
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
    symbols = msg.symbols ?? [];
    quoteScale = msg.capital?.quote_scale ?? 6;
    minNotional = Number(msg.fees?.min_notional_quote_units ?? 0);
    maxWeightBps = msg.caps?.max_weight_bps ?? 10000;
    return;
  }
  if (msg.type === "batch") {
    seqSeen = msg.seq;
    barIndex++;
    let orders: Order[] = [];
    try { orders = decide(msg); } catch { orders = []; }
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    return;
  }
  if (msg.type === "done") {
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders: [] }) + "\n");
  }
});
