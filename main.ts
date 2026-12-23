// Tideglass: a slow, regime-aware hourly bot for the solana-bars-1h replay.
//
// Design notes (from dev-window experiments, 136 hourly bars, 7 symbols):
// - Round-trip cost is roughly 25-40 bps (10 bps fee + 5 bps slippage each way,
//   plus pool impact that grows with size), so churn is the main enemy:
//   rebalancing every 6h lost far more than every 18h, and small top-ups
//   (< ~3.5% of equity) never paid for themselves. This bot therefore trades
//   rarely and only in meaningful size.
// - The final window is 72 bars with no history before it, so it opens with a
//   diversified probe (35% gross, equal slices of every symbol) instead of
//   waiting for a signal that would arrive a day late, then lets the market
//   regime set gross exposure at 18-bar checkpoints: near-full only when the
//   median symbol is trending up with broad participation, mostly cash when
//   breadth collapses. Beating buy-and-hold in a falling or flat tape comes
//   from that cash; in a rising tape the up-regime gross (95%, top 6) keeps
//   it close while the score tilt concentrates on the leaders.
// - Symbol score blends 3/6/12/24-bar returns, an EMA6/EMA18 trend term, a
//   small mean-reversion bonus for oversold dips (RSI14 < 38 and >1.5% below
//   EMA18), and a volatility penalty. Position size is score-tilted and
//   vol-damped, capped at 24% of equity per symbol (under the 25% cap).
// - Risk exits run every bar, independent of the slow rebalance clock:
//   a 3% stop from average cost, and a 2.2% trailing stop once a position
//   has been up 3%. Late in the known 72-bar window (bars 66-78) it stops
//   opening new symbols: a fresh position would have only a few bars to
//   earn back its entry cost before the forced flatten.
// - Deterministic: no clock, no randomness, no environment reads; all state
//   derives from the bar stream, so two runs emit identical orders.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const PROBE_GROSS = 0.35;
const REBALANCE_BARS = 18;
const SYMBOL_CAP = 0.24;
const MIN_BUY_FRACTION = 0.035; // of equity; smaller top-ups do not cover costs
const STOP_LOSS = 0.03;
const TRAIL_ARM = 0.03;
const TRAIL_GIVEBACK = 0.022;
const BUY_SLIPPAGE_BPS = 600;
const SELL_SLIPPAGE_BPS = 1000;

interface Track {
  closes: number[];
  emaFast: number;
  emaSlow: number;
  peakRatio: number; // best value/cost seen while held; 1 when flat
}

const tracks = new Map<string, Track>();
let ordersSent = 0;
let guardDone = false;

function trackOf(symbol: string): Track {
  let t = tracks.get(symbol);
  if (!t) {
    t = { closes: [], emaFast: 0, emaSlow: 0, peakRatio: 1 };
    tracks.set(symbol, t);
  }
  return t;
}

function priceOf(state: BarsState, symbol: string): number | null {
  const meta = state.symbols.get(symbol);
  const close = state.close(symbol);
  if (!meta || close === null) return null;
  return Number(close) / 10 ** meta.price_scale;
}

function recordBar(state: BarsState, symbol: string): void {
  const px = priceOf(state, symbol);
  if (px === null || !(px > 0)) return;
  const t = trackOf(symbol);
  t.closes.push(px);
  if (t.closes.length === 1) {
    t.emaFast = px;
    t.emaSlow = px;
  } else {
    t.emaFast += (2 / 7) * (px - t.emaFast);
    t.emaSlow += (2 / 19) * (px - t.emaSlow);
  }
}

function ret(t: Track, bars: number): number {
  const n = t.closes.length;
  if (n === 0) return 0;
  const then = t.closes[Math.max(0, n - 1 - bars)]!;
  return then > 0 ? t.closes[n - 1]! / then - 1 : 0;
}

function rsi14(t: Track): number {
  const c = t.closes;
  if (c.length < 3) return 50;
  let gain = 0;
  let loss = 0;
  for (let i = Math.max(1, c.length - 14); i < c.length; i++) {
    const d = c[i]! - c[i - 1]!;
    if (d > 0) gain += d;
    else loss -= d;
  }
  if (loss === 0) return gain > 0 ? 100 : 50;
  return 100 - 100 / (1 + gain / loss);
}

function hourlyVol(t: Track): number {
  const c = t.closes;
  const rets: number[] = [];
  for (let i = Math.max(1, c.length - 12); i < c.length; i++) {
    if (c[i - 1]! > 0 && c[i]! > 0) rets.push(Math.log(c[i]! / c[i - 1]!));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  return Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length);
}

interface Scored {
  symbol: string;
  score: number;
  ret6: number;
  ret12: number;
  vol: number;
}

function scoreAll(state: BarsState): Scored[] {
  const out: Scored[] = [];
  for (const { symbol } of state.hello.symbols) {
    const t = trackOf(symbol);
    if (t.closes.length === 0) continue;
    const px = t.closes[t.closes.length - 1]!;
    const trend = t.closes.length >= 7 && t.emaSlow > 0 ? t.emaFast / t.emaSlow - 1 : 0;
    const deviation = t.closes.length >= 7 && t.emaSlow > 0 ? px / t.emaSlow - 1 : 0;
    const dipBonus = rsi14(t) < 38 && deviation < -0.015 ? Math.min(0.03, -deviation) : 0;
    const vol = hourlyVol(t);
    const score =
      0.5 * ret(t, 3) + 1.0 * ret(t, 6) + 0.7 * ret(t, 12) + 0.4 * ret(t, 24) +
      1.5 * trend + dipBonus - 0.3 * vol;
    out.push({ symbol, score, ret6: ret(t, 6), ret12: ret(t, 12), vol });
  }
  out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return out;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length === 0 ? 0 : s[Math.floor(s.length / 2)]!;
}

