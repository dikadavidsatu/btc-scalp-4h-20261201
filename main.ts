// SPDX-License-Identifier: MIT
//
// TideLine — a two-layer cbBTC scalper for the bars-replay/v1 harness.
//
// Layer one is a trend core: while the close sits above its 240-bar mean and
// that mean is still rising, a confirmed 30-bar momentum push puts 92% of the
// cash to work and simply rides. The core leaves only on real damage — a
// 130 bps slide from its peak close, a 120 bps loss against its fill price,
// or three straight closes more than 25 bps under the slow mean — so one
// twitchy bar never shakes it out of a trend it should be riding.
//
// Layer two is a satellite: whenever the book is flat, an 8-bar momentum
// burst of more than 10 bps buys a small fixed $110 slice, which is sold
// again when the burst fades (8-bar momentum under -4 bps), after 35 bars,
// at +30 bps, or at -25 bps. The satellite keeps the bot trading through
// choppy hours when no trend is worth riding, at a size whose round-trip
// cost is a few cents.
//
// Everything is decided from closed bars only, in arrival order: no clock,
// no randomness, no state outside this file, so two runs over the same
// window send the same orders byte for byte.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MIN_BUY = 100_000_000n; // $100 in USDC raw units: the smallest buy the replay counts
const SLIPPAGE_BPS = 200; // generous against 1-minute gaps; fills normally land within ~20 bps of the close

// Trend core knobs.
const TREND_N = 240; // slow mean, in bars
const SLOPE_LB = 60; // the slow mean must beat its own value this many bars back
const CORE_FRAC_NUM = 92n; // share of cash the core deploys
const CORE_FRAC_DEN = 100n;
const CORE_MOM_LB = 30; // entry confirmation lookback
const CORE_MOM_IN_BPS = 8; // entry needs at least this much 30-bar momentum
const CORE_TRAIL_BPS = 130; // exit: slide from the peak close
const CORE_STOP_BPS = 120; // exit: loss against the fill price
const OFF_BAND_BPS = 25; // exit: closes this far under the slow mean...
const OFF_BARS = 3; // ...for this many bars in a row

// Satellite knobs.
const SAT_NOTIONAL = 110_000_000n; // $110 fixed slice
const SAT_LB = 8; // momentum lookback
const SAT_IN_BPS = 10; // entry burst
const SAT_OUT_BPS = -4; // exit when momentum fades under this
const SAT_HOLD = 35; // exit: age in bars
const SAT_TP_BPS = 30; // exit: profit against the fill price
const SAT_STOP_BPS = 25; // exit: loss against the fill price

// Trim overlay knobs: while the core rides, a short spike trims one
// satellite-sized slice off it and a calm tape buys the slice back, so a
// trending window still produces fills instead of one long silent hold.
const TRIM_IN_BPS = 22; // trim when 8-bar momentum runs this hot
const READD_MOM_BPS = 6; // buy the slice back once momentum cools to this
const READD_BARS = 8; // ...or after this many bars, whichever comes first

// What one of my orders was for, remembered by its client id so the fills in
// the next batch can be booked against the right virtual slice.
type Intent = 'core-buy' | 'sat-buy' | 'exit-all' | 'sat-sell' | 'trim-sell' | 'readd-buy';

const closes: number[] = []; // every CBBTC close so far, raw price units as numbers
const journal = new Map<string, Intent>();
let orderSeq = 0;

// Virtual slices of the one real position. Quantities are raw base units.
let coreQty = 0n;
let coreEntry = 0; // fill price of the core, raw units
let corePeak = 0; // highest close since the core filled
let satQty = 0n;
let satEntry = 0; // fill price of the satellite slice
let satAge = 0; // bars since the satellite filled
let trimQty = 0n; // slice trimmed off the core, waiting to be bought back
let trimAge = 0; // bars since the trim filled
let belowBand = 0; // consecutive closes under the slow mean minus the band
let lastExitSeq = -1_000_000; // seq of the batch whose fills closed a slice

function nextId(): string {
  orderSeq += 1;
  return `s${orderSeq}`;
}

function smaAt(n: number, back: number): number | null {
  const end = closes.length - back;
  if (end < n) return null;
  let sum = 0;
  for (let k = end - n; k < end; k++) sum += closes[k]!;
  return sum / n;
}

function momBps(lb: number): number | null {
  if (closes.length <= lb) return null;
  const now = closes[closes.length - 1]!;
  const then = closes[closes.length - 1 - lb]!;
  return (now / then - 1) * 10_000;
}

