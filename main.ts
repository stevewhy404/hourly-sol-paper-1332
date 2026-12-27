// Hourly SOL/USDC paper-trading bot for make.fun entry #1332
// (u-luna-dev-hourly-sol-usdc-paper-99f57764).
//
// Strategy, in one paragraph: open with a 35% equal-weight stake across the
// priced universe so the bot participates from the first bar without
// committing to an unproven regime, then every 12 hourly bars rotate into
// the four symbols with the best risk-adjusted momentum (a blend of
// 6h/12h/24h returns minus a volatility penalty), sized at 24% of equity
// each. Symbols whose blended score does not clear a 1% hurdle are not
// held at all, so a broad sell-off parks the bot in cash
// instead of riding the universe down. Between rotations an 8% per-position
// stop-loss cuts a collapsing name, and a 15% equity drawdown halt sells
// everything and stays out, keeping the run well inside the 25% maximum
// drawdown guardrail. Incumbents get a small score bonus so the bot does
// not churn positions (and pay fees) for a marginal ranking change.
//
// Deterministic: no clock, no environment, no randomness. Long only, no
// leverage, every order respects the caps and minimum notional in hello.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 12; // hourly bars between rotations
const HOLD_AT_MOST = 4; // 4 x 24% ~= fully invested under the 25% weight cap
const TARGET_WEIGHT_BPS = 2400n; // per-name target, just under the cap
const INCUMBENT_BONUS = 0.004; // score bonus for a name already held
const STOP_LOSS_PCT = 92n; // sell a position worth < 92% of its cost
const HALT_PCT = 85n; // sell everything if equity falls below 85% of capital
const OPENING_FRACTION_BPS = 3500n; // opening stake: 35% of cash, equal-weight
const SCORE_HURDLE = 0.01; // minimum blended momentum to hold a name
const BUY_SLIPPAGE_BPS = 600;
const SELL_SLIPPAGE_BPS = 1000;
const ENTRY_SLIPPAGE_BPS = 10_000; // opening buys must land, like buy-and-hold

/** Latest close of every symbol at every batch so far (null before its first bar). */
const closes = new Map<string, (number | null)[]>();
let started = false;
let halted = false;
let redeploy = false;
/** Target chosen on a bar whose sells must fill before its buys can be funded. */
let pendingTarget: string[] | null = null;

function recordCloses(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    const series = closes.get(symbol) ?? [];
    const close = state.close(symbol);
    series.push(close === null ? null : Number(close));
    closes.set(symbol, series);
  }
}

/** Return over the last `hours` bars, or null without both endpoints. */
function trailingReturn(symbol: string, hours: number): number | null {
  const series = closes.get(symbol) ?? [];
  const now = series[series.length - 1];
  const then = series[series.length - 1 - hours];
  if (now === null || now === undefined || then === null || then === undefined || then === 0) return null;
  return now / then - 1;
}

/** Standard deviation of hourly returns over the last `hours` bars. */
function hourlyVolatility(symbol: string, hours: number): number {
  const series = closes.get(symbol) ?? [];
  const returns: number[] = [];
  for (let i = Math.max(1, series.length - hours); i < series.length; i++) {
    const prev = series[i - 1];
    const cur = series[i];
    if (prev !== null && prev !== undefined && cur !== null && cur !== undefined && prev !== 0) {
      returns.push(cur / prev - 1);
    }
  }
  if (returns.length < 2) return 0;
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((a, b) => a + (b - mean) ** 2, 0) / returns.length;
  return Math.sqrt(variance);
}

/**
 * Risk-adjusted momentum score, or null when there is not enough history.
 * Short horizons dominate because the final window is only 72 bars: a 24h
 * lookback would spend a third of it waiting.
 */
function score(state: BarsState, symbol: string): number | null {
  const r6 = trailingReturn(symbol, 6);
  const r12 = trailingReturn(symbol, 12);
  if (r6 === null || r12 === null) return null;
  const r24 = trailingReturn(symbol, 24) ?? r12;
  const volPenalty = 0.5 * hourlyVolatility(symbol, 16) * Math.sqrt(8);
  const bonus = state.positions.has(symbol) ? INCUMBENT_BONUS : 0;
  return 0.2 * r6 + 0.4 * r12 + 0.4 * r24 - volPenalty + bonus;
}

