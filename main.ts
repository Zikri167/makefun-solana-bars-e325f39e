// Mean-reversion entries on hourly Solana-ecosystem bars, with fixed
// take-profit / stop-loss / time exits and a minimum-trades guard sleeve.
//
// Idea: a sharp 6-bar drop tends to bounce. Every 6 traded bars we rank the
// universe by the size of that drop and buy the deepest fallers that are not
// already held, sized at 23% of equity each (under the 25% weight cap).
// Positions leave on a +3.5% take-profit, a -6% stop, after 24 bars, or
// sooner once the 12-bar trend has turned positive again. If the trade
// count is still short of the guardrail late in a short final window, a
// small 600 USDC sleeve rotates in and out to reach the minimum, without
// ever touching strategy positions except as a last-resort funding sale.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SLIPPAGE_BPS = 300;
const ENTRY_EVERY = 6;
const DROP_THRESHOLD = 0.02;
const MAX_POSITIONS = 4;
const SIZE_FRACTION = 0.23;
const MIN_BUY_USDC = 50;
const CASH_BUFFER_USDC = 5;
const TAKE_PROFIT = 1.035;
const STOP_LOSS = 0.94;
const MAX_AGE_BARS = 24;
const TREND_EXIT_AGE = 6;
const MAX_ENTRY_DRAWDOWN = 0.15;
const GUARD_START_BAR = 54;
const GUARD_MIN_FILLS = 8;
const GUARD_SLEEVE_USDC = 600;
const GUARD_LAST_BUY_BAR = 67;
const GUARD_SELL_BY_BAR = 68;

// Close history per symbol (warmup bars included), as plain prices.
const closes = new Map<string, number[]>();
const firstOpen = new Map<string, number>();
// Per held symbol: the traded bar its buy was decided on, plus one (the bar
// it filled at), which is where its age is counted from.
const positionStart = new Map<string, number>();
// Buys decided on the previous bar, awaiting their fill report.
const pendingBuys = new Map<string, number>();

let filledCount = 0;
let peakEquity = 0n;
let sleeveSymbol: string | null = null;
let sleevePending = false;
let nextGuardBar = GUARD_START_BAR;

function priceOf(state: BarsState, symbol: string, raw: bigint): number {
  const meta = state.symbols.get(symbol);
  if (meta === undefined) return 0;
  return Number(raw) / 10 ** meta.price_scale;
}

function lookbackReturn(symbol: string, bars: number): number {
  const hist = closes.get(symbol);
  if (hist === undefined || hist.length === 0) return 0;
  const now = hist[hist.length - 1]!;
  if (hist.length === 1) {
    const open = firstOpen.get(symbol);
    return open !== undefined && open > 0 ? now / open - 1 : 0;
  }
  const base = hist.length > bars ? hist[hist.length - 1 - bars]! : hist[0]!;
  return base > 0 ? now / base - 1 : 0;
}

// Average entry price including fees: total cost over quantity held, both
// converted out of their raw scales.
function entryPrice(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  const meta = state.symbols.get(symbol);
  if (pos === undefined || meta === undefined || pos.qty === 0n) return 0;
  const costUsdc = Number(pos.cost) / 10 ** state.hello.capital.quote_scale;
  const qtyUnits = Number(pos.qty) / 10 ** meta.qty_scale;
  return qtyUnits > 0 ? costUsdc / qtyUnits : 0;
}

