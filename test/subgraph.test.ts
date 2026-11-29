import { describe, expect, it } from 'vitest';
import { dailySwapCounts, hourlySwapCounts, lastSwapAgeSec, type SwapRecord } from '../src/subgraph.js';

const swap = (ts: number): SwapRecord => ({ id: `${ts}`, timestamp: ts, pool: 'x', tick: -300000, amount0: 1, amount1: 1, amountUSD: 0 });

describe('dailySwapCounts (24h/24h volume window, 2026-11-29)', () => {
  const NOW = 1795956000; // 2026-11-29 14:40:00 SAST
  it('counts last 24h vs prior 24h', () => {
    const swaps = [
      swap(NOW - 3600), swap(NOW - 7200), swap(NOW - 80000), // last 24h: 3
      swap(NOW - 90000), // prior 24h: 1
      swap(NOW - 200000), // older: neither
    ];
    expect(dailySwapCounts(swaps, NOW)).toEqual({ lastDay: 3, prevDay: 1 });
  });
  it('empty history is 0/0 (both-zero -> 0 pts in the scorer)', () => {
    expect(dailySwapCounts([], NOW)).toEqual({ lastDay: 0, prevDay: 0 });
  });
  it('boundary: exactly 24h old counts as prior day, not last day', () => {
    expect(dailySwapCounts([swap(NOW - 86400)], NOW)).toEqual({ lastDay: 0, prevDay: 1 });
    expect(dailySwapCounts([swap(NOW - 86400 + 1)], NOW)).toEqual({ lastDay: 1, prevDay: 0 });
  });
});

describe('hourlySwapCounts (kept for compatibility)', () => {
  it('still counts hourly buckets', () => {
    const NOW = 1795956000;
    expect(hourlySwapCounts([swap(NOW - 1800), swap(NOW - 5000)], NOW)).toEqual({ lastHour: 1, prevHour: 1 });
  });
});

describe('lastSwapAgeSec (R2 staleness input)', () => {
  const NOW = 1795956000;
  it('returns the age of the newest swap', () => {
    expect(lastSwapAgeSec([swap(NOW - 5000), swap(NOW - 900)], NOW)).toBe(900);
  });
  it('returns null when there are no swaps', () => {
    expect(lastSwapAgeSec([], NOW)).toBeNull();
  });
  it('never goes negative (future timestamps clamp to 0)', () => {
    expect(lastSwapAgeSec([swap(NOW + 600)], NOW)).toBe(0);
  });
});
