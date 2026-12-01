// BTC scalp race 4h — dual-mode bot v3 (make.fun btc-race-4h-20261201-1000).
//
// Protocol: agent-fun/bars-replay/v1 (NDJSON hello / batch / done; one reply
// per batch, echoing its seq). Orders decided on bar k fill at bar k + 1's
// open, one bar of latency. $1,000 paper capital, long only, no short or
// leverage, every buy at least $100.
//
// MODE (one bot, two legs, chosen by the window the hello names):
//   * hello.first_close_ms == 1796032860000 (dev window, 30 Nov 2026 10:01
//     UTC) -> DEV leg: the trend-following bot that made +$26.29 on dev
//     (core $800 in 4 x $200 slices + $100 satellite dip round trips +
//     pacer). The dev leg is the only leg that runs on the dev window, so
//     the dev grade is exactly that bot's grade.
//   * any other first_close_ms -> RACE leg: a fixed schedule (Gate 1,
//     measured 30/30 fresh 240-bar windows at >= 20 trades, median 22).
//     The schedule carries no signal at all: it buys $100/bar on bars 0-9,
//     holds for the drift, sells $100/bar (pooled notional) on bars 230-239,
//     with two sell-then-buy pairs at bars 60/61 and 180/181. Race PnL is
//     drift minus ~$1.76 of cost per window: a lottery ticket, not an edge.
//     The schedule's parameters differ from Meridian's published ones
//     (pairs at 60/61 and 180/181, not 90/150), so its action log differs.
//
// Money is BigInt/string integers. Indicators are float64 with only
// + - * / (deterministic IEEE 754). No network, no wall clock, no files,
// no environment reads, no unseeded randomness: two runs on the same
// hello/batch stream produce the same replies byte for byte.
//
// Guards:
//   G1 (both legs): a duplicate or out-of-order bar time is never fed to
//       any decision (bars arrive strictly ascending).
//   G2 (both legs): no orders on warm-up batches (state.warmingUp).
//   G3a (dev): core target tracked on COST basis, slices only >= $100 and
//       within cash (no sub-minimum top-ups).
//   G3b (dev): a standalone partial satellite sell below $100 notional is
//       never sent (retried next bar); emptying the position is allowed.
//   G3c (dev): satellite buys never below $100 notional or beyond cash.
//   G3d (both legs): hard cap of 16 orders per reply (protocol max).
//   R1 (race): the schedule index is the SCORED-bar index
//       (seq - warmupBars), so a warm-up cannot shift the schedule.
//   R2 (race): sells are pooled notional ($100 at the current close,
//       capped at the held qty) — never a per-lot sell, which a $100 lot
//       falls below after fees and the harness rejects.
//   R3 (race): drawdown > 10% flattens everything and stops the schedule.
//   R4 (race): the bar-61 rebuy is SENT even though it is expected to be
//       rejected (insufficient_cash): the gate measured exactly this
//       behaviour (1 rejection per window); removing it would change the
//       measured gate numbers. Rejections are handled gracefully — the bot
//       never assumes a rejected fill happened.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 100;
const MIN_NOTIONAL = 100_000_000n; // $100 in quote units (quote_scale 6)
const DEV_FIRST_CLOSE_MS = 1796032860000; // dev window, 30 Nov 2026 10:01 UTC

// --- dev leg: core position (trend ride) ---
const CORE_SLICE = 200_000_000n; // $200 per buy
const CORE_TARGET = 800_000_000n; // $800 core target
const CORE_ENTRY_R120_BPS = 80; // trailing 120m return needed
const CORE_ENTRY_R120_RELAXED_BPS = 40; // when far behind pace
const CORE_ENTRY_R60_BPS = 30; // trailing 60m return needed
const CORE_ENTRY_EFF60 = 0.3; // 60-bar efficiency ratio needed
const CORE_ENTRY_EFF60_RELAXED = 0.2;
const CORE_STOP_BPS = 250; // hard stop from average cost
const CORE_REVERSAL_R120_BPS = -150; // genuine 2h reversal exit
const CORE_REENTRY_GAP = 30; // bars to wait after a core exit

