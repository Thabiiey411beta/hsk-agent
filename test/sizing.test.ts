import { describe, expect, it } from 'vitest';
import { sizePosition } from '../src/sizing.js';

const BASE = { equity: 1000, perTradeCap: 0.1, dailyCap: 0.3, deployedToday: 0, minScore: 60 };

describe('sizePosition per-trade cap is a hard cap (audit P1)', () => {
  it('score 100 + appetite 0.9 ("high") sizes at most the 10% cap, not 1.4x it', () => {
    // Regression: the old formula returned 140 USDT here (cap 100 x score
    // 1.00 x appetite 1.40) — the appetite factor multiplied ABOVE the cap.
    const r = sizePosition({ ...BASE, signalScore: 100, riskAppetite: 0.9 });
    expect(r.blocked).toBe(false);
    expect(r.sizeUsdt).toBeLessThanOrEqual(100);
    expect(r.sizeUsdt).toBe(100);
  });
  it('score 100 + appetite 1.0 (max) still never exceeds the cap', () => {
    const r = sizePosition({ ...BASE, signalScore: 100, riskAppetite: 1 });
    expect(r.sizeUsdt).toBeLessThanOrEqual(100);
  });
  it('score 80 + appetite 0.9 sizes below the cap (80 x 1.4 = 112 -> capped at 100)', () => {
    const r = sizePosition({ ...BASE, signalScore: 80, riskAppetite: 0.9 });
    expect(r.sizeUsdt).toBe(100);
  });
  it('score 60 + appetite 0.5 is unaffected by the cap (60 < 100)', () => {
    const r = sizePosition({ ...BASE, signalScore: 60, riskAppetite: 0.5 });
    expect(r.sizeUsdt).toBe(60);
  });
  it('daily headroom still binds below the per-trade cap', () => {
    const r = sizePosition({ ...BASE, signalScore: 100, riskAppetite: 0.5, deployedToday: 250 });
    expect(r.sizeUsdt).toBe(50);
  });
});

describe('sizePosition fail-closed on non-finite input (audit P1)', () => {
  it('NaN score blocks (old code returned blocked:false with a NaN size)', () => {
    const r = sizePosition({ ...BASE, signalScore: NaN, riskAppetite: 0.5 });
    expect(r.blocked).toBe(true);
    expect(r.sizeUsdt).toBe(0);
  });
  it('NaN / Infinity equity blocks', () => {
    expect(sizePosition({ ...BASE, equity: NaN, signalScore: 80, riskAppetite: 0.5 }).blocked).toBe(true);
    expect(sizePosition({ ...BASE, equity: Infinity, signalScore: 80, riskAppetite: 0.5 }).blocked).toBe(true);
  });
  it('NaN cap blocks', () => {
    expect(sizePosition({ ...BASE, signalScore: 80, riskAppetite: 0.5, perTradeCap: NaN }).blocked).toBe(true);
  });
  it('non-positive equity or caps block', () => {
    expect(sizePosition({ ...BASE, equity: 0, signalScore: 80, riskAppetite: 0.5 }).blocked).toBe(true);
    expect(sizePosition({ ...BASE, signalScore: 80, riskAppetite: 0.5, perTradeCap: 0 }).blocked).toBe(true);
    expect(sizePosition({ ...BASE, signalScore: 80, riskAppetite: 0.5, dailyCap: -0.1 }).blocked).toBe(true);
  });
});