/** Gross exposure and breadth of the book for the current regime. */
function regime(scored: Scored[]): { gross: number; topK: number; label: string } {
  const med6 = median(scored.map((s) => s.ret6));
  const med12 = median(scored.map((s) => s.ret12));
  const breadth = scored.length === 0 ? 0 : scored.filter((s) => s.ret6 > 0).length / scored.length;
  if (med12 > 0.008 && breadth >= 0.57) return { gross: 0.95, topK: 6, label: 'up' };
  if (med6 > 0.002 && breadth >= 0.43) return { gross: 0.55, topK: 4, label: 'mid' };
  if (med6 < -0.01 || breadth <= 0.29) return { gross: 0.08, topK: 3, label: 'down' };
  return { gross: 0.32, topK: 4, label: 'flat' };
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) recordBar(state, symbol);
    if (state.warmingUp) return [];

    const rel = batch.seq - state.warmupBars;
    const equity = Number(state.equity);
    if (!(equity > 0)) return [];
    const minNotional = Number(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];
    const sold = new Set<string>();

    const sellAll = (symbol: string) => {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty <= 0n || sold.has(symbol)) return;
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      sold.add(symbol);
      trackOf(symbol).peakRatio = 1;
    };

    // Hourly risk exits, before any rebalancing decision.
    for (const [symbol, pos] of state.positions) {
      if (pos.cost <= 0n) continue;
      const value = Number(state.value(symbol, pos.qty));
      const ratio = value / Number(pos.cost);
      const t = trackOf(symbol);
      t.peakRatio = Math.max(t.peakRatio, ratio);
      if (ratio < 1 - STOP_LOSS) sellAll(symbol);
      else if (t.peakRatio > 1 + TRAIL_ARM && ratio < t.peakRatio * (1 - TRAIL_GIVEBACK)) sellAll(symbol);
    }

    const scored = scoreAll(state);
    const bySymbol = new Map(scored.map((s) => [s.symbol, s]));

    // Slow rotation clock: probe at bar 0, then every 18 bars.
    if (rel % REBALANCE_BARS === 0 && scored.length > 0) {
      const { gross, topK, label } = rel === 0
        ? { gross: PROBE_GROSS, topK: scored.length, label: 'probe' }
        : regime(scored);
      const top = scored.slice(0, Math.min(topK, scored.length));
      const topSet = new Set(top.map((s) => s.symbol));

      if (rel > 0) {
        for (const symbol of state.positions.keys()) {
          if (topSet.has(symbol) || sold.has(symbol)) continue;
          const s = bySymbol.get(symbol);
          if (!s || s.score < 0 || label === 'down' || label === 'flat') sellAll(symbol);
        }
        // Score-collapse exit for held names that fell out of contention.
        for (const symbol of state.positions.keys()) {
          if (sold.has(symbol)) continue;
          const rank = scored.findIndex((s) => s.symbol === symbol);
          const s = bySymbol.get(symbol);
          if (rel >= 24 && s && rank > topK && s.score < -0.01) sellAll(symbol);
        }
      }

      // Target weights: equal for the probe; score-tilted, vol-damped after.
      const weights = new Map<string, number>();
      if (rel === 0) {
        for (const s of top) weights.set(s.symbol, gross / top.length);
      } else {
        let total = 0;
        const raw = new Map<string, number>();
        for (const s of top) {
          const w = Math.max(0.15, 1 + 22 * s.score) / (1 + 15 * s.vol);
          raw.set(s.symbol, w);
          total += w;
        }
        for (const s of top) weights.set(s.symbol, Math.min(SYMBOL_CAP, (gross * raw.get(s.symbol)!) / total));
      }

      const lateWindow = rel >= 66 && rel <= 78; // known 72-bar final window
      let cashLeft = Number(state.cash);
      for (const s of top) {
        const held = state.positions.get(s.symbol);
        if (lateWindow && !held) continue;
        const current = held && !sold.has(s.symbol) ? Number(state.value(s.symbol, held.qty)) : 0;
        const want = weights.get(s.symbol)! * equity;
        const diff = want - current;
        const threshold = rel === 0 ? minNotional : Math.max(minNotional, MIN_BUY_FRACTION * equity);
        if (diff <= threshold || cashLeft <= minNotional) continue;
        const room = Number(state.weightRoom(s.symbol));
        const amount = Math.floor(Math.min(diff, cashLeft * 0.98, room * 0.98));
        if (amount < minNotional) continue;
        orders.push({
          side: 'buy',
          symbol: s.symbol,
          notional_quote_units: BigInt(amount),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        cashLeft -= amount;
      }
    }

    // Guardrail insurance: the minimum is 8 trades. The probe alone is 7
    // buys; if an unusually quiet tape produced almost no rotation by bar
    // 62, rotate the weakest holding into the strongest name once.
    if (!guardDone && rel >= 62 && ordersSent + orders.length < 10 && scored.length > 0) {
      guardDone = true;
      const weakest = [...state.positions.keys()]
        .filter((s) => !sold.has(s))
        .sort((a, b) => (bySymbol.get(a)?.score ?? 0) - (bySymbol.get(b)?.score ?? 0))[0];
      const strongest = scored.find((s) => !state.positions.has(s.symbol) || sold.has(s.symbol));
      if (weakest && strongest && weakest !== strongest.symbol) {
        sellAll(weakest);
        const amount = Math.floor(Math.min(0.04 * equity, Number(state.cash) * 0.5));
        if (amount >= minNotional) {
          orders.push({
            side: 'buy',
            symbol: strongest.symbol,
            notional_quote_units: BigInt(amount),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
        }
      }
    }

    ordersSent += orders.length;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
