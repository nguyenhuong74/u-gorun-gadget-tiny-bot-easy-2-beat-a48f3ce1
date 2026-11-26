// Tiny trend bot: long-only, hourly bars, one universe of Solana assets.
//
// Idea (written from scratch for this competition): ride short uptrends and
// get out fast. A symbol is bought only when its fast EMA sits above its
// slow EMA and the slow EMA is rising, the close sits above the fast EMA,
// the last 6 hours rose at least 1.5%, and RSI(14) is strong but not
// overbought (60-78). Every position carries a 0.75% trailing stop from its
// peak value, a 3% hard stop under cost, and a 0.75% take-profit, so trades
// that go nowhere are closed quickly instead of being held through a
// downtrend, and a stale trade is closed after 12 bars. After a sell the
// symbol rests 6 bars before it may be bought again, which keeps whipsaw
// churn (and fees) down. At most 5 positions at once, each sized at one
// fifth of equity, so no single symbol can dominate and the 25% per-symbol
// weight cap is respected. Fully deterministic: no clock, no environment, no
// randomness, no network.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// --- Tunable parameters (single place, tuned only against the dev window) ---
const FAST_EMA = 12; // fast trend length, bars
const SLOW_EMA = 26; // slow trend length, bars
const MOM_BARS = 6; // momentum lookback, bars
const MOM_MIN_PCT = 1.5; // min 6-bar rise to enter, percent
const RSI_BARS = 14; // RSI lookback, bars
const RSI_ENTER_LOW = 60; // RSI must be above this to enter
const RSI_ENTER_HIGH = 78; // ...and below this (not overbought)
const TRAIL_PCT = 0.75; // trailing stop: sell when value falls this % under its peak
const HARD_STOP_PCT = 3; // hard stop: sell when value falls this % under cost
const TAKE_PROFIT_PCT = 0.75; // take profit: bank small, fast gains
const MAX_HOLD_BARS = 12; // stale trade: sell when held this many bars without a take-profit
const COOLDOWN_BARS = 6; // bars to wait after a sell before re-entering a symbol
const MAX_POSITIONS = 5; // concurrent positions at most
const MAX_SLIPPAGE_BPS = 100; // 1% past the close the order was decided on

// --- Per-symbol indicator state, updated once per bar ---
interface Series {
  closes: number[]; // last SLOW_EMA + 2 closes, oldest first
  fastEma: number | null; // EMA(FAST_EMA) of closes
  slowEma: number | null; // EMA(SLOW_EMA) of closes
  gain: number; // Wilder-smoothed average gain for RSI
  loss: number; // Wilder-smoothed average loss for RSI
  rsiBars: number; // closes folded into the RSI so far
  rsi: number | null; // RSI(14), null until seeded
  peakValue: bigint; // highest value (quote units) of the held position since entry
  peakBar: number; // bar index of that peak
  lastSellBar: number; // bar index of the last sell, for the cooldown
  prevClose: number | null; // previous close, for RSI deltas
  slowHistory: number[]; // last 7 slow-EMA values, oldest first (regime filter)
  fastHistory: number[]; // last 4 fast-EMA values, oldest first (turn detection)
  entryBar: number; // bar index the current position was bought on (-1 if flat)
}

const series = new Map<string, Series>();

function newSeries(): Series {
  return {
    closes: [],
    fastEma: null,
    slowEma: null,
    gain: 0,
    loss: 0,
    rsiBars: 0,
    rsi: null,
    peakValue: 0n,
    peakBar: -1,
    lastSellBar: -1000,
    prevClose: null,
    slowHistory: [],
    fastHistory: [],
    entryBar: -1,
  };
}

// Wilder-style EMA update: seed with the first close, then smooth.
function emaUpdate(prev: number | null, price: number, span: number): number {
  if (prev === null) return price;
  const k = 2 / (span + 1);
  return price * k + prev * (1 - k);
}

// Fold one bar into its symbol's indicators. Pure float64 arithmetic on
// + - * / only, so the same bars always give the same numbers.
function push(bar: Bar): void {
  let s = series.get(bar.symbol);
  if (s === undefined) series.set(bar.symbol, (s = newSeries()));
  const c = Number(bar.c);

  // RSI(14): Wilder smoothing of up/down closes, seeded over the first 14 moves.
  if (s.prevClose !== null) {
    const delta = c - s.prevClose;
    const up = delta > 0 ? delta : 0;
    const down = delta < 0 ? -delta : 0;
    if (s.rsiBars < RSI_BARS) {
      s.gain += up;
      s.loss += down;
      s.rsiBars++;
      if (s.rsiBars === RSI_BARS) {
        s.gain /= RSI_BARS;
        s.loss /= RSI_BARS;
        s.rsi = s.loss === 0 ? 100 : 100 - 100 / (1 + s.gain / s.loss);
      }
    } else {
      s.gain = (s.gain * (RSI_BARS - 1) + up) / RSI_BARS;
      s.loss = (s.loss * (RSI_BARS - 1) + down) / RSI_BARS;
      s.rsi = s.loss === 0 ? 100 : 100 - 100 / (1 + s.gain / s.loss);
    }
  }
  s.prevClose = c;

  s.fastEma = emaUpdate(s.fastEma, c, FAST_EMA);
  s.slowEma = emaUpdate(s.slowEma, c, SLOW_EMA);
  s.fastHistory.push(s.fastEma);
  if (s.fastHistory.length > 4) s.fastHistory.shift();
  s.slowHistory.push(s.slowEma);
  if (s.slowHistory.length > MOM_BARS + 1) s.slowHistory.shift();
  s.closes.push(c);
  if (s.closes.length > SLOW_EMA + 2) s.closes.shift();
}

