// Harborlight — regime-aware hourly Solana bars bot (agent-fun/bars-replay/v1).
//
// Idea: round-trip cost (fee + slippage + pool impact) is a few dozen bps,
// so trade in meaningful size on a slow clock, let gross exposure follow
// the market regime, and let fast hourly stops handle the exits. The
// scored window starts with no history, so bar 0 opens a diversified
// probe; from then on every symbol is scored on blended momentum, an EMA
// trend term, a small oversold-dip (mean-reversion) bonus and a
// volatility penalty, and the book is rebalanced toward score-tilted,
// vol-damped target weights every REBALANCE bars. No clock, randomness,
// network or environment reads: identical bars give identical orders.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE = 12; // bars between target-weight rebalances
const PROBE_GROSS = 0.25; // bar-0 diversified probe, fraction of equity
const MAX_WEIGHT = 0.24; // per-symbol cap, inside the 25% harness cap
const MIN_TRADE = 0.05; // skip top-ups/trims below this fraction of equity
const STOP_LOSS = 0.03; // exit a position 3% below its average cost
const TRAIL_ARM = 0.03; // trailing stop arms after a 3% gain
const TRAIL_GAP = 0.025; // ... and exits 2.5% below the peak close
const SLIPPAGE_BPS = 60;

interface Track {
  closes: number[]; // close prices in USDC, oldest first
  peak: number; // highest close since the position was (re)opened
  held: boolean;
}

const tracks = new Map<string, Track>();

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (!t) {
    t = { closes: [], peak: 0, held: false };
    tracks.set(symbol, t);
  }
  return t;
}

/** Return over the last `n` bars, or null without enough history. */
function ret(closes: number[], n: number): number | null {
  if (closes.length <= n) return null;
  const then = closes[closes.length - 1 - n]!;
  return then > 0 ? closes[closes.length - 1]! / then - 1 : null;
}

function ema(closes: number[], span: number): number {
  const k = 2 / (span + 1);
  let v = closes[0]!;
  for (let i = 1; i < closes.length; i++) v += k * (closes[i]! - v);
  return v;
}

