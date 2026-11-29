import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent } from '../src/agent.js';
import { SupraReader, type SupraContractLike } from '../src/supra.js';
import { ReferenceMedianReader } from '../src/referenceMedian.js';
import type { PoolTwap } from '../src/observe.js';

const NOW = 1795430000000; // fixed clock for the stale Supra reader
const STALE_SUPRA: SupraContractLike = {
  getSvalue: async () => ({
    round: 1n,
    decimals: 18n,
    time: BigInt(NOW - 7 * 86400_000), // 7 days old -> stale
    price: 84260000000000000n,
  }),
};
const staleReader = () => new SupraReader(null, { contract: STALE_SUPRA, maxAgeSec: 86400, nowMs: () => NOW });
// The reference median is live HTTP by default — these tests pin it to
// "missing" (fetch always fails -> null) so scores stay deterministic
// and no network is touched. Fallback wiring is tested separately in
// test/reference-median.test.ts with a stubbed median reader.
const noMedian = new ReferenceMedianReader({
  fetchFn: async () => { throw new Error('no network in tests'); },
});


const fakeProvider = () =>
  ({ getNetwork: async () => ({ chainId: 133n }) }) as unknown as import('ethers').JsonRpcProvider;

const CAPS = { perTradeCapBps: 1000, dailyCapBps: 3000, stopLossBps: 200, maxDrawdownBps: 1000, dailyLossLimitBps: 500, halted: false };

function twap(twapPrice: number, spotPrice: number, secondsAgo: number): PoolTwap {
  return {
    pool: '0x840fa6e439F52cEa60dABec8BBB820DE80dDb542',
    twapPrice,
    meanTick: -300757,
    spotPrice,
    spotTick: -300757,
    secondsAgo,
    frozen: twapPrice === spotPrice,
    timestamp: Math.floor(NOW / 1000),
    token0: '0x198c3EC5530463290e2F16988Bf6B8006F4C6995',
    token1: '0xD57a8171b83E154145f47DcE512786173a9A36ca',
  };
}

function journalDir() {
  return mkdtempSync(join(tmpdir(), 'hsk-agent-int-'));
}

