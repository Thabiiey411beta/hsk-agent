// Trend gate (researcher D's rules, adapted to what exists on-chain).
// Pure functions — same code path in live agent and backtest.
//
// GATE (hard, before ANY long entry — a safety rule, NOT a user toggle):
//   1. price >= 7d observe() TWAP — the market is not below its long average.
//   2. 24h observe() TWAP >= 7d observe() TWAP — the recent average is not
//      falling below the long average (flat/rising slope proxy).
//
// ADAPTATIONS (documented, deliberate):
//   - D specified price > TWAP30 and slope(TWAP30) >= 0. A 30d window reverts
//     OLD on every pool (oldest observation ~22d; the t-pool is <30d old),
//     so 7d is the longest honest window. Comparing TWAP-now vs TWAP-7d-ago
//     is impossible from a single observe() window, so the slope is proxied
//     by 24h TWAP vs 7d TWAP: a falling market has 24h TWAP < 7d TWAP.
//   - The comparison is >=, not strict >. On a frozen pool price == TWAP
//     exactly; strict > could never pass until someone else trades and moves
//     the price, which would make the gate a permanent veto on a quiet
//     market. >= means "not in a downtrend" — flat counts as not-falling.
//     The gate is a veto on downtrends, not a momentum trigger.
//   - Missing TWAP data FAILS the gate (fail-closed): no reference, no entry.
//   - The signal's TWAP component scores price vs the 24h TWAP (short-term
//     mean reversion), NOT the 7d TWAP. Scoring vs 7d while gating on
//     price >= 7d TWAP would cap the score at 55 whenever the gate passes
//     (supra 30 + volume 25, twap <= 0) — threshold 60 unreachable by
//     construction. The 7d deviation is still reported as a diagnostic.
//     Coherent synthesis: buy a short-term dip (price < 24h TWAP) inside a
//     flat-or-rising long trend (price >= 7d TWAP, 24h TWAP >= 7d TWAP).
//
// ADX(14): D's rule also wants ADX(14) < 25 (no strong trend — mean reversion
// only makes sense when the market is not strongly trending). ADX needs 28
// daily bars (14 for the first DX, 14 DX values for the first ADX — see
// computeAdx). The t-pool has 3 days of swap history (26 swaps, Nov 2-4 2026),
// so ADX is NOT computable and is SKIPPED — never faked. canComputeAdx()
// is the check; when bars are available the gate additionally requires
// adx < 25. The agent journals the skip with the bar count.
//
// ROUND-1 FIX (2026-11-29): ADX is now a REGIME SELECTOR, not just a veto.
// On mainnet ADX(14) has median 31.5 and is >= 25 on 64% of events —
// mean reversion is the wrong trade most of the year, and vetoing on ADX
// vetoed the whole strategy. The signal scores momentum (price above the
// 24h TWAP) when ADX >= 25 and mean reversion when below; the gate
// applies the ADX veto only in mean-reversion mode (checkTrendGate
// `mode` param). The two TWAP legs gate both modes unchanged.
import { twapDeviationBps } from './math.js';
import { trueRange, type DailyBar } from './atr.js';

export const ADX_PERIOD = 14;
/** Daily bars needed for ADX(14): 14 periods to form the first DX value,
 *  then 14 DX values to average into the first ADX — 28 bars total.
 *  (The old value 15 was wrong: 15 bars yield one DX, not an ADX.) */
export const ADX_MIN_BARS = ADX_PERIOD * 2;
/** ADX below this = no strong trend (D's rule for mean-reversion entries). */
export const ADX_MAX_FOR_ENTRY = 25;

export interface TrendGateInput {
  /** Current spot price (USDT per WHSK). */
  price: number;
  /** 24h observe() TWAP, 0 / missing when unavailable. */
  twap24h: number;
  /** 7d observe() TWAP, 0 / missing when unavailable. */
  twap7d: number;
  /** ADX(14) when computable, null when skipped (too few bars). */
  adx?: number | null;
  /**
   * Regime the gate is applied in (round-1 fix, 2026-11-29). In
   * mean-reversion mode (default) ADX >= 25 vetoes the entry — a
   * strongly trending market is the wrong place to fade. In momentum
   * mode ADX >= 25 is what SELECTED the trade, so it is not applied as
   * a veto; the two TWAP legs still apply unchanged. The ADX value is
   * the same number in both modes — only its role changes.
   */
  mode?: 'mean-reversion' | 'momentum';
}

export interface TrendGateResult {
  pass: boolean;
  reasons: string[];
  /** Price vs 7d TWAP, bps (null when TWAP missing). */
  priceVsTwap7dBps: number | null;
  /** 24h TWAP vs 7d TWAP, bps (null when TWAP missing). */
  twapSlopeBps: number | null;
  /** Whether ADX was available and applied. */
  adxApplied: boolean;
}

