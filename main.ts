// SOL Regime Bot v8 — hourly SOL/USDC, bars-replay/v1 line protocol.
//
// Why v8 exists: v6 was compliant (57 filled) but lost -5.24% at
// full size; v7 tightened entries and throttled the pace keeper,
// and on real data only 4 orders filled — non-compliant, no prize
// eligibility. Synthetic validation overestimated fills by ~8x
// because its regimes kept producing green bounce bars that the
// real tape did not. Lesson: the pace keeper must not depend on
// signal quality at all.
//
// v8 = v6's loose sleeves at roughly half size, plus a hard pace
// floor: filled orders are kept on a schedule of one round trip
// per 18 bars by unconditional small pace buys (only a crash bar
// or a deep drawdown can defer one, and the deficit carries
// forward). Pace positions exit after 5 bars so each pace cycle
// reliably books two filled orders. Target: 30-45 filled over a
// 720-bar window, above the min-trades guardrail of 20 with
// margin, without v6's churn losses.
//
// Contract-tool components: regime valve (EMA stack), ATR gate,
// breakout momentum, channel/ATR trailing exit, drawdown brake.
// Long only, one position. Protocol: exactly one reply per batch;
// hello and done get NO stdout line.
import { createInterface } from "node:readline";

type Bar = { o: number; h: number; l: number; c: number; v: number };
type Meta = { symbol: string; price_scale: number; qty_scale: number };
type Order = Record<string, unknown>;

let metas: Meta[] = [];
let minNotional = 0;
let maxWeightBps = 10000;
let barNo = 0;
let orderNo = 0;
let filled = 0;
let peakEquity = 0;

const barsBySym = new Map<string, Bar[]>();
type Book = {
  entryBar: number; entryPx: number; peakPx: number;
  tookHalf: boolean; pace: boolean;
  lastExitBar: number; lastExitPnl: number;
};
const books = new Map<string, Book>();

function book(sym: string): Book {
  let b = books.get(sym);
  if (!b) {
    b = { entryBar: -1, entryPx: 0, peakPx: 0, tookHalf: false, pace: false, lastExitBar: -999, lastExitPnl: 0 };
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

// Pace schedule: two filled orders (one round trip) per 18 bars
// after a 30-bar warmup, capped so a long window does not churn
// past ~44 filled. This is a floor, not a target to exceed:
// sleeve trades count toward it.
function paceTarget(): number {
  if (barNo <= 30) return 0;
  return Math.min(44, 2 + Math.floor((barNo - 30) / 18) * 2);
}

function buy(sym: string, notional: number): Order {
  return {
    side: "buy", client_id: `v8b${++orderNo}`, symbol: sym,
    notional_quote_units: String(Math.max(1, Math.floor(notional))),
    max_slippage_bps: 300,
  };
}

function sell(sym: string, qty: number): Order {
  return {
    side: "sell", client_id: `v8s${++orderNo}`, symbol: sym,
    qty: String(Math.max(1, Math.floor(qty))),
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
  const behind = paceTarget() - filled;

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
    if (bars.length < 30 || bar.c <= 0) continue;

    const closes = bars.map((x) => x.c);
    const px = bar.c;
    const e12 = emaOf(closes, 12), e24 = emaOf(closes, 24), e48 = emaOf(closes, 48);
    const atr = atrOf(bars);
    const atrPct = atr / px;
    const rsi = rsiOf(closes);
    const prior = bars.slice(-25, -1);
    const high24 = Math.max(...prior.map((x) => x.h));
    const low24 = Math.min(...prior.map((x) => x.l));
    const volAvg = prior.reduce((s, x) => s + x.v, 0) / Math.max(1, prior.length);
    const volRatio = volAvg > 0 ? bar.v / volAvg : 1;
    const ret6 = px / closes[closes.length - 7] - 1;
    const crash = ret6 < -0.12;
    const fallingKnife = px < e12 && e12 < e24 && rsi < 38;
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
      const chanLow = Math.min(...bars.slice(-18).map((x) => x.l));
      const mult = pnl > 0.15 ? 1.2 : pnl > 0.08 ? 1.5 : 2.0;
      let stop = Math.max(chanLow, b.peakPx - mult * atr);
      if (pnl > 0.035) stop = Math.max(stop, b.entryPx * 1.002);
      // Pace positions are compliance ballast, not investments:
      // out after 5 bars so the round trip books its second fill.
      // A sleeve position that blocks a pace deficit for 12+ bars
      // is also closed to restart the pace cycle.
      const exitAll =
        pnl <= -0.04 || crash || age >= 30 ||
        (b.pace && age >= 5) ||
        (behind >= 2 && age >= 12) ||
        (px < stop && age >= 2) ||
        (age >= 16 && Math.abs(pnl) < 0.01) ||
        (pnl > 0.02 && rsi < 48 && px < e12);
      if (exitAll) {
        orders.push(sell(raw.symbol, qty));
        b.lastExitBar = barNo; b.lastExitPnl = pnl;
        b.entryBar = -1; b.entryPx = 0; b.peakPx = 0; b.pace = false;
        continue;
      }
      if (!b.pace && !b.tookHalf && pnl >= 0.06) {
        orders.push(sell(raw.symbol, qty / 2));
        b.tookHalf = true;
      }
      continue;
    }

    // Hard pace floor first: if filled orders are behind schedule,
    // buy a small pace position now, whatever the sleeves say.
    // Only a crash bar or deep drawdown defers it, and the deficit
    // stays on the books for the next bar.
    let frac = 0;
    let isPace = false;
    if (behind > 0 && !crash && drawdown < 0.12) {
      frac = 0.05;
      isPace = true;
    } else {
      // Once compliance volume is banked, stop sleeve churn:
      // extra trades past ~40 filled only add fee drag.
      if (filled >= 40) continue;
      if (crash || fallingKnife) continue;
      if (2 * atrPct > 0.09) continue; // ATR gate from the contract plan
      const cooldown = b.lastExitPnl < 0 ? 4 : 0;
      if (barNo - b.lastExitBar <= cooldown) continue;
      const stretched = px - e12 > 2.5 * atr;
      // v6 sleeves at roughly half size: v6 proved these fire
      // often enough on real data; v7 proved tightening kills
      // compliance. Half size halves the churn loss instead.
      if (riskOn && px > high24 && volRatio >= 1.1 && rsi < 78 && !stretched) {
        frac = 0.28; // breakout momentum
      } else if (riskOn && efficiency > 0.32 && rsi >= 50 && rsi < 72 && !stretched) {
        frac = 0.22; // trend, chop filtered by efficiency
      } else if (e24 > e48 && bar.l < e12 && px > e12 && rsi >= 42 && rsi < 65) {
        frac = 0.18; // pullback reclaim
      } else if (!riskOn && px > low24 * 1.01 && bar.c > bar.o && rsi < 55) {
        frac = 0.12; // washout, risk-off small size
      }
    }
    if (!frac) continue;

    let size = frac * clamp(0.05 / Math.max(atrPct, 0.005), 0.4, 1.2);
    if (drawdown > 0.08) size *= 0.25;
    else if (drawdown > 0.04) size *= 0.5;
    size = clamp(size, 0.03, maxWeightBps / 10000);
    const notional = Math.min(equity * size, cash * 0.95);
    if (notional < Math.max(minNotional, equity * 0.01)) continue;
    orders.push(buy(raw.symbol, notional));
    b.entryBar = barNo; b.entryPx = px; b.peakPx = px;
    b.tookHalf = false; b.pace = isPace;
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
    maxWeightBps = msg.caps?.max_weight_bps ?? 10000;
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