/** The symbols to hold after a rotation: best positive scores, at most four. */
function chooseTarget(state: BarsState): string[] {
  const ranked: { symbol: string; value: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    if (state.close(symbol) === null) continue;
    const value = score(state, symbol);
    const r12 = trailingReturn(symbol, 12);
    // Momentum clearing the hurdle and not already falling hard over 12h.
    if (value !== null && value > SCORE_HURDLE && r12 !== null && r12 > -0.02) ranked.push({ symbol, value });
  }
  ranked.sort((a, b) => b.value - a.value || (a.symbol < b.symbol ? -1 : 1));
  const slots = Math.min(HOLD_AT_MOST, state.hello.caps.max_open_positions, state.hello.caps.max_orders_per_bar);
  return ranked.slice(0, slots).map((x) => x.symbol);
}

function sellAll(state: BarsState, symbols: Iterable<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const symbol of symbols) {
    const position = state.positions.get(symbol);
    if (position !== undefined && position.qty > 0n) {
      orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
    }
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

/** Buy each target name up to 24% of equity, scaling down to the cash on hand. */
function buysTowardTarget(state: BarsState, target: readonly string[]): OrderInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const dustFloor = state.equity / 200n; // skip top-ups under 0.5% of equity
  const perName = (state.equity * TARGET_WEIGHT_BPS) / 10_000n;
  const wanted: { symbol: string; amount: bigint }[] = [];
  for (const symbol of target) {
    if (state.close(symbol) === null) continue;
    const held = state.positions.get(symbol);
    const heldValue = held === undefined ? 0n : state.value(symbol, held.qty);
    let amount = perName > heldValue ? perName - heldValue : 0n;
    const room = state.weightRoom(symbol);
    if (amount > room) amount = room;
    if (amount >= minNotional && amount >= dustFloor) wanted.push({ symbol, amount });
  }
  const total = wanted.reduce((a, b) => a + b.amount, 0n);
  if (total === 0n || state.cash === 0n) return [];
  const orders: OrderInput[] = [];
  for (const { symbol, amount } of wanted) {
    const scaled = total > state.cash ? (amount * state.cash) / total : amount;
    if (scaled >= minNotional) {
      orders.push({ side: 'buy', symbol, notional_quote_units: scaled, max_slippage_bps: BUY_SLIPPAGE_BPS });
    }
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

/** Opening position: equal slices of every priced symbol, 35% of cash in total. */
function openingBuys(state: BarsState): OrderInput[] {
  const { caps, fees } = state.hello;
  const priced = state.hello.symbols.map((s) => s.symbol).filter((symbol) => state.close(symbol) !== null);
  const n = Math.min(priced.length, caps.max_open_positions, caps.max_orders_per_bar);
  if (n === 0) return [];
  const even = (state.cash * OPENING_FRACTION_BPS) / (10_000n * BigInt(n));
  const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / 10_000n;
  const slice = even < byWeight ? even : byWeight;
  if (slice < BigInt(fees.min_notional_quote_units)) return [];
  return priced.slice(0, n).map((symbol) => ({
    side: 'buy' as const,
    symbol,
    notional_quote_units: slice,
    max_slippage_bps: ENTRY_SLIPPAGE_BPS,
  }));
}

await runBars({
  onBatch(state, batch) {
    recordCloses(state);
    if (state.warmingUp || halted) return [];
    const tradableSeq = batch.seq - state.warmupBars;

    // Equity halt: protect the drawdown guardrail, then stay in cash.
    const capital = BigInt(state.hello.capital.quote_units);
    if (started && state.equity * 100n < capital * HALT_PCT && state.positions.size > 0) {
      halted = true;
      return sellAll(state, state.positions.keys());
    }

    // Buys funded by the previous bar's sells.
    if (pendingTarget !== null) {
      const target = pendingTarget;
      pendingTarget = null;
      return buysTowardTarget(state, target);
    }

    if (!started) {
      const orders = openingBuys(state);
      if (orders.length > 0) started = true;
      return orders;
    }

    const rotationBar = tradableSeq > 0 && tradableSeq % REBALANCE_EVERY === 0;
    if (!rotationBar && !redeploy) {
      // Between rotations, only the per-position stop-loss acts.
      const stopped: string[] = [];
      for (const [symbol, position] of state.positions) {
        const value = state.value(symbol, position.qty);
        if (position.cost > 0n && value * 100n < position.cost * STOP_LOSS_PCT) stopped.push(symbol);
      }
      if (stopped.length > 0) {
        redeploy = true; // re-choose the target next bar, with proceeds in cash
        return sellAll(state, stopped);
      }
      return [];
    }

    redeploy = false;
    const target = chooseTarget(state);
    const exits = [...state.positions.keys()].filter((symbol) => !target.includes(symbol));
    if (exits.length > 0) {
      pendingTarget = target;
      return sellAll(state, exits);
    }
    return buysTowardTarget(state, target);
  },
});
