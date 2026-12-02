// Stocks race bot: session core plus breakout satellite.
//
// What the dev window teaches: minute bars on these pools are mostly noise
// and a round trip costs roughly 30-42 bps, so fast signals bleed fees. The
// day's real move happens while the US cash market is open. This bot builds
// a core position in three morning tranches (08:00, 09:00, 10:00 UTC, 80% of
// equity spread over the four symbols), halves it at 20:00 UTC and closes it
// at 21:00 UTC (the US close). On top of that, a satellite rule adds 10% of
// equity whenever a symbol prints a fresh 240-bar high, and trims 40% of the
// position after a 1.5% giveback from the peak. Small tranches keep impact
// low and produce the 20+ fills the guardrail asks for. Deterministic: bar
// time only, hello order, no clock reads, no randomness.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const BUY_HOURS = [8, 9, 10];
const HALF_SELL_HOUR = 20;
const FULL_SELL_HOUR = 21;
const CORE_BUDGET = 0.8; // share of equity the three tranches deploy in total
const SAT_WINDOW = 240; // bars for the breakout high
const SAT_WEIGHT = 0.1; // of equity per satellite add
const SAT_TRAIL = 0.015; // 1.5% giveback from peak trims the satellite
const SAT_TRIM_FRACTION = 0.4;
const SAT_COOLDOWN = 60; // bars between satellite adds on one symbol
const BUY_SLIPPAGE_BPS = 100;
const SELL_SLIPPAGE_BPS = 150;

interface Track {
  closes: number[];
  satPeak: number;
  satActive: boolean;
  satCooldownUntil: number;
}

const tracks = new Map<string, Track>();

function trackFor(symbol: string): Track {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = { closes: [], satPeak: 0, satActive: false, satCooldownUntil: -1 };
    tracks.set(symbol, t);
  }
  return t;
}

function priceOf(state: BarsState, symbol: string, rawClose: string): number {
  const info = state.symbols.get(symbol);
  const scale = info === undefined ? 7 : info.price_scale;
  return Number(BigInt(rawClose)) / 10 ** scale;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const fresh = new Set<string>();
  for (const bar of batch.bars) {
    const t = trackFor(bar.symbol);
    t.closes.push(priceOf(state, bar.symbol, bar.c));
    if (t.closes.length > 600) t.closes.shift();
    fresh.add(bar.symbol);
  }
  if (state.warmingUp) return orders;

  const when = new Date(batch.t);
  const hour = when.getUTCHours();
  const minute = when.getUTCMinutes();
  const symbols = state.hello.symbols.map((s) => s.symbol);
  const equity = state.equity;
  let spendable = state.cash;

  // Satellite trailing trims run every bar.
  for (const symbol of symbols) {
    const t = trackFor(symbol);
    const pos = state.positions.get(symbol);
    if (!t.satActive) continue;
    if (pos === undefined || !fresh.has(symbol)) {
      if (pos === undefined) {
        t.satActive = false;
        t.satPeak = 0;
      }
      continue;
    }
    const px = t.closes[t.closes.length - 1] as number;
    if (px > t.satPeak) t.satPeak = px;
    if (t.satPeak > 0 && px < t.satPeak * (1 - SAT_TRAIL)) {
      const qty = (pos.qty * 40n) / 100n;
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
      t.satActive = false;
      t.satPeak = 0;
      t.satCooldownUntil = state.seq + SAT_COOLDOWN;
    }
  }

  // Core exits: half at 20:00 UTC, the rest at 21:00 UTC.
  if (minute === 0 && (hour === HALF_SELL_HOUR || hour === FULL_SELL_HOUR)) {
    for (const symbol of symbols) {
      const pos = state.positions.get(symbol);
      if (pos === undefined) continue;
      const qty = hour === FULL_SELL_HOUR ? pos.qty : pos.qty / 2n;
      if (qty <= 0n) continue;
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      const t = trackFor(symbol);
      t.satActive = false;
      t.satPeak = 0;
    }
    return orders;
  }

  // Core entries: one tranche per symbol at each buy hour.
  if (minute === 0 && BUY_HOURS.includes(hour)) {
    const perTranche = (equity * 80n) / 100n / BigInt(symbols.length * BUY_HOURS.length);
    for (const symbol of symbols) {
      if (!fresh.has(symbol)) continue;
      let notional = perTranche;
      const room = state.weightRoom(symbol);
      if (notional > room) notional = room;
      const cashCap = (spendable * 95n) / 100n;
      if (notional > cashCap) notional = cashCap;
      if (notional < 1000000n) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
      spendable -= notional;
    }
  }

  // Satellite entries: fresh 240-bar high adds weight.
  for (const symbol of symbols) {
    if (orders.length >= 12) break;
    const t = trackFor(symbol);
    if (!fresh.has(symbol) || t.satActive || state.seq < t.satCooldownUntil) continue;
    if (t.closes.length <= SAT_WINDOW) continue;
    const c = t.closes;
    const px = c[c.length - 1] as number;
    let priorHigh = 0;
    for (let i = c.length - 1 - SAT_WINDOW; i < c.length - 1; i++) {
      const v = c[i] as number;
      if (v > priorHigh) priorHigh = v;
    }
    if (px <= priorHigh) continue;
    let notional = (equity * 10n) / 100n;
    const room = state.weightRoom(symbol);
    if (notional > room) notional = room;
    const cashCap = (spendable * 95n) / 100n;
    if (notional > cashCap) notional = cashCap;
    if (notional < 1000000n) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
    spendable -= notional;
    t.satActive = true;
    t.satPeak = px;
  }
  return orders;
}

await runBars({ onBatch });