describe('Agent poll (t-pool integration, fakes)', () => {
  it('frozen pool: signal 0, no trade, vault caps read, effective caps set', async () => {
    const agent = new Agent({}, 'paper', join(journalDir(), 'j.jsonl'), staleReader(), {
      provider: fakeProvider(),
      referenceMedianReader: noMedian,
      fetchTwap: async (_p, w) => twap(0.0868845, 0.0868845, w),
      fetchOldPools: async () => ({ low: 78.24, high: 54.18 }),
      fetchTPoolSwaps: async () => [],
      readVaultCapsFn: async () => CAPS,
      readVaultPoolKindFn: async () => 1,
      readVaultPoolFn: async () => '0x840fa6e439F52cEa60dABec8BBB820DE80dDb542',
    });
    const out = await agent.poll();
    expect(agent.state.lastTPool?.spot).toBeCloseTo(0.0868845, 7);
    expect(agent.state.lastSignal?.score).toBe(0);
    expect(out.action).toMatch(/no trade — score 0 < 60/);
    expect(agent.state.positions.length).toBe(0);
    expect(agent.state.lastVaultCaps).toEqual(CAPS);
    expect(agent.state.effectiveCaps?.perTradeCap).toBeCloseTo(0.1);
    // Old-pool spread is present as a diagnostic, not a scored component.
    expect(agent.state.lastSignal?.spreadDiagnosticBps).toBeCloseTo(3634, 0);
    expect(agent.state.lastSignal?.reasons.join(' ')).toMatch(/DIAGNOSTIC ONLY/);
  });

  it('dip below the 24h TWAP with rising volume clears 60 and opens a PAPER position', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const swaps = [
      { id: 'a', timestamp: nowSec - 1800, pool: 'x', tick: -300757, amount0: 10, amount1: 1, amountUSD: 0 },
      { id: 'b', timestamp: nowSec - 900, pool: 'x', tick: -300757, amount0: 10, amount1: 1, amountUSD: 0 },
      { id: 'c', timestamp: nowSec - 5000, pool: 'x', tick: -300757, amount0: 10, amount1: 1, amountUSD: 0 },
      // Prior-24h swap: 24h volume window needs a prior-day count, or the
      // trend is 1.5x (12 pts) instead of 3x (25 pts) — see §3.
      { id: 'd', timestamp: nowSec - 100000, pool: 'x', tick: -300757, amount0: 10, amount1: 1, amountUSD: 0 },
    ];
    const agent = new Agent({}, 'paper', join(journalDir(), 'j.jsonl'), staleReader(), {
      provider: fakeProvider(),
      referenceMedianReader: noMedian,
      // Price 0.0869 is ~13% below the 24h TWAP (0.10) -> TWAP 45 pts;
      // volume 3 swaps last 24h / 1 prior 24h -> trend 3 -> volume 25 pts; total 70 >= 60.
      // Trend gate: price >= 7d TWAP (0.086) and 24h (0.10) >= 7d (0.086) -> pass.
      fetchTwap: async (_p, w) => (w === 86400 ? twap(0.10, 0.0869, w) : twap(0.086, 0.0869, w)),
      fetchOldPools: async () => ({ low: 78.24, high: 54.18 }),
      fetchTPoolSwaps: async () => swaps,
      readVaultCapsFn: async () => CAPS,
      readVaultPoolKindFn: async () => 1,
      readVaultPoolFn: async () => '0x840fa6e439F52cEa60dABec8BBB820DE80dDb542',
    });
    const out = await agent.poll();
    expect(agent.state.lastSignal?.score).toBe(70);
    expect(agent.state.lastTrendGate?.pass).toBe(true);
    expect(agent.state.positions.length).toBe(1);
    expect(agent.state.positions[0].mode).toBe('paper');
    expect(agent.state.positions[0].stopPrice).toBeLessThan(agent.state.positions[0].entryPrice);
    expect(out.action).toMatch(/PAPER BUY/);
    // ATR fallback: only 1 daily bar from 3 swaps in one day.
    expect(agent.state.lastAtr?.fallback).toBe(true);
    // No wallet in paper mode: vault registration skipped + journaled.
    const entries = agent.journal.readAll();
    expect(entries.some((e) => e.type === 'register' && e.status === 'skipped')).toBe(true);
  });

  it('trend gate blocks the entry when price is below the 7d TWAP (score clears first)', async () => {
    // Score clears (dip vs 24h TWAP 45 + volume 25 = 70) but price 0.0869 is
    // below the 7d TWAP 0.09 -> the gate, not the score, blocks the entry.
    const nowSec = Math.floor(Date.now() / 1000);
    const swaps = [
      { id: 'a', timestamp: nowSec - 1800, pool: 'x', tick: -300757, amount0: 10, amount1: 1, amountUSD: 0 },
      { id: 'b', timestamp: nowSec - 900, pool: 'x', tick: -300757, amount0: 10, amount1: 1, amountUSD: 0 },
      { id: 'c', timestamp: nowSec - 5000, pool: 'x', tick: -300757, amount0: 10, amount1: 1, amountUSD: 0 },
      // Prior-24h swap: 24h volume window needs a prior-day count, or the
      // trend is 1.5x (12 pts) instead of 3x (25 pts) — see §3.
      { id: 'd', timestamp: nowSec - 100000, pool: 'x', tick: -300757, amount0: 10, amount1: 1, amountUSD: 0 },
    ];
    const agent = new Agent({}, 'paper', join(journalDir(), 'j.jsonl'), staleReader(), {
      provider: fakeProvider(),
      referenceMedianReader: noMedian,
      fetchTwap: async (_p, w) => (w === 86400 ? twap(0.10, 0.0869, w) : twap(0.09, 0.0869, w)),
      fetchOldPools: async () => ({ low: 78.24, high: 54.18 }),
      fetchTPoolSwaps: async () => swaps,
      readVaultCapsFn: async () => CAPS,
      readVaultPoolKindFn: async () => 1,
      readVaultPoolFn: async () => '0x840fa6e439F52cEa60dABec8BBB820DE80dDb542',
    });
    const out = await agent.poll();
    expect(agent.state.lastSignal?.score).toBe(70);
    expect(agent.state.lastTrendGate?.pass).toBe(false);
    expect(out.action).toMatch(/no trade — trend gate failed/);
    expect(agent.state.positions.length).toBe(0);
  });

  it('vault caps read failure blocks trading that poll (fail-closed)', async () => {
    const agent = new Agent({}, 'paper', join(journalDir(), 'j.jsonl'), staleReader(), {
      provider: fakeProvider(),
      referenceMedianReader: noMedian,
      fetchTwap: async (_p, w) => twap(0.0868845, 0.0868845, w),
      fetchOldPools: async () => ({ low: 78.24, high: 54.18 }),
      fetchTPoolSwaps: async () => [],
      readVaultCapsFn: async () => { throw new Error('revert'); },
      readVaultPoolKindFn: async () => 1,
      readVaultPoolFn: async () => '0x840fa6e439F52cEa60dABec8BBB820DE80dDb542',
    });
    const out = await agent.poll();
    expect(out.action).toMatch(/BLOCKED: vault caps read failed/);
    expect(agent.state.positions.length).toBe(0);
  });

  it('vault poolKind mismatch blocks trading (on-chain stop would misprice)', async () => {
    const agent = new Agent({}, 'paper', join(journalDir(), 'j.jsonl'), staleReader(), {
      provider: fakeProvider(),
      referenceMedianReader: noMedian,
      fetchTwap: async (_p, w) => twap(0.0868845, 0.0868845, w),
      fetchOldPools: async () => ({ low: 78.24, high: 54.18 }),
      fetchTPoolSwaps: async () => [],
      readVaultCapsFn: async () => CAPS,
      readVaultPoolKindFn: async () => 0,
      readVaultPoolFn: async () => '0x840fa6e439F52cEa60dABec8BBB820DE80dDb542',
    });
    const out = await agent.poll();
    expect(out.action).toMatch(/BLOCKED: RiskVault v3 poolKind is 0/);
  });

  it('vault pool mismatch blocks trading even when the kind is right (audit P1)', async () => {
    // Right kind (1), wrong pool: the on-chain stop would watch a different
    // kind-1 market while the agent trades the t-pool. Kind alone cannot
    // prove the stop watches the right pool.
    const agent = new Agent({}, 'paper', join(journalDir(), 'j.jsonl'), staleReader(), {
      provider: fakeProvider(),
      referenceMedianReader: noMedian,
      fetchTwap: async (_p, w) => twap(0.0868845, 0.0868845, w),
      fetchOldPools: async () => ({ low: 78.24, high: 54.18 }),
      fetchTPoolSwaps: async () => [],
      readVaultCapsFn: async () => CAPS,
      readVaultPoolKindFn: async () => 1,
      readVaultPoolFn: async () => '0xff2b7e501c870980bf5641b4a70d0f9fb0f6f6ab', // demo pool, not the t-pool
    });
    const out = await agent.poll();
    expect(out.action).toMatch(/BLOCKED: RiskVault v3 pool is 0xff2b7e501c870980bf5641b4a70d0f9fb0f6f6ab/);
    expect(agent.state.positions.length).toBe(0);
  });

  it('unreadable vault pool blocks trading (fail-closed, not "any pool")', async () => {
    const agent = new Agent({}, 'paper', join(journalDir(), 'j.jsonl'), staleReader(), {
      provider: fakeProvider(),
      referenceMedianReader: noMedian,
      fetchTwap: async (_p, w) => twap(0.0868845, 0.0868845, w),
      fetchOldPools: async () => ({ low: 78.24, high: 54.18 }),
      fetchTPoolSwaps: async () => [],
      readVaultCapsFn: async () => CAPS,
      readVaultPoolKindFn: async () => 1,
      readVaultPoolFn: async () => null, // vault predates pool() (v1) or the read failed
    });
    const out = await agent.poll();
    expect(out.action).toMatch(/BLOCKED: RiskVault v3 pool is unreadable/);
  });

  it('missing TWAP blocks the poll (fail-closed)', async () => {
    const agent = new Agent({}, 'paper', join(journalDir(), 'j.jsonl'), staleReader(), {
      provider: fakeProvider(),
      referenceMedianReader: noMedian,
      fetchTwap: async () => null,
      fetchOldPools: async () => ({ low: 78.24, high: 54.18 }),
      fetchTPoolSwaps: async () => [],
      readVaultCapsFn: async () => CAPS,
      readVaultPoolKindFn: async () => 1,
      readVaultPoolFn: async () => '0x840fa6e439F52cEa60dABec8BBB820DE80dDb542',
    });
    const out = await agent.poll();
    expect(out.action).toMatch(/BLOCKED: t-pool TWAP unavailable/);
    expect(out.signal).toBeNull();
  });
});