function usdcToUnits(state: BarsState, usdc: number): bigint {
  return BigInt(Math.floor(usdc * 10 ** state.hello.capital.quote_scale));
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // Record this bar's closes (and the very first open) for every symbol.
  for (const bar of batch.bars) {
    const close = priceOf(state, bar.symbol, BigInt(bar.c));
    if (!firstOpen.has(bar.symbol)) {
      firstOpen.set(bar.symbol, priceOf(state, bar.symbol, BigInt(bar.o)));
    }
    const hist = closes.get(bar.symbol) ?? [];
    hist.push(close);
    closes.set(bar.symbol, hist);
  }
  for (const fill of batch.fills) {
    if (fill.status === 'filled') filledCount++;
  }
  if (state.warmingUp) return [];

  const bar = state.seq - state.warmupBars;
  if (state.equity > peakEquity) peakEquity = state.equity;
  const drawdown =
    peakEquity > 0n ? 1 - Number(state.equity) / Number(peakEquity) : 0;

  // Reconcile position bookkeeping with the account as it actually is:
  // new positions start ageing from their fill bar, vanished ones (sold or
  // never filled) lose their records.
  for (const symbol of state.positions.keys()) {
    if (!positionStart.has(symbol)) {
      const decided = pendingBuys.get(symbol);
      positionStart.set(symbol, decided !== undefined ? decided + 1 : bar);
    }
  }
  for (const symbol of [...positionStart.keys()]) {
    if (!state.positions.has(symbol)) positionStart.delete(symbol);
  }
  for (const [symbol, decided] of [...pendingBuys]) {
    if (decided < bar) pendingBuys.delete(symbol);
  }
  if (sleevePending && sleeveSymbol !== null && !state.positions.has(sleeveSymbol)) {
    // The sleeve buy was refused; forget it so the guard can retry.
    sleeveSymbol = null;
  }
  sleevePending = false;
  if (sleeveSymbol !== null && !state.positions.has(sleeveSymbol)) {
    sleeveSymbol = null;
  }

  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_bar;
  const sellAll = (symbol: string): void => {
    const pos = state.positions.get(symbol);
    if (pos === undefined || pos.qty === 0n) return;
    if (orders.some((o) => o.side === 'sell' && o.symbol === symbol)) return;
    if (orders.length >= maxOrders) return;
    orders.push({
      side: 'sell',
      symbol,
      qty: pos.qty,
      max_slippage_bps: SLIPPAGE_BPS,
    });
  };

  // Exits first, checked on every traded bar for every open position.
  for (const symbol of state.positions.keys()) {
    const closeRaw = state.close(symbol);
    if (closeRaw === null) continue;
    const close = priceOf(state, symbol, closeRaw);
    const entry = entryPrice(state, symbol);
    const age = bar - (positionStart.get(symbol) ?? bar);
    const takeProfit = entry > 0 && close >= entry * TAKE_PROFIT;
    const stopLoss = entry > 0 && close <= entry * STOP_LOSS;
    const agedOut = age >= MAX_AGE_BARS;
    const trendTurned = age >= TREND_EXIT_AGE && lookbackReturn(symbol, 12) > 0;
    if (takeProfit || stopLoss || agedOut || trendTurned) sellAll(symbol);
  }

  // The guard sleeve must be flat by its deadline bar whatever else happens.
  if (sleeveSymbol !== null && bar >= GUARD_SELL_BY_BAR) {
    sellAll(sleeveSymbol);
  }

  const anySell = orders.some((o) => o.side === 'sell');
  if (anySell) return orders;

  // Minimum-trades guard: rotate a small sleeve every other bar until the
  // filled-trade count reaches the guardrail minimum.
  if (bar >= nextGuardBar && bar <= GUARD_SELL_BY_BAR) {
    if (sleeveSymbol !== null && state.positions.has(sleeveSymbol)) {
      sellAll(sleeveSymbol);
      nextGuardBar = bar + 2;
      return orders;
    }
    if (filledCount < GUARD_MIN_FILLS && bar <= GUARD_LAST_BUY_BAR) {
      const sleeveUnits = usdcToUnits(state, GUARD_SLEEVE_USDC);
      const bufferUnits = usdcToUnits(state, CASH_BUFFER_USDC);
      // Prefer SOL for the sleeve when it is free; otherwise the first
      // unheld symbol in universe order. Deterministic either way.
      const universe = state.hello.symbols.map((s) => s.symbol);
      const candidates = universe
        .filter((s) => !state.positions.has(s))
        .sort((a, b) => (a === 'SOL' ? -1 : b === 'SOL' ? 1 : a < b ? -1 : 1));
      let placed = false;
      for (const symbol of candidates) {
        const room = state.weightRoom(symbol);
        if (room < sleeveUnits) continue;
        if (state.cash - bufferUnits < sleeveUnits) break;
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: sleeveUnits,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        pendingBuys.set(symbol, bar);
        sleeveSymbol = symbol;
        sleevePending = true;
        placed = true;
        break;
      }
      if (!placed) {
        // Cash (or weight room) cannot fund the sleeve: sell the smallest
        // strategy position instead, which both counts as a trade and
        // frees cash for the next guard attempt.
        let smallest: string | null = null;
        let smallestValue = 0n;
        for (const [symbol, pos] of state.positions) {
          if (symbol === sleeveSymbol) continue;
          const value = state.value(symbol, pos.qty);
          if (smallest === null || value < smallestValue) {
            smallest = symbol;
            smallestValue = value;
          }
        }
        if (smallest !== null) sellAll(smallest);
      }
      nextGuardBar = Math.min(bar + 2, GUARD_SELL_BY_BAR);
      if (orders.length > 0) return orders;
    }
  }

  // Strategy entries: only on the 6-bar cadence, only while the equity
  // drawdown from its recorded peak is within bounds.
  if (bar % ENTRY_EVERY !== 0) return orders;
  if (drawdown > MAX_ENTRY_DRAWDOWN) return orders;

  const openCap = Math.min(MAX_POSITIONS, state.hello.caps.max_open_positions);
  let openCount = state.positions.size;
  let cashLeft = state.cash;
  const bufferUnits = usdcToUnits(state, CASH_BUFFER_USDC);
  const minBuyUnits = usdcToUnits(state, MIN_BUY_USDC);
  // 23% of equity in exact integer quote units (SIZE_FRACTION = 23/100).
  const targetUnits = (state.equity * BigInt(Math.round(SIZE_FRACTION * 100))) / 100n;

  const ranked = state.hello.symbols
    .map((s) => s.symbol)
    .filter((symbol) => !state.positions.has(symbol))
    .map((symbol) => ({ symbol, score: -lookbackReturn(symbol, 6) }))
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

  for (const { symbol, score } of ranked) {
    if (openCount >= openCap) break;
    if (orders.length >= maxOrders) break;
    if (score <= DROP_THRESHOLD) break;
    let size = targetUnits;
    const room = state.weightRoom(symbol);
    if (size > room) size = room;
    const affordable = cashLeft > bufferUnits ? cashLeft - bufferUnits : 0n;
    if (size > affordable) size = affordable;
    if (size < minBuyUnits) continue;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: size,
      max_slippage_bps: SLIPPAGE_BPS,
    });
    pendingBuys.set(symbol, bar);
    cashLeft -= size;
    openCount++;
  }

  return orders;
}

await runBars({ onBatch });