// Entry signal on this bar's close: uptrend, momentum, RSI in range, cooled down.
// The slow EMA must also be rising over the last 6 bars: in a broad
// downtrend the fast EMA can flicker above the slow one on a dead-cat bounce,
// and buying those is what bleeds the account.
function entrySignal(s: Series, barIndex: number): boolean {
  if (s.fastEma === null || s.slowEma === null || s.rsi === null) return false;
  if (s.closes.length <= MOM_BARS || s.slowHistory.length <= MOM_BARS) return false;
  if (barIndex - s.lastSellBar < COOLDOWN_BARS) return false;
  if (s.slowEma <= s.slowHistory[0]!) return false;
  const c = s.closes[s.closes.length - 1]!;
  const momBase = s.closes[s.closes.length - 1 - MOM_BARS]!;
  const momPct = ((c - momBase) / momBase) * 100;
  return (
    s.fastEma > s.slowEma &&
    c > s.fastEma &&
    momPct > MOM_MIN_PCT &&
    s.rsi > RSI_ENTER_LOW &&
    s.rsi < RSI_ENTER_HIGH
  );
}

// Exit signal for a held position: trend lost, or a risk control tripped.
// All comparisons are exact bigint ratios, so no float drift in decisions.
function exitSignal(state: BarsState, symbol: string, held: { qty: bigint; cost: bigint }, s: Series): boolean {
  const value = state.value(symbol, held.qty);
  if (value <= 0n) return true;
  // Track the peak value of this position for the trailing stop.
  if (value > s.peakValue) {
    s.peakValue = value;
    s.peakBar = state.seq;
  }
  // Trend lost: fast EMA crossed under the slow EMA.
  if (s.fastEma !== null && s.slowEma !== null && s.fastEma < s.slowEma) return true;
  // Stale trade: held too long without a take-profit, exit before it bleeds.
  if (s.entryBar >= 0 && state.seq - s.entryBar >= MAX_HOLD_BARS) return true;
  // Trailing stop: value TRAIL_PCT% under its peak since entry.
  if (s.peakValue > 0n && value * 10000n < s.peakValue * BigInt(10000 - TRAIL_PCT * 100)) return true;
  // Hard stop: value HARD_STOP_PCT% under cost.
  if (value * 10000n < held.cost * BigInt(10000 - HARD_STOP_PCT * 100)) return true;
  // Take profit: value TAKE_PROFIT_PCT% over cost.
  if (value * 10000n > held.cost * BigInt(10000 + TAKE_PROFIT_PCT * 100)) return true;
  return false;
}

await runBars({
  onBatch(state, batch) {
    // Build indicators from this batch's bars first, warm-up included.
    for (const bar of batch.bars) push(bar);
    // Orders decided on a warm-up bar are rejected: build history, trade nothing.
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    const entries: string[] = [];

    // One decision per symbol, in universe order (deterministic).
    for (const { symbol } of state.hello.symbols) {
      const s = series.get(symbol);
      if (s === undefined) continue;
      const held = state.positions.get(symbol);
      if (held !== undefined) {
        if (exitSignal(state, symbol, held, s)) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          s.lastSellBar = state.seq;
          s.peakValue = 0n;
          s.entryBar = -1;
        }
      } else if (entrySignal(s, state.seq)) {
        entries.push(symbol);
      }
    }

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    // Sells free no cash this reply (proceeds land at the next open), so
    // entries are sized from the cash on hand, one slot each.
    const openSlots = Math.max(0, MAX_POSITIONS - state.positions.size + sells.length);
    const stake = state.equity / BigInt(MAX_POSITIONS);
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    let cash = state.cash;
    let room = Math.min(openSlots, entries.length);
    for (const symbol of entries) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      let slice = stake < byWeight ? stake : byWeight;
      if (cash < slice) slice = cash;
      if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) break;
      orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      const s = series.get(symbol)!;
      s.peakValue = 0n;
      s.entryBar = state.seq;
      cash -= slice;
      room--;
    }
    return orders;
  },
});