/** Hard trend gate. Missing TWAP data fails closed. */
export function checkTrendGate(input: TrendGateInput): TrendGateResult {
  const reasons: string[] = [];
  if (!(input.twap7d > 0) || !(input.twap24h > 0) || !(input.price > 0)) {
    return {
      pass: false,
      reasons: ['trend gate BLOCKED: missing TWAP data (7d or 24h observe() unavailable) — fail-closed'],
      priceVsTwap7dBps: null,
      twapSlopeBps: null,
      adxApplied: false,
    };
  }
  const priceVsTwap7dBps = twapDeviationBps(input.price, input.twap7d);
  const twapSlopeBps = twapDeviationBps(input.twap24h, input.twap7d);
  const aboveLong = input.price >= input.twap7d;
  const slopeOk = input.twap24h >= input.twap7d;
  if (aboveLong) reasons.push(`price ${input.price.toFixed(6)} >= 7d TWAP ${input.twap7d.toFixed(6)} (${priceVsTwap7dBps.toFixed(0)} bps)`);
  else reasons.push(`price ${input.price.toFixed(6)} BELOW 7d TWAP ${input.twap7d.toFixed(6)} (${priceVsTwap7dBps.toFixed(0)} bps) — downtrend, no long entry`);
  if (slopeOk) reasons.push(`24h TWAP ${input.twap24h.toFixed(6)} >= 7d TWAP ${input.twap7d.toFixed(6)} (${twapSlopeBps.toFixed(0)} bps) — slope flat/rising`);
  else reasons.push(`24h TWAP ${input.twap24h.toFixed(6)} BELOW 7d TWAP ${input.twap7d.toFixed(6)} (${twapSlopeBps.toFixed(0)} bps) — falling, no long entry`);
  let adxApplied = false;
  let adxOk = true;
  const mode = input.mode ?? 'mean-reversion';
  if (mode === 'momentum') {
    // Momentum mode: ADX >= 25 is the regime selector, not a veto — the
    // entry exists BECAUSE the market trends. The TWAP legs above are
    // still the gate. Recorded, not hidden.
    if (input.adx !== undefined && input.adx !== null) {
      reasons.push(`ADX(14) ${input.adx.toFixed(1)} >= ${ADX_MAX_FOR_ENTRY} selects momentum mode — not applied as a veto (trend legs still gate)`);
    } else {
      reasons.push('ADX(14) unavailable in momentum mode — regime selected by caller, trend legs still gate');
    }
  } else if (input.adx !== undefined && input.adx !== null) {
    adxApplied = true;
    adxOk = input.adx < ADX_MAX_FOR_ENTRY;
    reasons.push(
      adxOk
        ? `ADX(14) ${input.adx.toFixed(1)} < ${ADX_MAX_FOR_ENTRY} — no strong trend`
        : `ADX(14) ${input.adx.toFixed(1)} >= ${ADX_MAX_FOR_ENTRY} — strongly trending, no mean-reversion entry`,
    );
  } else {
    reasons.push('ADX(14) skipped: too few daily bars to compute (need 28) — not faked');
  }
  return { pass: aboveLong && slopeOk && adxOk, reasons, priceVsTwap7dBps, twapSlopeBps, adxApplied };
}

/** True when enough daily bars exist to compute ADX(14). */
export function canComputeAdx(dailyBarCount: number): boolean {
  return dailyBarCount >= ADX_MIN_BARS;
}

/**
 * Wilder's ADX(14) over daily bars. Returns null when fewer than 28 bars
 * exist (14 periods for the first DX, 14 DX values for the first ADX), or
 * when the true range is zero throughout (a flat market has no directional
 * movement to measure — null, never 0, so the caller can tell
 * "not computable" from "no trend"). Pure function; the live gate calls it
 * with the same daily bars the ATR sizing uses.
 */
export function computeAdx(bars: DailyBar[], period: number = ADX_PERIOD): number | null {
  // Sorted by day first (same reason as computeAtr: directional movement
  // is computed against the previous bar).
  const sorted = [...bars].sort((a, b) => a.day.localeCompare(b.day));
  if (sorted.length < period + 1) return null;
  // Per-bar true range and directional movement (+DM / -DM).
  const trs: number[] = [];
  const plusDm: number[] = [];
  const minusDm: number[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const up = sorted[i].high - sorted[i - 1].high;
    const down = sorted[i - 1].low - sorted[i].low;
    trs.push(trueRange(sorted[i], sorted[i - 1].close));
    plusDm.push(up > down && up > 0 ? up : 0);
    minusDm.push(down > up && down > 0 ? down : 0);
  }
  if (trs.length < period) return null;
  const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);
  let smoothTr = sum(trs.slice(0, period));
  let smoothPlus = sum(plusDm.slice(0, period));
  let smoothMinus = sum(minusDm.slice(0, period));
  if (smoothTr <= 0) return null;
  const dxNow = (): number => {
    const plusDi = (100 * smoothPlus) / smoothTr;
    const minusDi = (100 * smoothMinus) / smoothTr;
    const denom = plusDi + minusDi;
    return denom === 0 ? 0 : (100 * Math.abs(plusDi - minusDi)) / denom;
  };
  // First ADX = mean of the first `period` DX values, Wilder-smoothed after.
  const dxs: number[] = [dxNow()];
  for (let i = period; i < trs.length; i++) {
    smoothTr = smoothTr - smoothTr / period + trs[i];
    smoothPlus = smoothPlus - smoothPlus / period + plusDm[i];
    smoothMinus = smoothMinus - smoothMinus / period + minusDm[i];
    if (smoothTr <= 0) return null;
    dxs.push(dxNow());
  }
  if (dxs.length < period) return null;
  let adx = sum(dxs.slice(0, period)) / period;
  for (let i = period; i < dxs.length; i++) adx = (adx * (period - 1) + dxs[i]) / period;
  return adx;
}