describe('Agent live path (fakes — no RPC, no tx)', () => {
  const fakeWallet = {
    address: '0xF5bDFE902718Bd75d2d6A6070dcdC6FBF9D781DA',
    provider: { getNetwork: async () => ({ chainId: 133n }) },
  } as any;

  function liveDeps() {
    return {
      referenceMedianReader: noMedian,
      fetchTwap: async (_p: string, w: number) => (w === 86400 ? twap(0.10, 0.0869, w) : twap(0.086, 0.0869, w)),
      fetchOldPools: async () => ({ low: 78.24, high: 54.18 }),
      fetchTPoolSwaps: async () => [],
      readVaultCapsFn: async () => CAPS,
      readVaultPoolKindFn: async () => 1,
      readVaultPoolFn: async () => '0x840fa6e439F52cEa60dABec8BBB820DE80dDb542',
      wallet: fakeWallet,
      checkAllowanceFn: async () => 100_000_000n, // 100 tUSDT approved
      executeSwapFn: async () => ({
        txHash: '0xswap',
        quotedAmountOut: 115_000_000_000_000_000_000n,
        amountOutMinimum: 114_000_000_000_000_000_000n,
        simulatedAmountOut: 115_000_000_000_000_000_000n,
      }),
      registerPositionFn: async () => '0xreg',
      exitWouldTriggerFn: async () => false,
      anchorFn: async () => ({ txHash: '0xanchor', batchId: 3 }),
      attestFn: async () => ({ txHash: '0xattest', attestationUid: '0xuid' }),
    };
  }

  it('live mode executes ONE trade, registers + anchors + attests, then blocks a second', async () => {
    // Volume 1 here gives score 45 — need volume 2x for 70. Use swaps.
    const nowSec = Math.floor(Date.now() / 1000);
    const swaps = [
      { id: 'a', timestamp: nowSec - 1800, pool: 'x', tick: -300757, amount0: 10, amount1: 1, amountUSD: 0 },
      { id: 'b', timestamp: nowSec - 900, pool: 'x', tick: -300757, amount0: 10, amount1: 1, amountUSD: 0 },
      { id: 'c', timestamp: nowSec - 5000, pool: 'x', tick: -300757, amount0: 10, amount1: 1, amountUSD: 0 },
      // Prior-24h swap: 24h volume window needs a prior-day count, or the
      // trend is 1.5x (12 pts) instead of 3x (25 pts) — see §3.
      { id: 'd', timestamp: nowSec - 100000, pool: 'x', tick: -300757, amount0: 10, amount1: 1, amountUSD: 0 },
    ];
    const agent = new Agent({}, 'live', join(journalDir(), 'j.jsonl'), staleReader(), {
      provider: fakeProvider(), ...liveDeps(), fetchTPoolSwaps: async () => swaps });
    const out = await agent.poll();
    expect(out.action).toMatch(/LIVE BUY/);
    expect(agent.state.liveTrades).toBe(1);
    expect(agent.state.positions.length).toBe(1);
    expect(agent.state.positions[0].mode).toBe('live');
    expect(agent.state.positions[0].liveTxHash).toBe('0xswap');
    expect(agent.state.positions[0].vaultRegistered).toBe(true);
    const types = agent.journal.readAll().map((e) => e.type);
    expect(types).toContain('live-fill');
    expect(types).toContain('anchor');
    expect(types).toContain('attestation');
    // Second poll: position open -> holding (no second entry while holding).
    const out2 = await agent.poll();
    expect(out2.action).toMatch(/holding/);
  });

  it('live mode blocks when allowance is insufficient (never auto-approves)', async () => {
    const agent = new Agent({}, 'live', join(journalDir(), 'j.jsonl'), staleReader(), {
      provider: fakeProvider(),
      referenceMedianReader: noMedian,
      ...liveDeps(),
      checkAllowanceFn: async () => 0n,
      fetchTPoolSwaps: async () => [
        { id: 'a', timestamp: Math.floor(Date.now() / 1000) - 1800, pool: 'x', tick: -300757, amount0: 10, amount1: 1, amountUSD: 0 },
        { id: 'b', timestamp: Math.floor(Date.now() / 1000) - 900, pool: 'x', tick: -300757, amount0: 10, amount1: 1, amountUSD: 0 },
        { id: 'c', timestamp: Math.floor(Date.now() / 1000) - 5000, pool: 'x', tick: -300757, amount0: 10, amount1: 1, amountUSD: 0 },
        { id: 'd', timestamp: Math.floor(Date.now() / 1000) - 100000, pool: 'x', tick: -300757, amount0: 10, amount1: 1, amountUSD: 0 },
      ],
    });
    const out = await agent.poll();
    expect(out.action).toMatch(/blocked — tUSDT allowance/);
    expect(agent.state.liveTrades).toBe(0);
  });
});

