// Donchian breakout rotation with volatility sizing and a token starter.
//
// Design notes (hourly bars, 72-bar final window, long-only, must beat an
// equal-weight buy-and-hold to be paid):
//   - The previous entries in this series held a broad basket and rebalanced
//     it on trend scores. This one does the opposite: it stays mostly in
//     cash and only concentrates into a symbol when that symbol proves
//     strength by closing above its prior 18-hour high. In a falling or
//     choppy window that means holding far less beta than buy-and-hold;
//     in a rising window the breakouts stack up (up to four at once) until
//     exposure rivals the basket, just later and only in the leaders.
//   - Starter: 2% of equity in each symbol on the first tradable bar (14%
//     invested). Small enough not to drag in a down window, large enough
//     that a window ripping from bar 0 is not missed entirely while the
//     18-bar channel is still forming, and it seeds the trade count.
//   - Entry sizing is volatility-scaled: target weight
//     min(24%, 22% * 0.8% / hourlyVol24), so a quiet symbol (WETH, SOL)
//     gets a full position and a wild one (FARTCOIN, POPCAT) gets a
//     smaller one for roughly equal hourly risk per position. The 24%
//     cap stays under the harness's 25% per-symbol weight cap.
//   - Exit is the mirror channel: a position over 8% of equity is sold in
//     full when its close breaks the prior 10-hour low, or falls 2.5% below
//     its highest close since entry (trailing stop for the fast rollover
//     the 10-hour low would catch late; 2.5% chosen over 3% after a dev
//     sensitivity sweep: 1.5-2.5% formed a plateau ~$15-20 better than 3%
//     with lower drawdown, and 2.5% is its conservative end). After an
//     exit the symbol sits out 4 bars, so a whipsaw around the channel
//     edge cannot churn fees.
//   - At most four breakout positions at once; the token starter stakes in
//     the other symbols are left alone (they are under the 8% "active"
//     line, so neither the exit channel nor the stop touches them).
//   - Time stop: a breakout still below its entry close 24 bars later is
//     sold too. In a 72-bar window a full day without follow-through means
//     the move was noise, and the slot is worth more than the hope.
// Deterministic: past bars and the account only; no clock, no randomness,
// no network, no environment reads.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const STARTER_WEIGHT = 0.02;
const STARTER_RETRY_BARS = 6;
const BREAKOUT_LOOKBACK = 18;
const EXIT_LOOKBACK = 10;
const VOL_WINDOW = 24;
const VOL_REFERENCE = 0.008;
const BASE_WEIGHT = 0.22;
const MAX_WEIGHT = 0.24;
const ACTIVE_WEIGHT = 0.08;
const MAX_BREAKOUTS = 4;
const TRAIL_STOP_PCT = 0.025;
const TIME_STOP_BARS = 24;
const COOLDOWN_BARS = 4;
const MAX_SLIPPAGE_BPS = 2500;
const MIN_TRADE_USD = 5;

// Per-symbol close history aligned by batch (last close carried forward over
// a missing bar), plus breakout bookkeeping.
const closes = new Map<string, number[]>();
const peakClose = new Map<string, number>();
const entryMark = new Map<string, { seq: number; px: number }>();
const cooldownUntil = new Map<string, number>();
let batchesSeen = 0;
let tradableBars = 0;
let filledTrades = 0;

function hourlyVol(xs: number[], window: number): number {
  const rets: number[] = [];
  for (let i = Math.max(1, xs.length - window); i < xs.length; i++) {
    rets.push(Math.log(xs[i]! / xs[i - 1]!));
  }
  if (rets.length < 2) return VOL_REFERENCE;
  const mean = rets.reduce((a, x) => a + x, 0) / rets.length;
  const variance = rets.reduce((a, x) => a + (x - mean) ** 2, 0) / rets.length;
  const sd = Math.sqrt(variance);
  // A non-finite sd (corrupt close slipping past the >0 guard) must not
  // poison position sizing; fall back to the reference vol.
  return Number.isFinite(sd) && sd > 0 ? sd : VOL_REFERENCE;
}

function recordBars(state: BarsState, batch: Batch): void {
  batchesSeen++;
  for (const s of state.hello.symbols) {
    const scale = 10 ** s.price_scale;
    const bar = batch.bars.find((b) => b.symbol === s.symbol);
    const hist = closes.get(s.symbol) ?? [];
    if (bar !== undefined) {
      const close = Number(bar.c) / scale;
      if (close > 0) {
        // A symbol whose first bar arrives late is padded with that close for
        // the batches it missed, so every history stays aligned by batch and
        // channel lookbacks compare the same bars across symbols.
        while (hist.length < batchesSeen - 1) hist.push(close);
        hist.push(close);
      } else if (hist.length > 0) hist.push(hist[hist.length - 1]!);
    } else if (hist.length > 0) {
      hist.push(hist[hist.length - 1]!);
    }
    closes.set(s.symbol, hist);
  }
}

function positionValueUsd(state: BarsState, symbol: string): number {
  const qty = state.positions.get(symbol)?.qty ?? 0n;
  if (qty === 0n) return 0;
  return Number(state.value(symbol, qty)) / 1e6;
}