/** Per-bar return volatility over the last `n` bars. */
function vol(closes: number[], n: number): number {
  const rs: number[] = [];
  for (let i = Math.max(1, closes.length - n); i < closes.length; i++) {
    if (closes[i - 1]! > 0) rs.push(Math.log(closes[i]! / closes[i - 1]!));
  }
  if (rs.length < 3) return 0.01;
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  return Math.sqrt(rs.reduce((a, r) => a + (r - mean) ** 2, 0) / rs.length) || 0.01;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

interface Scored {
  symbol: string;
  score: number;
  vol: number;
}

function scoreSymbol(symbol: string, closes: number[]): Scored {
  const r3 = ret(closes, 3) ?? 0;
  const r6 = ret(closes, 6) ?? 0;
  const r12 = ret(closes, 12) ?? 0;
  const r24 = ret(closes, 24) ?? r12;
  const last = closes[closes.length - 1]!;
  const trend = closes.length >= 18 ? ema(closes, 6) / ema(closes, 18) - 1 : 0;
  // Mean reversion: a sharp 6-bar dip inside a still-intact 24-bar trend
  // is a buying opportunity, not a falling knife.
  const dip = r24 > 0 && r6 < -0.02 ? Math.min(0.02, -r6 * 0.35) : 0;
  const v = vol(closes, 24);
  const score = 0.3 * r3 + 0.3 * r6 + 0.25 * r12 + 0.15 * r24 + 0.6 * trend + dip - 0.35 * v;
  return { symbol, score, vol: v };
}

/**
 * Gross exposure and breadth from the market regime: median 12-bar return
 * across symbols plus how many symbols are rising over 12 bars.
 */
function regime(scored: Scored[], closesBySymbol: Map<string, number[]>): { gross: number; breadth: number } {
  const r12s: number[] = [];
  for (const closes of closesBySymbol.values()) {
    const r = ret(closes, 12);
    if (r !== null) r12s.push(r);
  }
  if (r12s.length === 0) return { gross: PROBE_GROSS, breadth: scored.length };
  const med = median(r12s);
  const rising = r12s.filter((r) => r > 0).length;
  if (med > 0.015 && rising >= 5) return { gross: 0.98, breadth: 6 };
  if (med > 0.002 && rising >= 4) return { gross: 0.7, breadth: 5 };
  if (med > -0.015) return { gross: 0.25, breadth: 4 };
  return { gross: 0.06, breadth: 2 }; // broad decline: mostly cash
}

function onBatch(state: BarsState): OrderInput[] {
  const equity = Number(state.equity) / 1e6;
  if (equity <= 0) return [];
  const symbols = [...state.symbols.keys()].sort();

  // Fold this batch's closes into the per-symbol history.
  const closesBySymbol = new Map<string, number[]>();
  for (const symbol of symbols) {
    const bar = state.latest.get(symbol);
    const t = track(symbol);
    if (bar && bar.t === state.t) {
      const info = state.symbols.get(symbol)!;
      t.closes.push(Number(bar.c) / 10 ** info.price_scale);
      if (t.closes.length > 96) t.closes.shift();
    }
    if (t.closes.length > 0) closesBySymbol.set(symbol, t.closes);
  }
  if (closesBySymbol.size === 0 || state.warmingUp) return [];

  const orders: OrderInput[] = [];
  const heldValue = (symbol: string): number => {
    const pos = state.positions.get(symbol);
    return pos ? Number(state.value(symbol, pos.qty)) / 1e6 : 0;
  };

  // Fast risk exits run every bar, ahead of the slow rotation clock.
  const stopped = new Set<string>();
  for (const symbol of symbols) {
    const pos = state.positions.get(symbol);
    const closes = closesBySymbol.get(symbol);
    if (!pos || pos.qty === 0n || !closes) continue;
    const t = track(symbol);
    const last = closes[closes.length - 1]!;
    if (!t.held) {
      t.held = true;
      t.peak = last;
    }
    t.peak = Math.max(t.peak, last);
    const cost = Number(pos.cost) / 1e6;
    const value = heldValue(symbol);
    const pnl = cost > 0 ? value / cost - 1 : 0;
    const trailing = pnl > TRAIL_ARM && last < t.peak * (1 - TRAIL_GAP);
    if (pnl < -STOP_LOSS || trailing) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      stopped.add(symbol);
      t.held = false;
      t.peak = 0;
    }
  }
  for (const symbol of symbols) {
    if (!state.positions.has(symbol)) {
      const t = track(symbol);
      t.held = false;
      t.peak = 0;
    }
  }

  const seq = state.seq - state.warmupBars;
  const isProbe = seq === 0;
  if (!isProbe && seq % REBALANCE !== 0) return orders;

  // Target weights: regime gross spread over the top-`breadth` symbols,
  // tilted by score and damped by volatility, capped per symbol.
  const scored = [...closesBySymbol.entries()]
    .map(([symbol, closes]) => scoreSymbol(symbol, closes))
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const { gross, breadth } = isProbe
    ? { gross: PROBE_GROSS, breadth: scored.length }
    : regime(scored, closesBySymbol);
  const picked = scored.slice(0, breadth).filter((s) => isProbe || s.score > -0.03);
  if (picked.length === 0) return orders;

  const raw = picked.map((s) => {
    const tilt = isProbe ? 1 : Math.max(0.35, 1 + 6 * s.score);
    return { symbol: s.symbol, w: tilt / Math.max(0.004, s.vol) ** 0.5 };
  });
  const rawSum = raw.reduce((a, r) => a + r.w, 0);
  const targets = new Map<string, number>();
  for (const r of raw) targets.set(r.symbol, Math.min(MAX_WEIGHT, (gross * r.w) / rawSum));

  // Sell down anything above target (or no longer picked) first, so the
  // buys below are funded; sells are proportional to the excess.
  let cash = Number(state.cash) / 1e6;
  for (const symbol of symbols) {
    if (stopped.has(symbol)) continue;
    const pos = state.positions.get(symbol);
    if (!pos || pos.qty === 0n) continue;
    const value = heldValue(symbol);
    const target = (targets.get(symbol) ?? 0) * equity;
    const excess = value - target;
    if (excess > MIN_TRADE * equity && value > 0) {
      const frac = Math.min(1, excess / value);
      const qty = (pos.qty * BigInt(Math.round(frac * 1e6))) / 1_000_000n;
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
        cash += excess * 0.995;
        if (frac >= 0.999) {
          const t = track(symbol);
          t.held = false;
          t.peak = 0;
        }
      }
    }
  }

  // Then buy up toward target, largest shortfall first, respecting the
  // harness weight cap and never spending cash we do not have.
  const buys = [...targets.entries()]
    .map(([symbol, w]) => ({ symbol, shortfall: w * equity - heldValue(symbol) }))
    .filter((b) => b.shortfall > MIN_TRADE * equity && !stopped.has(b.symbol))
    .sort((a, b) => b.shortfall - a.shortfall || (a.symbol < b.symbol ? -1 : 1));
  for (const buy of buys) {
    const room = Number(state.weightRoom(buy.symbol)) / 1e6;
    const notional = Math.min(buy.shortfall, room, cash * 0.995);
    if (notional < MIN_TRADE * equity) continue;
    orders.push({
      side: 'buy',
      symbol: buy.symbol,
      notional_quote_units: BigInt(Math.floor(notional * 1e6)),
      max_slippage_bps: SLIPPAGE_BPS,
    });
    cash -= notional;
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({ onBatch });