describe('Agent poll chain check + user halt (SOUL audit)', () => {
  it('a mainnet provider (177) blocks the whole poll before any read or trade', async () => {
    const mainnetProvider = { getNetwork: async () => ({ chainId: 177n }) } as unknown as import('ethers').JsonRpcProvider;
    const agent = new Agent({}, 'paper', join(journalDir(), 'j.jsonl'), staleReader(), {
      provider: mainnetProvider,
      referenceMedianReader: noMedian,
      fetchTwap: async (_p, w) => twap(0.0868845, 0.0868845, w),
      fetchOldPools: async () => ({ low: 78.24, high: 54.18 }),
      fetchTPoolSwaps: async () => [],
      readVaultCapsFn: async () => CAPS,
      readVaultPoolKindFn: async () => 1,
      readVaultPoolFn: async () => '0x840fa6e439F52cEa60dABec8BBB820DE80dDb542',
    });
    const out = await agent.poll();
    expect(out.action).toMatch(/BLOCKED: chain check failed/);
    expect(out.signal).toBeNull();
    expect(agent.state.positions.length).toBe(0);
    expect(agent.state.polls).toBe(0);
  });

  it('a user halt survives day rollover and blocks polling until resume', async () => {
    const agent = new Agent({}, 'paper', join(journalDir(), 'j.jsonl'), staleReader(), {
      provider: fakeProvider(),
      referenceMedianReader: noMedian,
      fetchTwap: async (_p, w) => twap(0.0868845, 0.0868845, w),
      fetchOldPools: async () => ({ low: 78.24, high: 54.18 }),
      fetchTPoolSwaps: async () => [],
      readVaultCapsFn: async () => CAPS,
      readVaultPoolKindFn: async () => 1,
      readVaultPoolFn: async () => '0x840fa6e439F52cEa60dABec8BBB820DE80dDb542',
    });
    // Simulate the user halting via chat, then a day passing.
    agent.state.userHalted = true;
    agent.state.halted = true;
    agent.state.haltReason = 'halted by user via chat';
    (agent as unknown as { risk: { day: string } }).risk.day = '2026-11-22';
    const out = await agent.poll();
    expect(out.action).toMatch(/BLOCKED: halted by user/);
    expect(agent.state.halted).toBe(true);
    expect(agent.state.userHalted).toBe(true);
    expect(agent.state.positions.length).toBe(0);
  });

  it('a risk halt (not user-set) IS cleared by day rollover', async () => {
    const agent = new Agent({}, 'paper', join(journalDir(), 'j.jsonl'), staleReader(), {
      provider: fakeProvider(),
      referenceMedianReader: noMedian,
      fetchTwap: async (_p, w) => twap(0.0868845, 0.0868845, w),
      fetchOldPools: async () => ({ low: 78.24, high: 54.18 }),
      fetchTPoolSwaps: async () => [],
      readVaultCapsFn: async () => CAPS,
      readVaultPoolKindFn: async () => 1,
      readVaultPoolFn: async () => '0x840fa6e439F52cEa60dABec8BBB820DE80dDb542',
    });
    agent.state.halted = true;
    agent.state.haltReason = 'max drawdown breached';
    (agent as unknown as { risk: { day: string } }).risk.day = '2026-11-22';
    const out = await agent.poll();
    expect(out.action).toMatch(/no trade — score 0 < 60/);
    expect(agent.state.halted).toBe(false);
  });
});