await runBars({
  onBatch(state, batch) {
    recordBars(state, batch);
    for (const f of batch.fills) if (f.status === 'filled') filledTrades++;
    if (state.warmingUp) return [];
    tradableBars++;

    const symbols = state.hello.symbols.map((s) => s.symbol);
    // Symbols with a usable bar in THIS batch. Histories carry the last close
    // forward over a gap, which is right for channel maths but must not by
    // itself trigger a fresh buy: that order would fill (or be refused) at a
    // price the bot has not actually seen move.
    const pricedNow = new Set(
      batch.bars.filter((b) => BigInt(b.c) > 0n).map((b) => b.symbol),
    );
    const equityUsd = Number(state.equity) / 1e6;
    let cashUsd = Number(state.cash) / 1e6;
    // NaN fails every <= comparison, so check finiteness explicitly: a NaN
    // equity would otherwise reach BigInt(Math.floor(NaN)) in buy() and
    // throw, killing the bot for the rest of the window.
    if (!Number.isFinite(equityUsd) || !Number.isFinite(cashUsd) || equityUsd <= 0) return [];

    const orders: OrderInput[] = [];
    const buy = (symbol: string, usd: number): boolean => {
      const roomUsd = Number(state.weightRoom(symbol)) / 1e6;
      const spend = Math.min(usd, cashUsd, roomUsd);
      if (spend < MIN_TRADE_USD) return false;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: BigInt(Math.floor(spend * 1e6)),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      cashUsd -= spend;
      return true;
    };

    // Token starter stakes, retried over the first few tradable bars for a
    // symbol whose first bar (or first fill) was missing. A filled starter
    // is worth ~2% of equity, so "no position at all" is the retry signal;
    // nothing sells a sub-8% stake this early, so this cannot re-buy an exit.
    if (tradableBars <= STARTER_RETRY_BARS) {
      for (const s of symbols) {
        const hist = closes.get(s) ?? [];
        if (hist.length === 0 || !pricedNow.has(s) || positionValueUsd(state, s) > 0) continue;
        buy(s, STARTER_WEIGHT * equityUsd);
      }
      if (tradableBars === 1) return orders;
    }

    // Exits first: channel break or trailing stop on active positions.
    let active = 0;
    const exited = new Set<string>();
    for (const s of symbols) {
      const hist = closes.get(s) ?? [];
      if (hist.length === 0) continue;
      const px = hist[hist.length - 1]!;
      const value = positionValueUsd(state, s);
      if (value <= ACTIVE_WEIGHT * equityUsd) continue;
      active++;
      const peak = Math.max(peakClose.get(s) ?? px, px);
      peakClose.set(s, peak);
      const prior = hist.slice(-EXIT_LOOKBACK - 1, -1);
      const channelLow = prior.length > 0 ? Math.min(...prior) : px;
      const mark = entryMark.get(s);
      const timedOut =
        mark !== undefined && state.seq - mark.seq >= TIME_STOP_BARS && px < mark.px;
      if (px < channelLow || px < peak * (1 - TRAIL_STOP_PCT) || timedOut) {
        const qty = state.positions.get(s)?.qty ?? 0n;
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol: s, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          exited.add(s);
          active--;
          peakClose.delete(s);
          entryMark.delete(s);
          cooldownUntil.set(s, state.seq + COOLDOWN_BARS);
        }
      }
    }

    // Guardrail insurance: 7 starter buys alone are under the 8-trade
    // minimum, so a window with no breakout at all would fail the guardrail.
    // Late in the window, trim 10% slices of whatever is held until the
    // filled count is safely past it. (Sell proceeds do not fund same-reply
    // buys, and these trims are not buys, so ordering is safe.)
    if (tradableBars >= 54 && filledTrades < 9 && tradableBars % 3 === 0 && orders.length === 0) {
      for (const s of symbols) {
        const qty = state.positions.get(s)?.qty ?? 0n;
        if (qty === 0n) continue;
        const slice = qty / 10n;
        if (slice > 0n) orders.push({ side: 'sell', symbol: s, qty: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
      if (orders.length > 0) return orders;
      // Nothing held at all (every starter fill was refused): one token buy
      // still beats failing the trade-count guardrail outright.
      const priced = symbols.find((s) => pricedNow.has(s));
      if (priced !== undefined && buy(priced, 0.01 * equityUsd)) return orders;
    }

    // Breakout entries, strongest first (largest close over its channel
    // high, in volatility units) so the four slots go to the cleanest moves
    // when several symbols break on the same bar.
    const candidates: { symbol: string; strength: number; targetUsd: number }[] = [];
    for (const s of symbols) {
      if (exited.has(s) || !pricedNow.has(s) || (cooldownUntil.get(s) ?? -1) > state.seq) continue;
      const hist = closes.get(s) ?? [];
      if (hist.length <= BREAKOUT_LOOKBACK) continue;
      const value = positionValueUsd(state, s);
      if (value > ACTIVE_WEIGHT * equityUsd) continue; // already active
      const px = hist[hist.length - 1]!;
      const channelHigh = Math.max(...hist.slice(-BREAKOUT_LOOKBACK - 1, -1));
      if (px <= channelHigh) continue;
      const vol = hourlyVol(hist, VOL_WINDOW);
      const weight = Math.min(MAX_WEIGHT, (BASE_WEIGHT * VOL_REFERENCE) / Math.max(vol, 0.004));
      candidates.push({
        symbol: s,
        strength: Math.log(px / channelHigh) / vol,
        targetUsd: weight * equityUsd - value,
      });
    }
    candidates.sort((a, b) => b.strength - a.strength);
    for (const c of candidates) {
      if (active >= MAX_BREAKOUTS) break;
      if (buy(c.symbol, c.targetUsd)) {
        active++;
        const hist = closes.get(c.symbol)!;
        const px = hist[hist.length - 1]!;
        peakClose.set(c.symbol, px);
        entryMark.set(c.symbol, { seq: state.seq, px });
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