/** Book the fills the harness just reported against the virtual slices. */
function bookFills(state: BarsState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
    const intent = journal.get(fill.client_id);
    if (intent === undefined) continue;
    const qty = BigInt(fill.qty);
    const price = Number(fill.price);
    if (intent === 'core-buy') {
      coreQty += qty;
      coreEntry = price;
      corePeak = closes.length > 0 ? closes[closes.length - 1]! : price;
    } else if (intent === 'sat-buy') {
      satQty += qty;
      satEntry = price;
      satAge = 0;
    } else if (intent === 'exit-all') {
      coreQty = 0n;
      satQty = 0n;
      trimQty = 0n;
      belowBand = 0;
      lastExitSeq = batch.seq;
    } else if (intent === 'sat-sell') {
      satQty -= qty;
      if (satQty < 0n) satQty = 0n;
      lastExitSeq = batch.seq;
    } else if (intent === 'trim-sell') {
      coreQty -= qty;
      if (coreQty < 0n) coreQty = 0n;
      trimQty = qty;
      trimAge = 0;
    } else if (intent === 'readd-buy') {
      coreQty += qty;
      trimQty = 0n;
    }
  }
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return [];
  closes.push(Number(bar.c));
  bookFills(state, batch);
  if (state.warmingUp) return [];

  const close = closes[closes.length - 1]!;
  if (coreQty > 0n && close > corePeak) corePeak = close;
  if (satQty > 0n) satAge += 1;

  const orders: OrderInput[] = [];
  const held = state.positions.get(SYMBOL);
  const heldQty = held?.qty ?? 0n;

  // --- core exit: damage-based, never one twitchy bar
  let coreExit = false;
  if (coreQty > 0n) {
    const slow = smaAt(TREND_N, 0);
    const retBps = (close / coreEntry - 1) * 10_000;
    const ddBps = (close / corePeak - 1) * 10_000;
    if (slow !== null && close < slow * (1 - OFF_BAND_BPS / 10_000)) belowBand += 1;
    else belowBand = 0;
    if (ddBps <= -CORE_TRAIL_BPS || retBps <= -CORE_STOP_BPS || belowBand >= OFF_BARS) coreExit = true;
  }
  if (coreExit && heldQty > 0n) {
    const id = nextId();
    journal.set(id, 'exit-all');
    orders.push({ side: 'sell', client_id: id, symbol: SYMBOL, qty: heldQty, max_slippage_bps: SLIPPAGE_BPS });
    return orders;
  }

  // --- satellite exit
  if (satQty > 0n) {
    const mom = momBps(SAT_LB);
    const retBps = (close / satEntry - 1) * 10_000;
    if ((mom !== null && mom < SAT_OUT_BPS) || satAge >= SAT_HOLD || retBps >= SAT_TP_BPS || retBps <= -SAT_STOP_BPS) {
      const id = nextId();
      journal.set(id, 'sat-sell');
      orders.push({ side: 'sell', client_id: id, symbol: SYMBOL, qty: satQty, max_slippage_bps: SLIPPAGE_BPS });
      return orders;
    }
  }

  // --- trim overlay: sell a slice off a riding core into a spike, buy it
  // back when the tape calms, so trending hours still produce fills
  if (coreQty > 0n) {
    const mom = momBps(SAT_LB);
    if (trimQty > 0n) {
      trimAge += 1;
      const owed = state.value(SYMBOL, trimQty);
      if ((mom !== null && mom <= READD_MOM_BPS) || trimAge >= READD_BARS) {
        if (owed >= MIN_BUY && state.cash >= owed) {
          const id = nextId();
          journal.set(id, 'readd-buy');
          orders.push({ side: 'buy', client_id: id, symbol: SYMBOL, notional_quote_units: owed, max_slippage_bps: SLIPPAGE_BPS });
          return orders;
        }
      }
    } else if (mom !== null && mom >= TRIM_IN_BPS) {
      const sym = state.symbols.get(SYMBOL)!;
      const closeRaw = state.close(SYMBOL)!;
      const sliceQty =
        (SAT_NOTIONAL * 10n ** BigInt(sym.qty_scale + sym.price_scale)) /
        (closeRaw * 10n ** BigInt(state.hello.capital.quote_scale));
      if (sliceQty > 0n && sliceQty * 2n < coreQty) {
        const id = nextId();
        journal.set(id, 'trim-sell');
        orders.push({ side: 'sell', client_id: id, symbol: SYMBOL, qty: sliceQty, max_slippage_bps: SLIPPAGE_BPS });
        return orders;
      }
    }
  }

  // --- entries, only from a flat book and not on the heels of an exit
  if (coreQty === 0n && satQty === 0n && trimQty === 0n && heldQty === 0n && batch.seq - lastExitSeq >= 2) {
    const slow = smaAt(TREND_N, 0);
    const slowPrev = smaAt(TREND_N, SLOPE_LB);
    const trendOn = slow !== null && slowPrev !== null && close > slow && slow > slowPrev;
    const coreMom = momBps(CORE_MOM_LB);
    if (trendOn && coreMom !== null && coreMom > CORE_MOM_IN_BPS) {
      const notional = (state.cash * CORE_FRAC_NUM) / CORE_FRAC_DEN;
      if (notional >= MIN_BUY) {
        const id = nextId();
        journal.set(id, 'core-buy');
        orders.push({ side: 'buy', client_id: id, symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS });
        return orders;
      }
    }
    const satMom = momBps(SAT_LB);
    if (satMom !== null && satMom > SAT_IN_BPS && state.cash >= SAT_NOTIONAL) {
      const id = nextId();
      journal.set(id, 'sat-buy');
      orders.push({ side: 'buy', client_id: id, symbol: SYMBOL, notional_quote_units: SAT_NOTIONAL, max_slippage_bps: SLIPPAGE_BPS });
      return orders;
    }
  }

  return orders;
}

await runBars({ onBatch });