describe('Agent poll round-1 fixes (R2/R3, 24h volume, max 3 positions)', () => {
  const NOW2 = 1795430000000;
  function dipSwaps(): Array<{ id: string; timestamp: number; pool: string; tick: number; amount0: number; amount1: number; amountUSD: number }> {
    const nowSec = Math.floor(Date.now() / 1000);
    return [
      { id: 'a', timestamp: nowSec - 1800, pool: 'x', tick: -300757, amount0: 10, amount1: 1, amountUSD: 0 },
      { id: 'b', timestamp: nowSec - 900, pool: 'x', tick: -300757, amount0: 10, amount1: 1, amountUSD: 0 },
      { id: 'c', timestamp: nowSec - 5000, pool: 'x', tick: -300757, amount0: 10, amount1: 1, amountUSD: 0 },
      { id: 'd', timestamp: nowSec - 100000, pool: 'x', tick: -300757, amount0: 10, amount1: 1, amountUSD: 0 },
    ];
  }
  function baseDeps(over: Record<string, unknown> = {}) {
    return {
      provider: fakeProvider(),
      referenceMedianReader: noMedian,
      fetchTwap: async (_p: string, w: number) => (w === 86400 ? twap(0.10, 0.0869, w) : twap(0.086, 0.0869, w)),
      fetchOldPools: async () => ({ low: 78.24, high: 54.18 }),
      fetchTPoolSwaps: async () => dipSwaps(),
      readVaultCapsFn: async () => CAPS,
      readVaultPoolKindFn: async () => 1,
      readVaultPoolFn: async () => '0x840fa6e439F52cEa60dABec8BBB820DE80dDb542',
      ...over,
    };
  }

  it('R3: a divergent fresh median blocks the entry even when the score clears 60', async () => {
    // Median 0.0806 vs pool 0.0869 = +781 bps breach (>3%). Score is still
    // 70 (TWAP 45 + volume 25, reference 0) — the R3 block, not the score,
    // stops the entry.
    const divergentMedian = new ReferenceMedianReader({
      nowMs: () => NOW2,
      fetchFn: async (url: string) => {
        const body = url.includes('coingecko')
          ? { 'hashkey-ecopoints': { usd: 0.0806, last_updated_at: Math.floor(NOW2 / 1000) } }
          : url.includes('kraken')
            ? { result: { HSKUSD: { c: ['0.0806'] } } }
            : url.includes('gate')
              ? [{ last: '0.0806' }]
              : { price: '0.0806' };
        return { ok: true, status: 200, json: async () => body };
      },
    });
    const agent = new Agent({}, 'paper', join(journalDir(), 'j.jsonl'), staleReader(), baseDeps({ referenceMedianReader: divergentMedian }));
    const out = await agent.poll();
    expect(agent.state.lastSignal?.score).toBe(70);
    expect(agent.state.lastSignal?.divergenceBreached).toBe(true);
    expect(agent.state.lastSignal?.referenceSource).toBe('none');
    expect(agent.state.lastDivergenceBps).toBeGreaterThan(300);
    expect(out.action).toMatch(/R3 divergence breach/);
    expect(agent.state.positions.length).toBe(0);
    expect(agent.journal.readAll().some((e) => e.type === 'divergence' && (e as { breached: boolean }).breached)).toBe(true);
  });

  it('R2: swaps 13h old zero the TWAP component and journal the staleness', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const oldSwaps = [
      { id: 'a', timestamp: nowSec - 13 * 3600, pool: 'x', tick: -300757, amount0: 10, amount1: 1, amountUSD: 0 },
      { id: 'b', timestamp: nowSec - 13 * 3600 - 600, pool: 'x', tick: -300757, amount0: 10, amount1: 1, amountUSD: 0 },
    ];
    const agent = new Agent({}, 'paper', join(journalDir(), 'j.jsonl'), staleReader(), baseDeps({
      fetchTwap: async (_p: string, w: number) => twap(0.0868845, 0.0868845, w),
      fetchTPoolSwaps: async () => oldSwaps,
    }));
    const out = await agent.poll();
    expect(agent.state.lastSwapAgeSec).toBeGreaterThan(12 * 3600);
    expect(agent.state.lastSignal?.twapStale).toBe(true);
    expect(agent.state.lastSignal?.components.twap).toBe(0);
    expect(agent.journal.readAll().some((e) => typeof (e as { reason?: string }).reason === 'string' && ((e as { reason: string }).reason.includes('R2 staleness')))).toBe(true);
    expect(out.action).toMatch(/no trade — score/);
  });

  it('paper mode pyramids up to 3 concurrent positions, then holds', async () => {
    const agent = new Agent({}, 'paper', join(journalDir(), 'j.jsonl'), staleReader(), baseDeps());
    const out1 = await agent.poll();
    expect(out1.action).toMatch(/PAPER BUY/);
    expect(agent.state.positions.length).toBe(1);
    const out2 = await agent.poll();
    expect(out2.action).toMatch(/PAPER BUY/);
    expect(agent.state.positions.length).toBe(2);
    const out3 = await agent.poll();
    expect(out3.action).toMatch(/PAPER BUY/);
    expect(agent.state.positions.length).toBe(3);
    const out4 = await agent.poll();
    expect(out4.action).toMatch(/holding — 3 positions open \(max 3\)/);
    expect(agent.state.positions.length).toBe(3);
    // Daily cap still binds: 3 x 70 = 210 of the 300 USDT daily cap.
    expect(agent.state.deployedToday).toBeLessThanOrEqual(300);
  });
});
