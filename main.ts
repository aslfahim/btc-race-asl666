// RSI Swing Trader — BTC scalp race on 1-minute bars (btc-race-4h-20261129-1500).
//
// Two sleeves share one long-only position in CBBTC/USDC, starting from $1,000
// of paper money. Every decision is made on a bar's close and fills at the next
// bar's open, so the bot only ever reacts to closed bars.
//
// CORE (profit engine) — RSI dip-buying with an EMA regime filter and tranche
// exits. It buys an oversold dip (RSI(7) below 35) only while the price holds
// above its slow EMA(100) uptrend line, scales in with up to three tranches as
// the dip deepens (each further buy only after another 0.8% drop while RSI is
// still oversold), then scales out in tranches: a third at +1%, half of the
// rest at +2%, and the remainder rides a 0.4% trailing stop armed at +0.5%.
// A 2% stop caps a bad dip.
//
// SCALP (trade-count engine) — small $150 mean-reversion clips that keep the
// bot trading through flat stretches where the core waits. It buys a shallow
// dip (RSI(7) below 40) when the price is above its fast EMA(20) — or on an
// extreme dip regardless — and sells the whole clip at +0.2%, on a 0.2% stop,
// or after 45 bars, whichever comes first. After a stop-out it pauses 10 bars
// before the next clip, so a steady downtrend cannot churn it.
//
// Everything is deterministic: plain float64 math on the bars, no clock, no
// randomness, no network. The same bars always produce the same orders.

import {
  runBars,
  type Bar,
  type BarsState,
  type Batch,
  type BuyInput,
  type Fill,
  type SellInput,
} from './vendor/makefun-bars.ts';

// --- strategy parameters (tuned on the published 24h dev window) ---
const RSI_PERIOD = 7;
const RSI_DEEP = 35; // core entry: oversold
const RSI_SHALLOW = 40; // scalp entry: shallow dip
const EMA_SLOW = 100; // core regime filter (uptrend line)
const EMA_FAST = 20; // scalp short-trend guard
const CORE_FIRST_MIN_CASH = 300_000_000n; // $300 before a first core buy
const CORE_MAX_BUYS = 3;
const CORE_ADD_DROP = 0.008; // each pyramid add needs 0.8% more dip per buy
const CORE_T1 = 0.01; // sell a third at +1%
const CORE_T2 = 0.02; // sell half of the rest at +2%
const CORE_TRAIL = 0.004; // trailing stop, armed once the peak is +0.5% up
const CORE_ARM = 0.005;
const CORE_STOP = 0.02; // hard stop at -2% from the average entry
const CORE_COOLDOWN_BARS = 2; // pause after a core exit before re-entering
const SCALP_NOTIONAL = 150_000_000n; // $150 per clip
const SCALP_T1 = 0.002; // take the clip at +0.2%
const SCALP_STOP = 0.002; // cut it at -0.2%
const SCALP_TIMEOUT_BARS = 45; // or give up after 45 bars
const SCALP_STOP_PAUSE_BARS = 10; // pause after a stop-out
const MAX_SLIPPAGE_BPS = 100; // 1% past the close the order was decided on

type Sleeve = 'core' | 'scalp';

interface SleeveState {
  qty: bigint;
  /** Average fill price, in the symbol's raw price units. */
  entry: number;
  /** Highest close since the entry. */
  peak: number;
  /** First tranche already sold. */
  sold1: boolean;
  /** Second tranche already sold (core only). */
  sold2: boolean;
  /** Core pyramid buys so far. */
  buys: number;
  /** Bar the scalp clip was filled on (scalp only). */
  entryBar: number;
}

function emptySleeve(): SleeveState {
  return { qty: 0n, entry: 0, peak: 0, sold1: false, sold2: false, buys: 0, entryBar: -1 };
}

/** Wilder's RSI state: the first RSI_PERIOD changes seed the averages. */
interface RsiState {
  last: number | null;
  first: number[];
  gain: number | null;
  loss: number | null;
}

const rsi: RsiState = { last: null, first: [], gain: null, loss: null };
let emaSlow = 0;
let emaFast = 0;
let barsSeen = 0;

const core = emptySleeve();
const scalp = emptySleeve();
/** Which sleeve each order we sent belongs to, by client id. */
const orderSleeve = new Map<string, Sleeve>();
let lastCoreExitBar = -1_000_000;
let lastScalpExitBar = -1_000_000;
let lastScalpStopBar = -1_000_000;

