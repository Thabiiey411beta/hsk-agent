import { describe, expect, it } from 'vitest';
import { AproReader, APRO_MAX_AGE_SEC, APRO_DIVERGENCE_MAX_BPS, checkDivergence, type AproContractLike } from '../src/apro.js';

// Live values verified 2026-11-29 14:40 SAST: $0.08003592 (8dp), updated
// 1795938337 (2026-11-29 09:45:37 SAST), roundId 18446744073709573231.
const NOW = 1795956040000; // 2026-11-29 14:40:40 SAST
const LIVE_TS = 1795938337;

function fakeContract(updatedAtSec: number, answer = 8003592n): AproContractLike {
  return {
    latestRoundData: async () => ({
      roundId: 18446744073709573231n,
      answer,
      startedAt: BigInt(updatedAtSec),
      updatedAt: BigInt(updatedAtSec),
      answeredInRound: 18446744073709573231n,
    }),
    decimals: async () => 8,
  };
}

describe('AproReader (mainnet HSK/USD, replay-only)', () => {
  it('reads the live-verified price $0.08003592, fresh under the 6h rule at 4.92h old', async () => {
    const r = new AproReader(null, { contract: fakeContract(LIVE_TS), nowMs: () => NOW });
    const reading = await r.readPrice();
    expect(reading).not.toBeNull();
    expect(reading!.price).toBeCloseTo(0.08003592, 8);
    expect(reading!.decimals).toBe(8);
    expect(reading!.ageSec).toBeCloseTo(17703, 0); // 1795956040 - 1795938337 = 17703 s (~4.92h)
    // 4.92h old: STALE under the documented 1h heartbeat, FRESH under the
    // 6h rule this reader uses — that is the whole point of the 6h rule.
    expect(reading!.fresh).toBe(true);
    expect(reading!.ageSec).toBeGreaterThan(3600);
  });

  it('a reading older than 6h is stale (fresh=false), never silently fresh', async () => {
    const r = new AproReader(null, { contract: fakeContract(LIVE_TS - 7 * 3600), nowMs: () => NOW });
    const reading = await r.readPrice();
    expect(reading).not.toBeNull();
    expect(reading!.fresh).toBe(false);
    expect(reading!.ageSec).toBeGreaterThan(APRO_MAX_AGE_SEC);
  });

  it('a reading older than 24h is stale (APRO drops out of precedence until it resumes)', async () => {
    const r = new AproReader(null, { contract: fakeContract(LIVE_TS - 25 * 3600), nowMs: () => NOW });
    const reading = await r.readPrice();
    expect(reading!.fresh).toBe(false);
  });

  it('revert / RPC failure returns null (fail-closed)', async () => {
    const bad: AproContractLike = {
      latestRoundData: async () => { throw new Error('revert'); },
      decimals: async () => 8,
    };
    const r = new AproReader(null, { contract: bad, nowMs: () => NOW });
    expect(await r.readPrice()).toBeNull();
  });

  it('zero price returns null', async () => {
    const r = new AproReader(null, { contract: fakeContract(LIVE_TS, 0n), nowMs: () => NOW });
    expect(await r.readPrice()).toBeNull();
  });

  it('future timestamp (>5 min ahead) returns null', async () => {
    const r = new AproReader(null, { contract: fakeContract(Math.floor(NOW / 1000) + 3600), nowMs: () => NOW });
    expect(await r.readPrice()).toBeNull();
  });
});

describe('checkDivergence (R3, pool spot vs reference median)', () => {
  it('the 2026-11-29 live cross-check passes: pool -0.29% vs median', () => {
    const { divergenceBps, breached } = checkDivergence(0.079973, 0.080212);
    expect(divergenceBps).toBeCloseTo(29.8, 1);
    expect(breached).toBe(false);
  });

  it('a >3% divergence breaches', () => {
    const { divergenceBps, breached } = checkDivergence(0.0835, 0.0802);
    expect(divergenceBps).toBeGreaterThan(APRO_DIVERGENCE_MAX_BPS);
    expect(breached).toBe(true);
  });

  it('exactly 3% does not breach (rule is strictly greater)', () => {
    const { breached } = checkDivergence(0.082412, 0.080012);
    expect(breached).toBe(false);
  });

  it('non-positive inputs never breach (fail-closed, no phantom breach)', () => {
    expect(checkDivergence(0, 0.08).breached).toBe(false);
    expect(checkDivergence(0.08, 0).breached).toBe(false);
  });
});
