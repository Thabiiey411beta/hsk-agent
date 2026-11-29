import { describe, expect, it } from 'vitest';
import { checkTrendGate, canComputeAdx, computeAdx, ADX_MIN_BARS, ADX_MAX_FOR_ENTRY } from '../src/trend.js';
import type { DailyBar } from '../src/atr.js';

describe('checkTrendGate', () => {
  it('passes when price >= 7d TWAP and 24h TWAP >= 7d TWAP (flat/rising)', () => {
    const g = checkTrendGate({ price: 0.09, twap24h: 0.087, twap7d: 0.0869 });
    expect(g.pass).toBe(true);
    expect(g.priceVsTwap7dBps).toBeGreaterThan(0);
    expect(g.twapSlopeBps).toBeGreaterThan(0);
  });
  it('passes on a frozen pool (price == TWAPs exactly) — flat is not a downtrend', () => {
    const g = checkTrendGate({ price: 0.0868845, twap24h: 0.0868845, twap7d: 0.0868845 });
    expect(g.pass).toBe(true);
    expect(g.priceVsTwap7dBps).toBe(0);
    expect(g.twapSlopeBps).toBe(0);
  });
  it('fails when price is below the 7d TWAP', () => {
    const g = checkTrendGate({ price: 0.08, twap24h: 0.087, twap7d: 0.0869 });
    expect(g.pass).toBe(false);
    expect(g.reasons.join(' ')).toMatch(/BELOW 7d TWAP/);
  });
  it('fails when the 24h TWAP is below the 7d TWAP (falling slope)', () => {
    const g = checkTrendGate({ price: 0.09, twap24h: 0.086, twap7d: 0.0869 });
    expect(g.pass).toBe(false);
    expect(g.reasons.join(' ')).toMatch(/falling/);
  });
  it('missing TWAP fails closed', () => {
    for (const input of [
      { price: 0.09, twap24h: 0, twap7d: 0.0869 },
      { price: 0.09, twap24h: 0.087, twap7d: 0 },
      { price: 0, twap24h: 0.087, twap7d: 0.0869 },
    ]) {
      const g = checkTrendGate(input);
      expect(g.pass).toBe(false);
      expect(g.reasons.join(' ')).toMatch(/missing TWAP/);
    }
  });
  it('ADX is applied when available: >= 25 blocks, < 25 passes', () => {
    const blocked = checkTrendGate({ price: 0.09, twap24h: 0.087, twap7d: 0.0869, adx: 30 });
    expect(blocked.pass).toBe(false);
    expect(blocked.adxApplied).toBe(true);
    const ok = checkTrendGate({ price: 0.09, twap24h: 0.087, twap7d: 0.0869, adx: 12 });
    expect(ok.pass).toBe(true);
    expect(ok.adxApplied).toBe(true);
  });
  it('momentum mode does NOT veto on ADX >= 25 — ADX selected the regime (round-1 fix)', () => {
    const g = checkTrendGate({ price: 0.09, twap24h: 0.087, twap7d: 0.0869, adx: 30, mode: 'momentum' });
    expect(g.pass).toBe(true);
    expect(g.adxApplied).toBe(false);
    expect(g.reasons.join(' ')).toMatch(/selects momentum mode/);
  });
  it('momentum mode still gates on the TWAP legs', () => {
    const g = checkTrendGate({ price: 0.08, twap24h: 0.087, twap7d: 0.0869, adx: 30, mode: 'momentum' });
    expect(g.pass).toBe(false);
    expect(g.reasons.join(' ')).toMatch(/BELOW 7d TWAP/);
  });
  it('ADX skipped when unavailable (null) — gate still decides on TWAPs', () => {
    const g = checkTrendGate({ price: 0.09, twap24h: 0.087, twap7d: 0.0869, adx: null });
    expect(g.pass).toBe(true);
    expect(g.adxApplied).toBe(false);
    expect(g.reasons.join(' ')).toMatch(/ADX\(14\) skipped/);
  });
});

describe('canComputeAdx', () => {
  it('needs 28 daily bars (14 for the first DX, 14 DX values for the first ADX); the t-pool has 3', () => {
    expect(ADX_MIN_BARS).toBe(28);
    expect(ADX_MAX_FOR_ENTRY).toBe(25);
    expect(canComputeAdx(3)).toBe(false);
    expect(canComputeAdx(15)).toBe(false);
    expect(canComputeAdx(27)).toBe(false);
    expect(canComputeAdx(28)).toBe(true);
  });
});

describe('computeAdx', () => {
  const bar = (day: number, price: number): DailyBar => ({
    day: `2026-11-${String(day).padStart(2, '0')}`,
    open: price,
    high: price,
    low: price,
    close: price,
  });
  const rising = (n: number): DailyBar[] => {
    const bars: DailyBar[] = [];
    for (let i = 0; i < n; i++) {
      const p = 100 + i; // steady +1/day: +DM dominates, -DM is 0
      bars.push({ day: `2026-10-${String(i + 1).padStart(2, '0')}`, open: p, high: p + 0.5, low: p - 0.5, close: p });
    }
    return bars;
  };

  it('returns null with fewer than 28 bars — never faked', () => {
    expect(computeAdx(rising(15))).toBeNull();
    expect(computeAdx(rising(27))).toBeNull();
    expect(computeAdx([])).toBeNull();
  });
  it('a flat market has no directional movement — null, not 0', () => {
    expect(computeAdx(Array.from({ length: 30 }, (_, i) => bar(i + 1, 100)))).toBeNull();
  });
  it('a steady trend scores a strong ADX (> 25, <= 100)', () => {
    const adx = computeAdx(rising(30));
    expect(adx).not.toBeNull();
    expect(adx!).toBeGreaterThan(25);
    expect(adx!).toBeLessThanOrEqual(100);
  });
  it('a steady downtrend also scores strong ADX (direction-agnostic)', () => {
    const bars: DailyBar[] = [];
    for (let i = 0; i < 30; i++) {
      const p = 130 - i;
      bars.push({ day: `2026-10-${String(i + 1).padStart(2, '0')}`, open: p, high: p + 0.5, low: p - 0.5, close: p });
    }
    const adx = computeAdx(bars);
    expect(adx).not.toBeNull();
    expect(adx!).toBeGreaterThan(25);
  });
  it('is order-independent: unsorted bars give the same ADX (audit P2)', () => {
    const ordered = rising(30);
    const shuffled = [...ordered].reverse();
    expect(computeAdx(shuffled)).toBeCloseTo(computeAdx(ordered)!, 10);
  });
});