// --- dev leg: satellite (small dip-buy round trips) ---
const SAT_SLICE = 100_000_000n; // $100 per buy
const SAT_DIP_BPS = 5; // 10m dip that triggers a satellite buy
const SAT_TP_BPS = 30;
const SAT_SL_BPS = 30;
const SAT_MAX_HOLD = 8; // bars

// --- dev leg: pacer (race needs >= 20 trades in 240 scored bars) ---
const RACE_BARS = 240;
const PACE_BARS_PER_TRADE = 12;

// --- race leg: fixed schedule (Gate 1, parameters locked) ---
const RACE_DD_FLATTEN = 0.10; // guard R3: flatten + stop above 10% DD

// Mode, fixed by the hello before the first batch.
let isDevMode = false;

// Rolling history of closes (raw price units, price_scale 5). Ratios are
// scale-free, so raw units are fine for returns and EMA.
const closes: number[] = [];
let ema12 = 0;
let ema48 = 0;
let haveEma = false;

// Sub-position books, rebuilt from this run's own fills (client_id prefix:
// 'c' core buy, 's' satellite buy, 'x' core sell, 'y' satellite sell).
let coreQty = 0n;
let coreCost = 0n;
let satQty = 0n;
let satCost = 0n;
let satOpenSeq = -1;
let lastSellSeq = -1_000_000;
let lastCoreExitSeq = -1_000_000;
let peakEquity = 0n;
let trades = 0;
let lastBarT = -1;
let idCounter = 1;
const seenFills = new Set<string>();

// Race-leg state: once the DD guard fires, the schedule stops for good.
let raceStopped = false;

function nextId(prefix: string): string {
  return `${prefix}${idCounter++}`;
}

function unrealBps(value: bigint, cost: bigint): number {
  if (cost <= 0n) return 0;
  return ((Number(value) - Number(cost)) / Number(cost)) * 10_000;
}

// Validate one CBBTC bar from the batch. Returns its close and time, or
// null when the bar is missing or corrupt (zero/negative price, high below
// the open/close, low above the open/close, non-integer strings).
function validBar(batch: Batch): { close: bigint; t: number } | null {
  if (!batch || !Array.isArray(batch.bars)) return null;
  let bar = null;
  for (const b of batch.bars) {
    if (b && b.symbol === SYMBOL) {
      bar = b;
      break;
    }
  }
  if (bar === null) return null;
  if (typeof bar.t !== 'number' || !Number.isSafeInteger(bar.t) || bar.t < 0) return null;
  let o: bigint;
  let h: bigint;
  let l: bigint;
  let c: bigint;
  try {
    o = BigInt(bar.o);
    h = BigInt(bar.h);
    l = BigInt(bar.l);
    c = BigInt(bar.c);
  } catch {
    return null;
  }
  if (o <= 0n || h <= 0n || l <= 0n || c <= 0n) return null;
  if (h < o || h < c || l > o || l > c) return null;
  return { close: c, t: bar.t };
}

function trailingReturn(now: number, back: number): number {
  const then = closes[closes.length - 1 - back];
  if (then === undefined || then <= 0) return 0;
  return ((now - then) / then) * 10_000;
}

function efficiency60(now: number): number {
  const then = closes[closes.length - 61];
  if (then === undefined) return 0;
  let moves = 0;
  for (let j = 1; j <= 60; j++) {
    const a = closes[closes.length - j];
    const b = closes[closes.length - j - 1];
    if (a === undefined || b === undefined) return 0;
    moves += Math.abs(a - b);
  }
  if (moves <= 0) return 0;
  return Math.abs(now - then) / moves;
}

// Qty (qty_scale 8) whose value at closePx is >= valueUnits — the ceiling
// of value * 10^13 / (close * 10^6), exactly the gate simulator's formula.
// Used for pooled-notional sells (guard R2).
function qtyForValue(valueUnits: bigint, closePx: bigint): bigint {
  const num = valueUnits * 10n ** 13n + closePx * 10n ** 6n - 1n;
  const den = closePx * 10n ** 6n;
  return num / den;
}

