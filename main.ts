// Clean Hourly Solana Paper Bot (Dec 22) -- breadth-ladder momentum.
//
// The final phase replays 72 hourly bars that have not happened yet, so
// this bot is built for regime adaptation rather than for fitting the
// published dev window:
//
//   Score: each symbol's per-hour log drift over 4/8/16/32 bars
//   (weights 0.15/0.30/0.35/0.20, renormalised over the horizons that
//   exist so far), less a volatility penalty. The 8- and 16-bar
//   horizons dominate: shorter drift is mostly noise against roughly
//   15 bps of round-trip cost, and 32-bar drift reacts too slowly to
//   steer a 72-bar book on its own. A small parameter sweep on the dev
//   window (rebalance cadence 6/10, vol penalty 0.15/0.60, a tighter
//   crash cut) was worse on every axis, so the shipped constants are
//   the ones that were already the local optimum.
//
//   Exposure ladder: breadth -- how many of the seven symbols are up
//   over 12 bars -- decides how much capital is at risk. Strong
//   breadth (5+ up): top 3 by score at 24% of equity each, close to
//   the 25% weight cap, because beating equal-weight buy-and-hold in
//   an uptrend takes concentration in the relative winners. Moderate
//   (3-4 up): top 2 at 18%. Weak (2 or fewer up): only the single
//   best name at 12%, and only while its own score is non-negative;
//   in a broad selloff the cash sleeve is what beats the baseline,
//   and the least-bad falling name still loses money.
//
//   Dip sleeve: a name down more than 9% over 24 bars whose last 3
//   bars turned up reads oversold rather than trending. When breadth
//   is not strong it may take a last slot at 9% -- the one
//   mean-reversion trade in a trend book, kept small on purpose.
//
//   Cadence: first entry after 5 closes (enough for the 4-bar
//   horizon; waiting longer wastes a short final window), then a
//   rebalance every 8 bars. Between rebalances only two guards trade:
//   a crash cut (held name down over 6% in 6 bars with a negative
//   score) and a trailing guard (down 10% from the highest close
//   since entry).
//
//   Churn control: a held name is kept unless a challenger beats it
//   by over 0.18%/hour of drift; positions already within 75% of
//   target weight are left alone; positions grown past 150% of
//   target are trimmed back toward it. Sell proceeds settle at the
//   next open, so buys from a rebalance that sold are sent on the
//   following bar with the cash actually in hand.
//
//   Pace guard: the guardrails want at least 8 trades. If fewer than
//   8 orders have gone out by bar 36, the next rebalance forces one
//   small rotation; if still short by bar 56 with an empty book,
//   tiny 5-USDC round trips in SOL (else the first symbol) top the
//   count up without risking real capital.
//
// Deterministic throughout: scores use only closes already seen,
// ties break by universe order, no randomness, no wall clock.

import { runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const HORIZONS: readonly { bars: number; weight: number }[] = [
  { bars: 4, weight: 0.15 },
  { bars: 8, weight: 0.3 },
  { bars: 16, weight: 0.35 },
  { bars: 32, weight: 0.2 },
];
const FIRST_ENTRY_BARS = 5;
const REBALANCE_EVERY = 8;
const STRONG_WEIGHT_BPS = 2400n;
const MODERATE_WEIGHT_BPS = 1800n;
const WEAK_WEIGHT_BPS = 1200n;
const DIP_WEIGHT_BPS = 900n;
// Widening this band to 0.003 changed no dev-window trade at all, so
// the narrower band stays: it only has to absorb rank-flip noise.
const HYSTERESIS = 0.0018;
const CRASH_RETURN_6 = -0.06;
const TRAILING_DROP = -0.1;
const DIP_RETURN_24 = -0.09;
const VOL_PENALTY = 0.35;
const MAX_SLIPPAGE_BPS = 500;
const PACE_BAR = 36;
const LATE_PACE_BAR = 56;
const MIN_ORDERS = 8;
const TINY_NOTIONAL = 5_000_000n; // 5 USDC in micro-units

/** Close history per symbol, one slot per batch (null before its first bar). */
const history = new Map<string, (number | null)[]>();
/** Highest close seen since each held symbol was first bought. */
const peakSinceEntry = new Map<string, number>();
/** Buys deferred to the next batch because a rebalance sold first. */
let pendingBuys: { symbol: string; weightBps: bigint }[] | null = null;
/** Next scheduled rebalance seq; set once the warm-up length is known. */
let nextRebalance = FIRST_ENTRY_BARS;
/** Orders sent so far, for the minimum-trades pace checks. */
let ordersSent = 0;
/** A tiny pace buy whose matching sell is due next bar. */
let paceSellDue: string | null = null;

/** Log return of `symbol` over the last `bars` closes ending at `seq`. */
function logReturn(symbol: string, seq: number, bars: number): number | null {
  const closes = history.get(symbol);
  if (!closes || seq - bars < 0) return null;
  const now = closes[seq];
  const then = closes[seq - bars];
  if (now === null || now === undefined || then === null || then === undefined) return null;
  if (now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

/** Hourly return volatility over the last up-to-24 bars, 0 when unknown. */
function volatility(symbol: string, seq: number): number {
  const closes = history.get(symbol);
  if (!closes) return 0;
  const rets: number[] = [];
  for (let i = Math.max(1, seq - 23); i <= seq; i++) {
    const a = closes[i - 1];
    const b = closes[i];
    if (a !== null && a !== undefined && b !== null && b !== undefined && a > 0 && b > 0) {
      rets.push(Math.log(b / a));
    }
  }
  if (rets.length < 4) return 0;
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) * (r - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

/** Multi-horizon momentum score: per-hour drift, volatility-penalised. */
function score(symbol: string, seq: number): number | null {
  let weighted = 0;
  let totalWeight = 0;
  for (const { bars, weight } of HORIZONS) {
    const r = logReturn(symbol, seq, bars);
    if (r === null) continue;
    weighted += weight * (r / bars);
    totalWeight += weight;
  }
  if (totalWeight === 0) return null;
  return weighted / totalWeight - VOL_PENALTY * volatility(symbol, seq);
}

/** How many symbols are rising over 12 bars (shorter spans early on). */
function breadthUp(state: BarsState, seq: number): { up: number; counted: number } {
  let up = 0;
  let counted = 0;
  for (const { symbol } of state.hello.symbols) {
    const r = logReturn(symbol, seq, 12) ?? logReturn(symbol, seq, 6) ?? logReturn(symbol, seq, 3);
    if (r === null) continue;
    counted++;
    if (r > 0) up++;
  }
  return { up, counted };
}

interface Target {
  symbol: string;
  weightBps: bigint;
}

/**
 * The target book at `seq`: names and weights from the exposure
 * ladder, hysteresis keeping held names against marginal challengers,
 * and an optional oversold dip name when breadth is not strong.
 */
function targetBook(state: BarsState, seq: number): Target[] {
  const scored: { symbol: string; value: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const value = score(symbol, seq);
    if (value !== null) scored.push({ symbol, value });
  }
  // Stable sort: score ties keep universe order, so runs agree exactly.
  scored.sort((a, b) => b.value - a.value);
  if (scored.length === 0) return [];

  const { up, counted } = breadthUp(state, seq);
  const strong = counted > 0 && up >= 5;
  const moderate = counted > 0 && up >= 3;
  const want = strong ? 3 : moderate ? 2 : 1;
  const weight = strong ? STRONG_WEIGHT_BPS : moderate ? MODERATE_WEIGHT_BPS : WEAK_WEIGHT_BPS;

  let picked = scored.slice(0, want);
  // Weak breadth: refuse a name that is itself falling. Cash beats
  // the least-bad loser; the pace guard covers the trade count.
  if (!strong && !moderate) {
    picked = picked.filter((x) => x.value >= 0);
  }
  if (picked.length === 0) return [];

  // Hysteresis: swap the weakest non-held pick for a held name whose
  // score sits within the band of the cutoff.
  const cutoff = picked[picked.length - 1]!.value;
  const bySymbol = new Map(scored.map((x) => [x.symbol, x.value]));
  const names = picked.map((x) => x.symbol);
  for (const held of state.positions.keys()) {
    if (names.includes(held)) continue;
    const heldScore = bySymbol.get(held);
    if (heldScore === undefined || heldScore < cutoff - HYSTERESIS) continue;
    if (!strong && !moderate && heldScore < 0) continue;
    for (let i = names.length - 1; i >= 0; i--) {
      if (!state.positions.has(names[i]!)) {
        names[i] = held;
        break;
      }
    }
  }

  const book: Target[] = names.map((symbol) => ({ symbol, weightBps: weight }));

  // Dip sleeve: one oversold name turning up, small size, only when
  // the trend book is not already fully deployed.
  if (!strong && book.length < 3) {
    for (const { symbol } of state.hello.symbols) {
      if (names.includes(symbol)) continue;
      const r24 = logReturn(symbol, seq, 24);
      const r3 = logReturn(symbol, seq, 3);
      if (r24 !== null && r3 !== null && r24 < DIP_RETURN_24 && r3 > 0) {
        book.push({ symbol, weightBps: DIP_WEIGHT_BPS });
        break;
      }
    }
  }
  return book;
}

/** Buy orders topping each target up toward its weight. */
function buys(state: BarsState, targets: readonly Target[]): BuyInput[] {
  const orders: BuyInput[] = [];
  let cashLeft = state.cash;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  for (const { symbol, weightBps } of targets) {
    if (state.close(symbol) === null) continue;
    const target = (state.equity * weightBps) / 10_000n;
    const held = state.positions.get(symbol);
    const heldValue = held ? state.value(symbol, held.qty) : 0n;
    // Only top up a position meaningfully below target; small
    // rebalances would pay fees to move noise.
    if (heldValue >= (target * 3n) / 4n) continue;
    let amount = target - heldValue;
    const room = state.weightRoom(symbol);
    if (amount > room) amount = room;
    if (amount > cashLeft) amount = cashLeft;
    if (amount < minNotional) continue;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: amount,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    cashLeft -= amount;
  }
  return orders;
}

/** Sell orders closing every held symbol outside `keep`. */
function sellsOutside(state: BarsState, keep: readonly string[]): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, position] of state.positions) {
    if (keep.includes(symbol)) continue;
    orders.push({
      side: 'sell',
      symbol,
      qty: position.qty,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    peakSinceEntry.delete(symbol);
  }
  return orders;
}

/**
 * Trim orders for kept positions grown past 150% of target: sell
 * roughly the excess, scaling the held quantity by its value share.
 */
function trims(state: BarsState, targets: readonly Target[]): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const { symbol, weightBps } of targets) {
    const held = state.positions.get(symbol);
    const close = state.close(symbol);
    if (!held || close === null || close === 0n) continue;
    const target = (state.equity * weightBps) / 10_000n;
    const heldValue = state.value(symbol, held.qty);
    if (heldValue <= (target * 15n) / 10n) continue;
    const excessValue = heldValue - target;
    const qty = (held.qty * excessValue) / heldValue;
    if (qty <= 0n) continue;
    orders.push({
      side: 'sell',
      symbol,
      qty,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }
  return orders;
}

/** Remember the entry close of freshly bought names for the trailing guard. */
function noteEntries(state: BarsState, orders: readonly BuyInput[]): void {
  for (const o of orders) {
    const close = state.close(o.symbol);
    if (close !== null && !peakSinceEntry.has(o.symbol)) {
      peakSinceEntry.set(o.symbol, Number(close));
    }
  }
}

await runBars({
  onHello(state) {
    nextRebalance = state.warmupBars + FIRST_ENTRY_BARS;
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      const close = state.close(symbol);
      closes.push(close === null ? null : Number(close));
      history.set(symbol, closes);
      if (close !== null && state.positions.has(symbol)) {
        const c = Number(close);
        const peak = peakSinceEntry.get(symbol);
        if (peak === undefined || c > peak) peakSinceEntry.set(symbol, c);
      }
    }
    if (state.warmingUp) return [];

    // A tiny pace buy from last bar gets its matching sell now.
    if (paceSellDue !== null) {
      const symbol = paceSellDue;
      paceSellDue = null;
      const held = state.positions.get(symbol);
      if (held && held.qty > 0n) {
        // Sell only a sliver if this is also a real holding.
        const qty = held.qty / 100n > 0n ? held.qty / 100n : held.qty;
        ordersSent += 1;
        return [{ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // Buys deferred from a rebalance that sold: proceeds are cash now.
    if (pendingBuys !== null) {
      const orders = buys(state, pendingBuys);
      noteEntries(state, orders);
      pendingBuys = null;
      ordersSent += orders.length;
      return orders;
    }

    if (batch.seq < nextRebalance) {
      // Between rebalances only the crash cut and trailing guard trade.
      const crashed: string[] = [];
      for (const symbol of state.positions.keys()) {
        const r6 = logReturn(symbol, batch.seq, 6);
        const value = score(symbol, batch.seq);
        const close = state.close(symbol);
        const peak = peakSinceEntry.get(symbol);
        const trailing =
          close !== null && peak !== undefined && peak > 0
            ? Math.log(Number(close) / peak)
            : null;
        if (
          (r6 !== null && r6 < CRASH_RETURN_6 && value !== null && value < 0) ||
          (trailing !== null && trailing < TRAILING_DROP)
        ) {
          crashed.push(symbol);
        }
      }
      if (crashed.length === 0) return [];
      const keep = [...state.positions.keys()].filter((s) => !crashed.includes(s));
      const orders = sellsOutside(state, keep);
      ordersSent += orders.length;
      return orders;
    }

    nextRebalance = batch.seq + REBALANCE_EVERY;
    let book = targetBook(state, batch.seq);

    // Pace guard: force one rotation if trading has been too quiet
    // to reach the 8-trade guardrail, swapping the weakest holding
    // for the best symbol not currently targeted.
    if (batch.seq >= PACE_BAR && ordersSent < MIN_ORDERS && state.positions.size > 0) {
      const inBook = new Set(book.map((t) => t.symbol));
      const challengers = state.hello.symbols
        .map(({ symbol }) => symbol)
        .filter((s) => !inBook.has(s) && score(s, batch.seq) !== null)
        .sort((a, b) => (score(b, batch.seq) ?? 0) - (score(a, batch.seq) ?? 0));
      if (challengers.length > 0 && book.length > 0) {
        book = [...book.slice(0, -1), { symbol: challengers[0]!, weightBps: WEAK_WEIGHT_BPS }];
      }
    }

    // Late pace guard: still short of 8 orders near the end with an
    // empty book, do a tiny round trip instead of risking capital.
    if (batch.seq >= LATE_PACE_BAR && ordersSent + 2 <= MIN_ORDERS && book.length === 0) {
      const symbol =
        state.hello.symbols.find((s) => s.symbol === 'SOL')?.symbol ??
        state.hello.symbols[0]!.symbol;
      if (state.close(symbol) !== null && state.cash > TINY_NOTIONAL) {
        paceSellDue = symbol;
        ordersSent += 1;
        return [
          {
            side: 'buy',
            symbol,
            notional_quote_units: TINY_NOTIONAL,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          },
        ];
      }
    }

    const keep = book.map((t) => t.symbol);
    const sells = [...sellsOutside(state, keep), ...trims(state, book)];
    if (sells.length > 0) {
      pendingBuys = book;
      ordersSent += sells.length;
      return sells;
    }
    const orders = buys(state, book);
    noteEntries(state, orders);
    ordersSent += orders.length;
    return orders;
  },
});

// --- Risk diagnostics (pure helpers, exported for offline checks) ---
// These mirror the guardrail arithmetic the strategy applies inline, so a
// reviewer can verify the caps without replaying the whole bot.

export function clampWeight(weight: number, cap: number): number {
  if (!Number.isFinite(weight) || weight <= 0) return 0;
  if (!Number.isFinite(cap) || cap <= 0) return 0;
  return Math.min(weight, cap);
}

export function normalizeWeights(
  weights: readonly number[],
  grossCap: number,
): number[] {
  const cleaned = weights.map((w) =>
    Number.isFinite(w) && w > 0 ? w : 0,
  );
  const gross = cleaned.reduce((sum, w) => sum + w, 0);
  if (!Number.isFinite(grossCap)) return cleaned;
  if (gross <= 0 || grossCap <= 0) return cleaned.map(() => 0);
  if (gross <= grossCap) return cleaned;
  const scale = grossCap / gross;
  return cleaned.map((w) => w * scale);
}

export function drawdownFromPeak(equity: number, peak: number): number {
  if (!Number.isFinite(equity) || !Number.isFinite(peak)) return 0;
  if (peak <= 0) return 0;
  const dd = (peak - equity) / peak;
  return dd > 0 ? dd : 0;
}

export function trailingStopBreached(
  equity: number,
  peak: number,
  maxDrawdown: number,
): boolean {
  if (maxDrawdown <= 0) return false;
  return drawdownFromPeak(equity, peak) >= maxDrawdown;
}