function pushBar(bar: Bar): void {
  const c = Number(bar.c);
  barsSeen += 1;
  if (barsSeen === 1) {
    emaSlow = c;
    emaFast = c;
  } else {
    emaSlow += (c - emaSlow) * (2 / (EMA_SLOW + 1));
    emaFast += (c - emaFast) * (2 / (EMA_FAST + 1));
  }
  if (rsi.last !== null) {
    const change = c - rsi.last;
    const up = change > 0 ? change : 0;
    const down = change < 0 ? -change : 0;
    if (rsi.gain === null || rsi.loss === null) {
      rsi.first.push(change);
      if (rsi.first.length === RSI_PERIOD) {
        rsi.gain = rsi.first.reduce((a, x) => a + (x > 0 ? x : 0), 0) / RSI_PERIOD;
        rsi.loss = rsi.first.reduce((a, x) => a + (x < 0 ? -x : 0), 0) / RSI_PERIOD;
      }
    } else {
      rsi.gain = (rsi.gain * (RSI_PERIOD - 1) + up) / RSI_PERIOD;
      rsi.loss = (rsi.loss * (RSI_PERIOD - 1) + down) / RSI_PERIOD;
    }
  }
  rsi.last = c;
}

function rsiNow(): number | null {
  if (rsi.gain === null || rsi.loss === null) return null;
  const moved = rsi.gain + rsi.loss;
  return moved === 0 ? 50 : (100 * rsi.gain) / moved;
}