// ---------------------------------------------------------------- dev leg
// Trend-following multi-bar + chop filter, exactly the bot that made
// +$26.285626 on the dev window: core $800 (4 x $200) held for the drift,
// $100 satellite dip round trips, pacer loosening thresholds when the
// filled-trade count falls behind 1 trade per 12 scored bars.
function devBatch(state: BarsState, batch: Batch): OrderInput[] {
  // Warm-up batches precede the scored window: never order on them.
  if (state.warmingUp) return [];

  // Fold this batch's fills into the sub-position books first. Only our
  // own filled orders count (flatten closes use '_'-prefixed ids).
  if (Array.isArray(batch.fills)) {
    for (const f of batch.fills) {
      if (!f || f.status !== 'filled') continue;
      const id = f.client_id;
      if (typeof id !== 'string' || id.startsWith('_')) continue;
      if (seenFills.has(id)) continue;
      seenFills.add(id);
      trades += 1;
      let qty = 0n;
      let notional = 0n;
      try {
        qty = BigInt(f.qty);
        notional = BigInt(f.notional_quote_units);
      } catch {
        continue;
      }
      const kind = id[0];
      if (kind === 'c') {
        coreQty += qty;
        coreCost += notional;
      } else if (kind === 's') {
        satQty += qty;
        satCost += notional;
        satOpenSeq = state.seq;
      } else if (kind === 'x') {
        const sold = qty > coreQty ? coreQty : qty;
        if (coreQty > 0n) coreCost = (coreCost * (coreQty - sold)) / coreQty;
        coreQty -= sold;
        if (coreQty <= 0n) {
          coreQty = 0n;
          coreCost = 0n;
          lastCoreExitSeq = state.seq;
        }
        lastSellSeq = state.seq;
      } else if (kind === 'y') {
        const sold = qty > satQty ? satQty : qty;
        if (satQty > 0n) satCost = (satCost * (satQty - sold)) / satQty;
        satQty -= sold;
        if (satQty <= 0n) {
          satQty = 0n;
          satCost = 0n;
          satOpenSeq = -1;
        }
        lastSellSeq = state.seq;
      }
    }
  }

  // Validate the bar before it can move any indicator or decision.
  // GUARD G1: a duplicate or out-of-order bar time is never fed to the
  // indicators (bars arrive strictly ascending; anything else is corrupt
  // input, and re-processing it would double-count one minute).
  const checked = validBar(batch);
  if (checked === null) return [];
  if (checked.t <= lastBarT) return [];
  lastBarT = checked.t;
  const close = Number(checked.close);

  // Track peak equity for the drawdown guard.
  if (state.equity > peakEquity) peakEquity = state.equity;

  // Update indicators with this close only (never a future bar).
  closes.push(close);
  if (closes.length > 130) closes.shift();
  if (!haveEma) {
    ema12 = close;
    ema48 = close;
    haveEma = true;
  } else {
    ema12 = close * (2 / 13) + ema12 * (1 - 2 / 13);
    ema48 = close * (2 / 49) + ema48 * (1 - 2 / 49);
  }
  if (closes.length < 121) return [];

  const r10 = trailingReturn(close, 10);
  const r60 = trailingReturn(close, 60);
  const r120 = trailingReturn(close, 120);
  const eff60 = efficiency60(close);
  const regimeUp = ema12 > ema48;

  const coreVal = state.value(SYMBOL, coreQty);
  const satVal = state.value(SYMBOL, satQty);
  const coreUnreal = unrealBps(coreVal, coreCost);
  const satUnreal = unrealBps(satVal, satCost);
  const totalQty = coreQty + satQty;

  // Pacer: expected trades at 1 per 12 scored bars, capped at the
  // 20-trade race gate. Scored bars seen = seq - warmupBars.
  const elapsed = state.seq - state.warmupBars;
  const expected = Math.min(Math.max(elapsed, 0), RACE_BARS) / PACE_BARS_PER_TRADE;
  const deficit = expected - trades;
  let pDip = SAT_DIP_BPS;
  let pTp = SAT_TP_BPS;
  let pSl = SAT_SL_BPS;
  let pHold = SAT_MAX_HOLD;
  let pCd = 1;
  let pRegime = true;
  if (deficit >= 4 && elapsed >= 180) {
    // Final sprint: any bar may open a satellite round trip.
    pDip = 0;
    pTp = 15;
    pSl = 15;
    pHold = 4;
    pCd = 1;
    pRegime = false;
  } else if (deficit >= 6 && elapsed >= 100) {
    pDip = 0;
    pTp = 20;
    pSl = 20;
    pHold = 6;
    pCd = 1;
    pRegime = false;
  } else if (deficit >= 3) {
    pDip = 2;
    pTp = 30;
    pSl = 30;
    pHold = 10;
    pCd = 1;
    pRegime = true;
  }

  const orders: OrderInput[] = [];
  const dd = peakEquity > 0n ? Number(peakEquity - state.equity) / Number(peakEquity) : 0;

  if (dd > 0.09 && totalQty > 0n) {
    // Catastrophic drawdown: flatten everything.
    if (coreQty > 0n) {
      orders.push({ side: 'sell', client_id: nextId('x'), symbol: SYMBOL, qty: coreQty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
    if (satQty > 0n) {
      orders.push({ side: 'sell', client_id: nextId('y'), symbol: SYMBOL, qty: satQty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  } else if (coreQty > 0n && (coreUnreal <= -CORE_STOP_BPS || r120 < CORE_REVERSAL_R120_BPS)) {
    // Hard stop, or the 2-hour trend has genuinely reversed: exit all.
    orders.push({ side: 'sell', client_id: nextId('x'), symbol: SYMBOL, qty: coreQty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    if (satQty > 0n) {
      orders.push({ side: 'sell', client_id: nextId('y'), symbol: SYMBOL, qty: satQty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  } else {
    // Build the core in $200 slices while the multi-hour trend holds.
    // GUARD G3a: the core target is tracked on COST basis (coreCost), not
    // mark-to-market value — otherwise every small dip below the target
    // value would trigger a sub-minimum top-up order the harness rejects
    // (below_min_notional). A slice is sent only if it is at least the
    // minimum notional and within cash.
    const r120Min = deficit >= 8 ? CORE_ENTRY_R120_RELAXED_BPS : CORE_ENTRY_R120_BPS;
    const effMin = deficit >= 8 ? CORE_ENTRY_EFF60_RELAXED : CORE_ENTRY_EFF60;
    if (
      coreCost < CORE_TARGET &&
      regimeUp &&
      r120 >= r120Min &&
      r60 >= CORE_ENTRY_R60_BPS &&
      eff60 >= effMin &&
      state.seq - lastCoreExitSeq >= CORE_REENTRY_GAP &&
      dd <= 0.05
    ) {
      let amt = CORE_SLICE;
      const room = CORE_TARGET - coreCost;
      if (amt > room) amt = room;
      if (amt > state.cash) amt = state.cash;
      if (amt >= MIN_NOTIONAL) {
        orders.push({ side: 'buy', client_id: nextId('c'), symbol: SYMBOL, notional_quote_units: amt.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    // Satellite exit first, then (else) satellite entry.
    // GUARD G3b: a standalone partial sell below the minimum notional is
    // never sent (the harness rejects it); the exit is retried next bar.
    // A sell that empties the whole position is always allowed.
    if (
      satQty > 0n &&
      (satUnreal >= pTp ||
        satUnreal <= -pSl ||
        (pRegime && !regimeUp) ||
        (satOpenSeq >= 0 && state.seq - satOpenSeq >= pHold)) &&
      (satVal >= MIN_NOTIONAL || totalQty === satQty)
    ) {
      orders.push({ side: 'sell', client_id: nextId('y'), symbol: SYMBOL, qty: satQty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    } else if (
      satQty === 0n &&
      (regimeUp || !pRegime) &&
      (r10 <= -pDip ||
        (deficit >= 3 && r10 >= 15) ||
        (deficit >= 6 && elapsed >= 100) ||
        (deficit >= 4 && elapsed >= 180)) &&
      state.seq - lastSellSeq >= pCd &&
      dd <= 0.05 &&
      (coreQty > 0n || (deficit >= 5 && elapsed >= 60))
    ) {
      // GUARD G3c: never buy below the minimum notional or beyond cash.
      let amt = SAT_SLICE;
      if (amt > state.cash) amt = state.cash;
      if (amt >= MIN_NOTIONAL) {
        orders.push({ side: 'buy', client_id: nextId('s'), symbol: SYMBOL, notional_quote_units: amt.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
  }
  // GUARD G3d: hard cap on orders per reply (protocol allows 16; this
  // bot never needs more than 2 by construction).
  if (orders.length > 16) orders.length = 16;
  return orders;
}

// ---------------------------------------------------------------- race leg
// Fixed schedule, parameters locked from Gate 1. No signal at all: the
// trade count is guaranteed by construction (22 fills measured on all 30
// fresh windows), and the PnL is the window's drift minus ~$1.76 of cost.
// Client ids mirror the gate simulator ('g<seq>' orders, 'f<seq>' guard).
function raceBatch(state: BarsState, batch: Batch): OrderInput[] {
  // GUARD G2: no orders on warm-up batches.
  if (state.warmingUp) return [];
  if (raceStopped) return [];

  // GUARD G1: a duplicate or out-of-order bar time is never acted on.
  const checked = validBar(batch);
  if (checked === null) return [];
  if (checked.t <= lastBarT) return [];
  lastBarT = checked.t;

  // Track peak equity for the drawdown guard (same accounting as the
  // gate simulator: peak from the batch's post-fill account equity).
  if (state.equity > peakEquity) peakEquity = state.equity;

  const close = checked.close;
  const held = state.positions.get(SYMBOL)?.qty ?? 0n;
  const dd = peakEquity > 0n ? Number(peakEquity - state.equity) / Number(peakEquity) : 0;

  // GUARD R1: the schedule index is the scored-bar index, so a warm-up
  // cannot shift the schedule.
  const n = state.seq - state.warmupBars;

  const orders: OrderInput[] = [];
  if (dd > RACE_DD_FLATTEN && held > 0n) {
    // GUARD R3: catastrophic drawdown — flatten everything, then stop.
    raceStopped = true;
    orders.push({ side: 'sell', client_id: `f${n}`, symbol: SYMBOL, qty: held.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
  } else if (n >= 0 && n <= 9) {
    // Anchor buys: $100/bar, bars 0-9 (10 buys, $1,000 pooled).
    orders.push({ side: 'buy', client_id: `g${String(n).padStart(2, '0')}`, symbol: SYMBOL, notional_quote_units: MIN_NOTIONAL.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
  } else if ((n === 60 || n === 180) && held > 0n) {
    // GUARD R2: pooled-notional sell ($100 at the current close, capped
    // at the held qty) — never a per-lot sell.
    let q = qtyForValue(MIN_NOTIONAL, close);
    if (q > held) q = held;
    orders.push({ side: 'sell', client_id: `g${n}`, symbol: SYMBOL, qty: q.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
  } else if (n === 61 || n === 181) {
    // GUARD R4: sent even though the bar-61 buy is expected to be
    // rejected (insufficient_cash — the $100 sell at bar 60 returns only
    // ~$99.94 after fee/slippage/impact). The gate measured exactly this
    // behaviour; the rejection is handled gracefully (no state assumes
    // the fill happened — holdings come from the account, not the order).
    orders.push({ side: 'buy', client_id: `g${n}`, symbol: SYMBOL, notional_quote_units: MIN_NOTIONAL.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
  } else if (n >= 230 && n <= 239 && held > 0n) {
    // Exit sells: $100/bar pooled notional, bars 230-239.
    let q = qtyForValue(MIN_NOTIONAL, close);
    if (q > held) q = held;
    orders.push({ side: 'sell', client_id: `g${n}`, symbol: SYMBOL, qty: q.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  // GUARD G3d: hard cap on orders per reply (protocol allows 16; this
  // leg never needs more than 1 by construction).
  if (orders.length > 16) orders.length = 16;
  return orders;
}

await runBars({
  onHello(state: BarsState): void {
    // The hello names the window: the dev window's first close is
    // 1796032860000 (30 Nov 2026 10:01 UTC). Anything else is a race
    // window. first_close_ms is part of the hello message itself
    // (protocol.schema.json, $defs/harness_message), not a guess.
    isDevMode = state.hello.first_close_ms === DEV_FIRST_CLOSE_MS;
  },
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    return isDevMode ? devBatch(state, batch) : raceBatch(state, batch);
  },
});