/** Apply one of our fills to the sleeve it belongs to. */
function applyFill(fill: Fill): void {
  if (fill.status !== 'filled') return;
  const sleeve = orderSleeve.get(fill.client_id);
  if (sleeve === undefined) return; // the harness's own closes, not ours
  orderSleeve.delete(fill.client_id);
  const state = sleeve === 'core' ? core : scalp;
  const price = Number(fill.price);
  const qty = BigInt(fill.qty);
  if (fill.side === 'buy') {
    if (state.qty === 0n) {
      state.entry = price;
      state.peak = price;
      state.sold1 = false;
      state.sold2 = false;
      if (sleeve === 'core') state.buys = 0;
      if (sleeve === 'scalp') state.entryBar = -1; // set below from the fill bar
    } else {
      state.entry = (state.entry * Number(state.qty) + price * Number(qty)) / Number(state.qty + qty);
      if (price > state.peak) state.peak = price;
    }
    state.qty += qty;
    if (sleeve === 'core') state.buys += 1;
  } else {
    state.qty -= qty;
    if (state.qty <= 0n) state.qty = 0n;
  }
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    for (const bar of batch.bars) pushBar(bar);
    for (const fill of batch.fills) applyFill(fill);
    // The scalp clip's entry bar is the bar its buy filled on.
    if (scalp.qty > 0n && scalp.entryBar < 0) scalp.entryBar = state.seq;

    if (state.warmingUp) return [];
    const symbol = state.hello.symbols[0].symbol;
    const close = state.close(symbol);
    if (close === null) return [];
    const closeNum = Number(close);
    const r = rsiNow();
    if (r === null) return [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const orders: (BuyInput | SellInput)[] = [];
    // Cash this reply has not already committed to a buy.
    let cashLeft = state.cash;

    /** The smallest quantity worth at least the minimum notional at `price`. */
    const minQtyForNotional = (price: bigint): bigint => {
      const sym = state.symbols.get(symbol)!;
      const num = minNotional * 10n ** BigInt(sym.qty_scale + sym.price_scale);
      const den = price * 10n ** BigInt(state.hello.capital.quote_scale);
      return (num + den - 1n) / den; // round up
    };
    /** A sell of `qty` that is never below the minimum notional (unless it empties everything). */
    const sellQty = (wanted: bigint, sleeveQty: bigint): bigint => {
      if (wanted <= 0n || sleeveQty <= 0n) return 0n;
      let q = wanted > sleeveQty ? sleeveQty : wanted;
      const minQty = minQtyForNotional(close);
      if (state.value(symbol, q) < minNotional) {
        // Too small to sell on its own: bump it to the minimum, or wait if even
        // the whole sleeve is below it (a later sell may empty the position).
        if (minQty > sleeveQty) return 0n;
        q = minQty;
      }
      // Never leave a dust remainder behind that could not be sold on its own.
      if (sleeveQty - q > 0n && state.value(symbol, sleeveQty - q) < minNotional) q = sleeveQty;
      return q;
    };

    const sell = (sleeve: Sleeve, qty: bigint): void => {
      const q = sellQty(qty, sleeve === 'core' ? core.qty : scalp.qty);
      if (q <= 0n) return;
      const id = state.clientId();
      orderSleeve.set(id, sleeve);
      orders.push({ side: 'sell', symbol, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      if (sleeve === 'core') lastCoreExitBar = state.seq;
      else lastScalpExitBar = state.seq;
    };
    const buy = (sleeve: Sleeve, notional: bigint): void => {
      if (notional < minNotional || notional > cashLeft) return;
      const id = state.clientId();
      orderSleeve.set(id, sleeve);
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      cashLeft -= notional;
    };

    // ---- core exits ----
    if (core.qty > 0n) {
      if (closeNum > core.peak) core.peak = closeNum;
      const cost = state.value(symbol, core.qty, BigInt(Math.round(core.entry)));
      // Hard stop: worth less than (1 - CORE_STOP) of its average entry cost.
      if (state.value(symbol, core.qty) * 100n < cost * BigInt(Math.round(100 * (1 - CORE_STOP)))) {
        sell('core', core.qty);
      } else if (!core.sold1 && closeNum >= core.entry * (1 + CORE_T1)) {
        sell('core', core.qty / 3n);
        core.sold1 = true;
      } else if (!core.sold2 && closeNum >= core.entry * (1 + CORE_T2)) {
        sell('core', core.qty / 2n);
        core.sold2 = true;
      } else if (core.sold1 && core.peak >= core.entry * (1 + CORE_ARM) && closeNum < core.peak * (1 - CORE_TRAIL)) {
        sell('core', core.qty);
      }
    }

    // ---- scalp exits ----
    if (scalp.qty > 0n) {
      if (closeNum > scalp.peak) scalp.peak = closeNum;
      const scalpCost = state.value(symbol, scalp.qty, BigInt(Math.round(scalp.entry)));
      // Hard stop: worth less than (1 - SCALP_STOP) of its entry cost.
      if (state.value(symbol, scalp.qty) * 1000n < scalpCost * BigInt(Math.round(1000 * (1 - SCALP_STOP)))) {
        sell('scalp', scalp.qty);
        lastScalpStopBar = state.seq;
      } else if (closeNum >= scalp.entry * (1 + SCALP_T1)) {
        sell('scalp', scalp.qty);
      } else if (SCALP_TIMEOUT_BARS > 0 && scalp.entryBar >= 0 && state.seq - scalp.entryBar >= SCALP_TIMEOUT_BARS) {
        sell('scalp', scalp.qty);
      }
    }

    // ---- core entries: dip-buying with the EMA regime filter ----
    if (core.qty > 0n) {
      // Pyramid add: a deeper dip while RSI is still oversold.
      if (
        core.buys < CORE_MAX_BUYS &&
        r < RSI_DEEP &&
        closeNum < core.entry * (1 - CORE_ADD_DROP * core.buys)
      ) {
        const amt = core.buys < 2 ? cashLeft / BigInt(3 - core.buys) : cashLeft;
        buy('core', amt);
      }
    } else if (
      barsSeen >= EMA_SLOW &&
      r < RSI_DEEP &&
      closeNum > emaSlow &&
      cashLeft >= CORE_FIRST_MIN_CASH &&
      state.seq - lastCoreExitBar >= CORE_COOLDOWN_BARS
    ) {
      buy('core', cashLeft / 3n);
    }

    // ---- scalp entries: shallow dips, small clips ----
    if (
      scalp.qty <= 0n &&
      r < RSI_SHALLOW &&
      (closeNum > emaFast || r < RSI_DEEP) &&
      state.seq - lastScalpExitBar >= 1 &&
      state.seq - lastScalpStopBar >= SCALP_STOP_PAUSE_BARS
    ) {
      buy('scalp', SCALP_NOTIONAL < cashLeft ? SCALP_NOTIONAL : cashLeft);
    }

    return orders;
  },
});
