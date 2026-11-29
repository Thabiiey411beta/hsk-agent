// Agent loop (integration pass, 2026-11-23): poll t-pool TWAP (observe) + RPC
// -> t-pool signal -> trend gate -> ATR/fallback sizing -> vault caps
// (tighter of on-chain vs local) -> execute (paper/live) -> journal.
// PRIMARY MARKET is the fairly-priced tWHSK/tUSDT pool 0x840fa6e4... (fee 3000).
// The old USDT/WHSK pools are SYNTHETIC (~643-928x the oracle at the
// Nov 23 check) — they are read only as a logged diagnostic (old spread),
// never priced off, never traded. (Frozen Nov 1-27; trading resumed
// Nov 28-29, verified live 2026-11-29.) Live mode: testnet only, simulation-before-
// send, ONE live trade per run, <= 10 tUSDT notional on the first live trade.
import { JsonRpcProvider, keccak256, toUtf8Bytes, type Wallet } from 'ethers';
import { ADDR, DEFAULT_CONFIG, POOLS, T_POOL, TEST_TOKENS, TESTNET_RPC, VAULTS, type AgentConfig } from './config.js';
import { fetchPools, fetchSwaps, dailySwapCounts, lastSwapAgeSec, type SwapRecord } from './subgraph.js';
import { priceToken0PerToken1, spreadBps } from './math.js';
import { scoreTPoolSignal, type TPoolSignal } from './signal.js';
import { checkDivergence } from './apro.js';
import { SupraReader, type SupraReading } from './supra.js';
import { REFERENCE_MEDIAN_SOURCE, ReferenceMedianReader, type ReferenceMedianReading } from './referenceMedian.js';
import { SUPRA, EAS } from './config.js';
import { getPoolTwap, type PoolTwap } from './observe.js';
import { sizePosition } from './sizing.js';
import { buildDailyBars, computeAtr, sizeByAtr } from './atr.js';
import { checkTrendGate, canComputeAdx, computeAdx, type TrendGateResult } from './trend.js';
import { checkRisk, newRiskState, resetDay, applyHalt } from './risk.js';
import { Journal } from './journal.js';
import { dryRunSwap, assertTestnet } from './quoter.js';
import {
  readCaps,
  readPool,
  readPoolKind,
  tighterCap,
  anchorBatch,
  registerVaultPosition,
  exitWouldTrigger,
  triggerExitIfBreached,
  type VaultCaps,
} from './vault.js';
import { executeSwap, getAllowance, assertWalletTestnet, type SwapOpts, type SwapResult } from './execution.js';
import { attestTrade, buildChain, GENESIS_HASH } from './attest.js';

/** First live trade notional cap (tUSDT) — the phase-2 brief allows ONE small
 *  live trade (<= 10 tUSDT). The cap lives here, not in user-adjustable config. */
export const FIRST_LIVE_TRADE_MAX_USDT = 10;

/**
 * Max concurrent open positions (round-1 fix, 2026-11-29). The shipped
 * agent held exactly one position at a time, so a signal arriving while
 * holding was discarded — on mainnet that threw away 2 of every 3
 * entries the gate passed (single-position replay: 12 WHSK + 11 WETH
 * trades; three-position replay: 36 + 31). Three is the most the caps
 * already allow: per-trade 10% x 3 = 30% = the daily cap, so no cap is
 * loosened and no new exposure is created beyond what the daily cap
 * already permits. Positions are same-pool / same-direction, so they
 * behave like one larger correlated exposure — max drawdown is measured
 * on the combined MTM equity curve, not per position.
 */
export const MAX_CONCURRENT_POSITIONS = 3;

export interface Position {
  id: string;
  entryPrice: number; // USDT per WHSK (tUSDT per tWHSK)
  sizeUsdt: number;
  whsk: number;
  entryTs: string;
  pool: string;
  entryScore: number;
  mode: 'paper' | 'live';
  /** Stop price actually enforced (ATR stop when available, else fixed 2%). */
  stopPrice: number;
  /** Stop distance as a fraction of entry (drives the local exit check). */
  stopFraction: number;
  /** True once the position is registered on the vault (on-chain stop). */
  vaultRegistered: boolean;
  /** Vault registerPosition tx hash, when registered. */
  vaultTxHash?: string;
  /** Live swap tx hash, when live. */
  liveTxHash?: string;
}

export interface AgentState {
  config: AgentConfig;
  /** Effective caps after the tighter-of(vault, local) rule (null until read). */
  effectiveCaps: { perTradeCap: number; dailyCap: number; stopLoss: number; maxDrawdown: number; dailyLossLimit: number } | null;
  equity: number;
  peakEquity: number;
  dailyPnl: number;
  deployedToday: number;
  positions: Position[];
  lastSignal: TPoolSignal | null;
  /** Old-pool prices — DIAGNOSTIC ONLY (never priced off, never traded). */
  lastPrices: { lowFee: number; highFee: number; ts: string } | null;
  /** Primary market state (t-pool). */
  lastTPool: { spot: number; twap24h: number; twap7d: number; frozen24h: boolean; frozen7d: boolean; ts: string } | null;
  /** Latest Supra HSK/USD reading (fresh or stale) or null if unreadable. */
  lastSupra: SupraReading | null;
  /** Latest reference-median reading (fallback only) or null if unreadable. */
  lastReferenceMedian: ReferenceMedianReading | null;
  /** Age (seconds) of the newest t-pool swap seen this poll, null when no
   *  swaps were returned (R2 staleness input; see poll §3). */
  lastSwapAgeSec: number | null;
  /** |pool spot - reference median| / median in bps this poll, null when
   *  no fresh median was available (R3 divergence input; see poll §4b). */
  lastDivergenceBps: number | null;
  lastVaultCaps: VaultCaps | null;
  lastTrendGate: TrendGateResult | null;
  lastAtr: { atr: number | null; stopPrice: number | null; fallback: boolean; dailyBars: number; reason: string } | null;
  polls: number;
  trades: number;
  liveTrades: number;
  halted: boolean;
  haltReason: string;
  /** Set only by the user via chat ("halt"). Day rollover never clears it —
   *  only "resume" does. Distinct from `halted`, which a risk halt may set. */
  userHalted: boolean;
  mode: 'paper' | 'live' | 'dry-run';
  journalPath: string;
}

/** Injection seams for tests (and for the CLI's live wallet). Production
 *  passes nothing and the live modules are used. */
export interface AgentDeps {
  provider?: JsonRpcProvider;
  fetchTwap?: (pool: string, secondsAgo: number) => Promise<PoolTwap | null>;
  fetchOldPools?: () => Promise<{ low: number; high: number } | null>;
  fetchTPoolSwaps?: () => Promise<SwapRecord[]>;
  readVaultCapsFn?: () => Promise<VaultCaps>;
  readVaultPoolKindFn?: () => Promise<number | null>;
  /** Vault pool address (tests); otherwise read live via readPool(). */
  readVaultPoolFn?: () => Promise<string | null>;
  /** Signing wallet (live mode + vault registration). Absent in pure paper. */
  wallet?: Wallet;
  executeSwapFn?: (wallet: Wallet, opts: SwapOpts) => Promise<SwapResult>;
  registerPositionFn?: (wallet: Wallet, vault: string, posId: string, entry: number, stop: number) => Promise<string>;
  exitWouldTriggerFn?: (vault: string, posId: string) => Promise<boolean>;
  triggerExitFn?: (wallet: Wallet, vault: string, posId: string) => Promise<string>;
  anchorFn?: (wallet: Wallet, vault: string, batchHash: string) => Promise<{ txHash: string; batchId: number }>;
  attestFn?: (wallet: Wallet, opts: Parameters<typeof attestTrade>[1]) => Promise<{ txHash: string; attestationUid: string }>;
  checkAllowanceFn?: (provider: JsonRpcProvider, token: string, owner: string, spender: string) => Promise<bigint>;
  /** Reference-median reader (tests); otherwise created lazily per poll. */
  referenceMedianReader?: ReferenceMedianReader;
}

export class Agent {
  state: AgentState;
  journal: Journal;
  private risk = newRiskState(DEFAULT_CONFIG.paperEquityUsdt);
  private timer: NodeJS.Timeout | null = null;
  /** Injected Supra reader (tests); otherwise created lazily per poll. */
  supraReader: SupraReader | null;
  /** Injected reference-median reader (tests); otherwise created lazily. */
  referenceMedianReader: ReferenceMedianReader | null;
  private deps: AgentDeps;
  /** Hash-chain head for journal anchoring (genesis until the first anchor). */
  private lastAnchorHash = GENESIS_HASH;

  constructor(
    config: Partial<AgentConfig> = {},
    mode: 'paper' | 'live' | 'dry-run' = 'paper',
    journalPath = 'data/journal.jsonl',
    supraReader: SupraReader | null = null,
    deps: AgentDeps = {},
  ) {
    const cfg = { ...DEFAULT_CONFIG, ...config };
    this.journal = new Journal(journalPath);
    this.risk = newRiskState(cfg.paperEquityUsdt);
    this.supraReader = supraReader;
    this.referenceMedianReader = null;
    this.deps = deps;
    this.state = {
      config: cfg,
      effectiveCaps: null,
      equity: cfg.paperEquityUsdt,
      peakEquity: cfg.paperEquityUsdt,
      dailyPnl: 0,
      deployedToday: 0,
      positions: [],
      lastSignal: null,
      lastPrices: null,
      lastTPool: null,
      lastSupra: null,
      lastReferenceMedian: null,
      lastSwapAgeSec: null,
      lastDivergenceBps: null,
      lastVaultCaps: null,
      lastTrendGate: null,
      lastAtr: null,
      polls: 0,
      trades: 0,
      liveTrades: 0,
      halted: false,
      haltReason: '',
      userHalted: false,
      mode,
      journalPath,
    };
  }

  private provider(): JsonRpcProvider {
    return this.deps.provider ?? new JsonRpcProvider(TESTNET_RPC);
  }

  /** One poll cycle. Returns a summary for the caller / UI. */
  async poll(): Promise<{ signal: TPoolSignal | null; action: string }> {
    const cfg = this.state.config;
    // --- 0. CHAIN CHECK (fail-closed, before any poll/trade path). The
    // provider is what every read and every injected swap/vault function
    // runs against — a mainnet (177) or unknown-chain provider blocks the
    // whole poll, so no injected function can ever run on the wrong chain.
    const provider = this.provider();
    try {
      await assertTestnet(provider);
    } catch (e) {
      const msg = `BLOCKED: chain check failed: ${(e as Error).message} — refusing to poll`;
      this.journal.append({ type: 'block', reason: msg });
      return { signal: null, action: msg };
    }
    // A user halt survives day rollover: only "resume" clears it.
    if (this.state.userHalted) {
      const msg = 'BLOCKED: halted by user via chat — say "resume" to restart';
      this.journal.append({ type: 'block', reason: msg });
      return { signal: null, action: msg };
    }
    const today = new Date().toISOString().slice(0, 10);
    if (today !== this.risk.day) {
      resetDay(this.risk, today);
      this.state.dailyPnl = 0;
      this.state.deployedToday = 0;
      // resetDay clears the risk halt, but a user halt is separate and stays.
      if (!this.state.userHalted) {
        this.state.halted = false;
        this.state.haltReason = '';
      }
    }
    this.state.polls++;

    // --- 1. PRIMARY MARKET: t-pool TWAPs via observe() (load-bearing read).
    // Either window returning null (revert OLD / missing data) BLOCKS the
    // poll — fail-closed. A frozen TWAP (== spot) is a fact, not an error.
    const fetchTwap = this.deps.fetchTwap ?? ((pool: string, w: number) => getPoolTwap(provider, pool, w));
    let twap24h: PoolTwap | null = null;
    let twap7d: PoolTwap | null = null;
    try {
      [twap24h, twap7d] = await Promise.all([
        fetchTwap(T_POOL.id, 24 * 3600),
        fetchTwap(T_POOL.id, 7 * 86400),
      ]);
    } catch (e) {
      const msg = `BLOCKED: t-pool TWAP read failed: ${(e as Error).message}`;
      this.journal.append({ type: 'block', reason: msg });
      return { signal: null, action: msg };
    }
    if (!twap24h || !twap7d) {
      const msg = `BLOCKED: t-pool TWAP unavailable (24h ${twap24h ? 'ok' : 'null'}, 7d ${twap7d ? 'ok' : 'null'}) — fail-closed, no signal`;
      this.journal.append({ type: 'block', reason: msg });
      return { signal: null, action: msg };
    }
    // Spot from the 24h read — the same read whose TWAP the signal scores
    // against — not the 7d read (the two slot0() calls are seconds apart and
    // could disagree on a moving market).
    const spot = twap24h.spotPrice;
    this.state.lastTPool = {
      spot,
      twap24h: twap24h.twapPrice,
      twap7d: twap7d.twapPrice,
      frozen24h: twap24h.frozen,
      frozen7d: twap7d.frozen,
      ts: new Date().toISOString(),
    };
    this.journal.append({
      type: 'twap',
      pool: T_POOL.id,
      spot,
      twap24h: twap24h.twapPrice,
      twap7d: twap7d.twapPrice,
      frozen24h: twap24h.frozen,
      frozen7d: twap7d.frozen,
    });

    // --- 2. OLD POOLS: diagnostic spread only. A failed read loses the
    // diagnostic, never blocks — nothing is priced off these pools.
    let oldSpreadBps: number | null = null;
    try {
      const fetchOld = this.deps.fetchOldPools ?? (async () => {
        const pools = await fetchPools([POOLS.lowFee.id, POOLS.highFee.id]);
        const low = pools.find((p) => p.id === POOLS.lowFee.id);
        const high = pools.find((p) => p.id === POOLS.highFee.id);
        if (!low || !high) return null;
        return { low: priceToken0PerToken1(low.sqrtPrice), high: priceToken0PerToken1(high.sqrtPrice) };
      });
      const old = await fetchOld();
      if (old) {
        this.state.lastPrices = { lowFee: old.low, highFee: old.high, ts: new Date().toISOString() };
        oldSpreadBps = spreadBps(old.low, old.high);
      }
    } catch (e) {
      this.journal.append({ type: 'block', reason: `old-pool diagnostic read failed (non-blocking): ${(e as Error).message}` });
    }

    // --- 3. T-pool swaps: volume trend + daily bars (ATR/ADX). Missing data
    // scores 0 on those components and journals why; it does NOT block the
    // poll (the load-bearing reads are observe() + Supra + vault caps).
    // Volume window is 24h/24h since 2026-11-29 (research §4.4): the
    // hourly window was dead on mainnet (68% of recent hours zero swaps).
    // R2 staleness (research §4.2) is read off the same fetch: the last
    // swap's age is the proxy for both R2 legs (newest observation age
    // is not exposed by getPoolTwap, and observations are written per
    // active block, so last-swap age is the conservative proxy).
    let volumeTrend = 1;
    let swapAgeSec: number | null = null;
    let dailyBars: ReturnType<typeof buildDailyBars> = [];
    try {
      const fetchSwapsFn = this.deps.fetchTPoolSwaps ?? (() => fetchSwaps(T_POOL.id, 1000));
      const swaps = await fetchSwapsFn();
      const nowSec = Math.floor(Date.now() / 1000);
      const { lastDay, prevDay } = dailySwapCounts(swaps, nowSec);
      volumeTrend = prevDay > 0 ? lastDay / prevDay : lastDay > 0 ? 1.5 : 1;
      swapAgeSec = lastSwapAgeSec(swaps, nowSec);
      this.state.lastSwapAgeSec = swapAgeSec;
      dailyBars = buildDailyBars(
        swaps.map((s) => ({
          t: s.timestamp,
          // t-pool token order: token0 = tWHSK (18 dec), token1 = tUSDT (6 dec).
          price: Math.pow(1.0001, s.tick) * Math.pow(10, 18 - 6),
        })),
      );
      if (swaps.length === 0 || lastDay === 0) {
        this.journal.append({
          type: 'block',
          reason: `t-pool volume: no swaps in the last 24h (last swap ${swaps.length ? new Date(Math.max(...swaps.map((s) => s.timestamp)) * 1000).toISOString() : 'never seen'}) — volume component scored 0`,
        });
      }
      if (swapAgeSec !== null && swapAgeSec > 12 * 3600) {
        this.journal.append({
          type: 'block',
          reason: `R2 staleness: last t-pool swap ${Math.round(swapAgeSec / 3600)}h ago (>12h) — TWAP component scored 0 this poll`,
        });
      }
    } catch (e) {
      this.journal.append({ type: 'block', reason: `t-pool swap history fetch failed: ${(e as Error).message} — volume/ATR scored 0` });
    }

    // --- 3b. ADX(14) is computed ONCE here, from the same daily bars the
    // ATR sizing uses — the signal needs it BEFORE scoring (it selects
    // the regime: momentum at >= 25, mean reversion below) and the trend
    // gate needs it again at §8. With fewer than 28 bars it is null and
    // the regime defaults to mean reversion; the skip is journaled at §8,
    // never faked.
    const adx = canComputeAdx(dailyBars.length) ? computeAdx(dailyBars) : null;

    // --- 4. Supra Push Oracle reference (HSK/USD, pair 517) — FRESH only.
    let supraPrice = 0;
    let supraStatus: 'fresh' | 'stale' | 'missing' = 'missing';
    try {
      if (!this.supraReader) {
        this.supraReader = new SupraReader(provider, { maxAgeSec: cfg.supraMaxAgeSec });
      }
      const reading = await this.supraReader.readPair(SUPRA.pairHskUsd);
      this.state.lastSupra = reading;
      if (reading) {
        supraStatus = reading.fresh ? 'fresh' : 'stale';
        if (reading.fresh) supraPrice = reading.price;
        this.journal.append({
          type: 'supra',
          pair: reading.pair,
          price: reading.price,
          decimals: reading.decimals,
          ageSec: Math.round(reading.ageSec),
          fresh: reading.fresh,
          status: supraStatus,
        });
      } else {
        this.journal.append({ type: 'supra', pair: SUPRA.pairHskUsd, status: 'missing', reason: 'getSvalue failed or returned an invalid reading — reference treated as missing' });
      }
    } catch (e) {
      this.journal.append({ type: 'supra', pair: SUPRA.pairHskUsd, status: 'missing', reason: `Supra read error: ${(e as Error).message} — reference treated as missing` });
    }

    // --- 4b. Reference median (NOT an oracle) — FALLBACK ONLY, fetched
    // only while Supra is stale. A fresh Supra always wins and the median
    // is not even fetched. The median fills the reference slot at a capped
    // 14 pts (see src/signal.ts); stale/missing scores 0, fail-closed.
    let referenceMedianPrice = 0;
    let referenceMedianStatus: 'fresh' | 'stale' | 'missing' = 'missing';
    if (supraStatus === 'fresh') {
      this.journal.append({
        type: 'reference-median',
        source: REFERENCE_MEDIAN_SOURCE,
        status: 'skipped',
        reason: 'Supra fresh — fallback not fetched (on-chain oracle always wins)',
      });
    } else {
      try {
        const reader =
          this.deps.referenceMedianReader ??
          (this.referenceMedianReader ??= new ReferenceMedianReader());
        const reading = await reader.read();
        this.state.lastReferenceMedian = reading;
        if (reading) {
          referenceMedianStatus = reading.fresh ? 'fresh' : 'stale';
          if (reading.fresh) referenceMedianPrice = reading.price;
          this.journal.append({
            type: 'reference-median',
            source: REFERENCE_MEDIAN_SOURCE,
            price: reading.price,
            sources: reading.sources,
            spreadPct: reading.spreadPct,
            ageSec: Math.round(reading.ageSec),
            fresh: reading.fresh,
            fromCache: reading.fromCache,
            status: referenceMedianStatus,
          });
        } else {
          this.journal.append({
            type: 'reference-median',
            source: REFERENCE_MEDIAN_SOURCE,
            status: 'missing',
            reason: 'fewer than 3 venues fresh, spread >2%, or cache expired — reference treated as missing',
          });
        }
      } catch (e) {
        this.journal.append({
          type: 'reference-median',
          source: REFERENCE_MEDIAN_SOURCE,
          status: 'missing',
          reason: `reference-median read error: ${(e as Error).message} — reference treated as missing`,
        });
      }
    }

    // --- 5. Signal (t-pool): supra 30 (+ capped reference-median 14 as
    // fallback) + TWAP(24h) 45 + volume 25.
    // R2 staleness (research §4.2): a last swap >12h old zeroes the TWAP
    // component (twapStale); the observation-age leg is proxied by the
    // last-swap age (see §3). R3 divergence (research §4.2): when a fresh
    // reference median is available, |spot - median| / median > 3%
    // zeroes the reference component AND blocks new entries below.
    const twapStale = swapAgeSec !== null && swapAgeSec > 12 * 3600;
    let divergenceBreached = false;
    if (referenceMedianStatus === 'fresh' && referenceMedianPrice > 0) {
      const div = checkDivergence(spot, referenceMedianPrice);
      this.state.lastDivergenceBps = div.divergenceBps;
      divergenceBreached = div.breached;
      this.journal.append({
        type: 'divergence',
        poolSpot: spot,
        median: referenceMedianPrice,
        divergenceBps: Math.round(div.divergenceBps),
        breached: div.breached,
      });
    } else {
      this.state.lastDivergenceBps = null;
    }
    const signal = scoreTPoolSignal({
      price: spot,
      twap24h: twap24h.twapPrice,
      twap7d: twap7d.twapPrice,
      volumeTrend,
      supraPrice,
      supraStatus,
      referenceMedianPrice,
      referenceMedianStatus,
      oldSpreadBps,
      twapStale,
      divergenceBreached,
      adx,
    });
    this.state.lastSignal = signal;
    this.journal.append({ type: 'signal', score: signal.score, direction: signal.direction, components: signal.components, reasons: signal.reasons, referenceSource: signal.referenceSource, prices: { tPool: spot, twap24h: twap24h.twapPrice, twap7d: twap7d.twapPrice }, spreadDiagnosticBps: signal.spreadDiagnosticBps });

    // --- 6. VAULT CAPS (v3): read every poll, enforce the TIGHTER of
    // on-chain vs local. A failed read BLOCKS trading this poll (fail-closed).
    // Also verify the vault points at the t-pool with the matching kind —
    // a kind mismatch would make the on-chain stop silently never fire, and
    // a pool mismatch (right kind, wrong pool) would make it watch the
    // wrong market. Both block trading; an unreadable pool blocks too.
    let vaultCaps: VaultCaps;
    try {
      vaultCaps = this.deps.readVaultCapsFn
        ? await this.deps.readVaultCapsFn()
        : await readCaps(provider, VAULTS.v3);
      this.state.lastVaultCaps = vaultCaps;
      const kind = this.deps.readVaultPoolKindFn
        ? await this.deps.readVaultPoolKindFn()
        : await readPoolKind(provider, VAULTS.v3);
      if (kind !== 1) {
        const msg = `BLOCKED: RiskVault v3 poolKind is ${kind} (expected 1 = tWHSK/tUSDT) — on-chain stop would misprice, refusing to trade`;
        this.journal.append({ type: 'vault', reason: msg, caps: vaultCaps });
        return { signal, action: msg };
      }
      const pool = this.deps.readVaultPoolFn
        ? await this.deps.readVaultPoolFn()
        : await readPool(provider, VAULTS.v3);
      if (!pool || pool.toLowerCase() !== T_POOL.id.toLowerCase()) {
        const msg = `BLOCKED: RiskVault v3 pool is ${pool ?? 'unreadable'} (expected ${T_POOL.id} = tWHSK/tUSDT) — on-chain stop would watch the wrong market, refusing to trade`;
        this.journal.append({ type: 'vault', reason: msg, caps: vaultCaps, poolKind: kind });
        return { signal, action: msg };
      }
      this.journal.append({ type: 'vault', caps: vaultCaps, poolKind: kind, pool, vault: VAULTS.v3 });
    } catch (e) {
      const msg = `BLOCKED: vault caps read failed: ${(e as Error).message} — fail-closed, no trading this poll`;
      this.journal.append({ type: 'block', reason: msg });
      return { signal, action: msg };
    }
    if (vaultCaps.halted) {
      const msg = 'BLOCKED: RiskVault v3 is halted on-chain';
      this.journal.append({ type: 'block', reason: msg });
      return { signal, action: msg };
    }
    const effective = {
      perTradeCap: tighterCap(vaultCaps.perTradeCapBps, cfg.perTradeCap),
      dailyCap: tighterCap(vaultCaps.dailyCapBps, cfg.dailyCap),
      stopLoss: tighterCap(vaultCaps.stopLossBps, cfg.stopLoss),
      maxDrawdown: tighterCap(vaultCaps.maxDrawdownBps, cfg.maxDrawdown),
      dailyLossLimit: tighterCap(vaultCaps.dailyLossLimitBps, cfg.dailyLossLimit),
    };
    this.state.effectiveCaps = effective;

    // --- 7. Manage open positions first (vault stop view-check + local stop).
    await this.managePositions(spot);

    // Retry vault registration for open positions that missed it (paper or live).
    await this.retryVaultRegistrations();

    if (this.state.positions.length >= MAX_CONCURRENT_POSITIONS) {
      return { signal, action: `holding — ${this.state.positions.length} positions open (max ${MAX_CONCURRENT_POSITIONS}), no new entry` };
    }
    // Live mode keeps the ONE-trade-per-run rule regardless of the paper
    // max: a live run never pyramids — the liveTrades check below is the
    // backstop, this return keeps the action message honest.
    if (this.state.mode === 'live' && this.state.positions.length > 0) {
      return { signal, action: 'holding — position open, no new entry' };
    }
    if (signal.score < cfg.minScore) {
      this.journal.append({ type: 'decision', action: 'no-trade', reason: `score ${signal.score} < threshold ${cfg.minScore}`, score: signal.score });
      return { signal, action: `no trade — score ${signal.score} < ${cfg.minScore}` };
    }

    // --- 7b. R2 / R3 entry blocks (research §4.2). R3: a divergence
    // breach means the pool disagrees with a median that itself already
    // agreed internally — no new entries until agreement returns. R2:
    // a last swap >24h old (or no swaps at all, so the age is unknown)
    // blocks the gate — the TWAP cannot be trusted that stale. These sit
    // AFTER the score check so a sub-threshold poll reports the score,
    // not the block. Open positions are still managed (exits) above.
    if (signal.divergenceBreached) {
      const msg = `no trade — R3 divergence breach: |pool - reference median| / median > 3% (${this.state.lastDivergenceBps?.toFixed(0)} bps) — reference scored 0, no new entries until agreement returns`;
      this.journal.append({ type: 'decision', action: 'no-trade', reason: msg, score: signal.score });
      return { signal, action: msg };
    }
    if (swapAgeSec === null || swapAgeSec > 24 * 3600) {
      const msg =
        swapAgeSec === null
          ? 'no trade — R2 staleness: no t-pool swaps on record, last-swap age unknown — gate blocked, fail-closed'
          : `no trade — R2 staleness: last t-pool swap ${Math.round(swapAgeSec / 3600)}h ago (>24h) — gate blocked, fail-closed`;
      this.journal.append({ type: 'decision', action: 'no-trade', reason: msg, score: signal.score });
      return { signal, action: msg };
    }

    // --- 8. TREND GATE (hard, before any long entry — not a user toggle).
    // ADX was computed at §3b from the daily bars; in mean-reversion mode
    // it vetoes at >= 25, in momentum mode it is the regime selector and
    // is not applied as a veto (the TWAP legs still gate).
    const adxAvailable = adx !== null;
    const gate = checkTrendGate({ price: spot, twap24h: twap24h.twapPrice, twap7d: twap7d.twapPrice, adx, mode: signal.mode });
    this.state.lastTrendGate = gate;
    this.journal.append({ type: 'trend-gate', pass: gate.pass, reasons: gate.reasons, adxAvailable, dailyBars: dailyBars.length });
    if (!gate.pass) {
      this.journal.append({ type: 'decision', action: 'no-trade', reason: `trend gate failed: ${gate.reasons.join('; ')}`, score: signal.score });
      return { signal, action: `no trade — trend gate failed: ${gate.reasons.join('; ')}` };
    }

    // --- 9. SIZING: ATR when computable (1% risk, stop = 2x ATR), else the
    // fixed 2% stop + cap sizing. Final size is the smaller of the ATR size
    // and the score-scaled cap size. Live mode additionally caps at 10 tUSDT.
    const atr = computeAtr(dailyBars);
    let sizeUsdt = 0;
    let stopPrice = spot * (1 - effective.stopLoss);
    let stopFraction = effective.stopLoss;
    let atrUsed = false;
    if (atr !== null) {
      const a = sizeByAtr({
        equity: this.state.equity,
        entryPrice: spot,
        atr,
        perTradeCap: effective.perTradeCap,
        dailyCap: effective.dailyCap,
        deployedToday: this.state.deployedToday,
      });
      if (!a.blocked) {
        atrUsed = true;
        stopPrice = a.stopPrice;
        stopFraction = a.stopFraction;
        sizeUsdt = a.sizeUsdt;
      }
    }
    const capSizing = sizePosition({
      equity: this.state.equity,
      signalScore: signal.score,
      perTradeCap: effective.perTradeCap,
      dailyCap: effective.dailyCap,
      deployedToday: this.state.deployedToday,
      riskAppetite: cfg.riskAppetite,
      minScore: cfg.minScore,
    });
    if (capSizing.blocked) {
      this.journal.append({ type: 'block', reason: `sizing blocked: ${capSizing.reason}` });
      return { signal, action: `blocked — ${capSizing.reason}` };
    }
    sizeUsdt = sizeUsdt > 0 ? Math.min(sizeUsdt, capSizing.sizeUsdt) : capSizing.sizeUsdt;
    this.state.lastAtr = {
      atr,
      stopPrice: atrUsed ? stopPrice : null,
      fallback: !atrUsed,
      dailyBars: dailyBars.length,
      reason: atrUsed
        ? `ATR(14) ${atr!.toFixed(6)} from ${dailyBars.length} daily bars — stop 2x ATR = ${(stopFraction * 100).toFixed(2)}%`
        : `ATR unavailable (only ${dailyBars.length} daily bars, need 15) — fell back to fixed ${(effective.stopLoss * 100).toFixed(1)}% stop + cap sizing`,
    };
    this.journal.append({ type: 'atr', atr, atrUsed, sizeUsdt, stopPrice, stopFraction, dailyBars: dailyBars.length, reason: this.state.lastAtr.reason });

    const riskGate = checkRisk(
      this.risk,
      { dailyLossLimit: effective.dailyLossLimit, maxDrawdown: effective.maxDrawdown, stopLoss: effective.stopLoss },
      { dataOk: true, today },
    );
    if (!riskGate.pass) {
      this.journal.append({ type: 'block', reason: riskGate.reasons.join('; ') });
      return { signal, action: `blocked — ${riskGate.reasons.join('; ')}` };
    }

    // --- 10. EXECUTE.
    const whsk = sizeUsdt / spot;
    if (this.state.mode === 'paper') {
      const pos = this.openPosition({ entryPrice: spot, sizeUsdt, whsk, pool: T_POOL.label, entryScore: signal.score, mode: 'paper', stopPrice, stopFraction });
      this.journal.append({ type: 'fill', mode: 'paper', sizeUsdt, whsk, entryPrice: spot, pool: T_POOL.label, score: signal.score, stopPrice, stopFraction, sizingReason: capSizing.reason, atrUsed });
      await this.registerPositionOnVault(pos);
      return { signal, action: `PAPER BUY ${whsk.toFixed(4)} tWHSK for ${sizeUsdt} tUSDT @ ${spot.toFixed(6)} (${T_POOL.label}), stop ${stopPrice.toFixed(6)}` };
    }

    // Live / dry-run: one live trade per run, <= 10 tUSDT, wallet required.
    if (this.state.mode === 'live' && this.state.liveTrades >= 1) {
      const msg = 'blocked — one live trade per run already executed';
      this.journal.append({ type: 'block', reason: msg });
      return { signal, action: msg };
    }
    const wallet = this.deps.wallet;
    if (!wallet) {
      const msg = 'blocked — live mode requires a signing wallet (none injected)';
      this.journal.append({ type: 'block', reason: msg });
      return { signal, action: msg };
    }
    const liveSizeUsdt = this.state.mode === 'live' ? Math.min(sizeUsdt, FIRST_LIVE_TRADE_MAX_USDT) : sizeUsdt;
    const amountIn = BigInt(Math.floor(liveSizeUsdt * 1e6)); // tUSDT has 6 decimals
    try {
      const checkAllowance = this.deps.checkAllowanceFn ?? getAllowance;
      const allowance = await checkAllowance(provider, TEST_TOKENS.tUsdt, wallet.address, ADDR.router);
      if (allowance < amountIn) {
        const msg = `blocked — tUSDT allowance ${allowance} < needed ${amountIn} (approve the router first; the agent never auto-approves inside the poll loop)`;
        this.journal.append({ type: 'block', reason: msg });
        return { signal, action: msg };
      }
      if (this.state.mode === 'dry-run') {
        const quote = await dryRunSwap(provider, {
          tokenIn: TEST_TOKENS.tUsdt,
          tokenOut: TEST_TOKENS.tWhsk,
          amountIn,
          fee: T_POOL.fee,
          from: wallet.address,
          slippageBps: cfg.slippageBps,
        });
        this.journal.append({ type: 'dry-run', mode: 'dry-run', quoteOut: quote.quote.amountOut.toString(), sizeUsdt: liveSizeUsdt, pool: T_POOL.label, simulationError: quote.simulationError });
        return { signal, action: `DRY-RUN quote OK: ${liveSizeUsdt} tUSDT -> ${quote.quote.amountOut.toString()} tWHSK units — no tx sent` };
      }
      // LIVE: simulation-before-send inside executeSwap; refuses on revert
      // or simulated-out < minimum. This is the ONE live trade this run.
      // The wallet's own chain is checked first: an injected executeSwapFn
      // must never run on a non-testnet wallet (the real executeSwap checks
      // too, but an injected seam must not be able to bypass it).
      await assertWalletTestnet(wallet);
      const exec = this.deps.executeSwapFn ?? executeSwap;
      const result = await exec(wallet, {
        tokenIn: TEST_TOKENS.tUsdt,
        tokenOut: TEST_TOKENS.tWhsk,
        fee: T_POOL.fee,
        amountIn,
        slippageBps: cfg.slippageBps,
      });
      const filledWhsk = Number(result.simulatedAmountOut) / 1e18;
      const fillPrice = liveSizeUsdt / filledWhsk;
      this.state.liveTrades++;
      const pos = this.openPosition({
        entryPrice: fillPrice,
        sizeUsdt: liveSizeUsdt,
        whsk: filledWhsk,
        pool: T_POOL.label,
        entryScore: signal.score,
        mode: 'live',
        stopPrice: fillPrice * (1 - stopFraction),
        stopFraction,
        liveTxHash: result.txHash,
      });
      this.journal.append({
        type: 'live-fill',
        mode: 'live',
        txHash: result.txHash,
        sizeUsdt: liveSizeUsdt,
        whsk: filledWhsk,
        entryPrice: fillPrice,
        quotedOut: result.quotedAmountOut.toString(),
        simulatedOut: result.simulatedAmountOut.toString(),
        pool: T_POOL.label,
        score: signal.score,
        stopPrice: pos.stopPrice,
      });
      await this.registerPositionOnVault(pos);
      await this.anchorAndAttest(pos, result.txHash);
      return { signal, action: `LIVE BUY ${filledWhsk.toFixed(4)} tWHSK for ${liveSizeUsdt} tUSDT @ ${fillPrice.toFixed(6)} (tx ${result.txHash})` };
    } catch (e) {
      const msg = `live execution failed: ${(e as Error).message}`;
      this.journal.append({ type: 'block', reason: msg });
      return { signal, action: msg };
    }
  }

  /** Register an open position on RiskVault v3 (on-chain stop). Best-effort
   *  for paper fills (a failed registration is journaled, the paper fill
   *  stands — the vault is verifiability, not the fill itself). Requires a
   *  signing wallet; without one the skip is journaled, not hidden. */
  private async registerPositionOnVault(pos: Position): Promise<void> {
    if (pos.vaultRegistered) return;
    const wallet = this.deps.wallet;
    if (!wallet) {
      this.journal.append({ type: 'register', positionId: pos.id, status: 'skipped', reason: 'no signing wallet in this mode — on-chain stop not registered' });
      return;
    }
    try {
      // Wallet-chain check first: an injected registerPositionFn must not
      // run on a non-testnet wallet (the real registerVaultPosition checks
      // too, but the seam must not bypass it).
      await assertWalletTestnet(wallet);
      const register = this.deps.registerPositionFn ?? registerVaultPosition;
      const txHash = await register(wallet, VAULTS.v3, pos.id, pos.entryPrice, pos.stopPrice);
      pos.vaultRegistered = true;
      pos.vaultTxHash = txHash;
      this.journal.append({ type: 'register', positionId: pos.id, status: 'registered', txHash, entryPrice: pos.entryPrice, stopPrice: pos.stopPrice, vault: VAULTS.v3 });
    } catch (e) {
      this.journal.append({ type: 'register', positionId: pos.id, status: 'failed', reason: (e as Error).message });
    }
  }

  /** Retry vault registration for open positions that missed it. */
  private async retryVaultRegistrations(): Promise<void> {
    for (const pos of this.state.positions) {
      if (!pos.vaultRegistered) await this.registerPositionOnVault(pos);
    }
  }

  /** Anchor the journal batch hash on the vault + attest the trade via EAS.
   *  ONLY after a real on-chain swap — paper fills never reach this. */
  private async anchorAndAttest(pos: Position, swapTxHash: string): Promise<void> {
    const wallet = this.deps.wallet;
    if (!wallet) return;
    try {
      // Wallet-chain check first (same reason as registerPositionOnVault).
      await assertWalletTestnet(wallet);
      const fillEntries = this.journal.readAll().filter((e) => e.type === 'live-fill' || e.type === 'signal');
      const chain = buildChain(fillEntries.map((e) => JSON.stringify(e)));
      const headHash = chain.length ? chain[chain.length - 1].hash : this.lastAnchorHash;
      const anchor = this.deps.anchorFn ?? anchorBatch;
      const { txHash, batchId } = await anchor(wallet, VAULTS.v3, headHash);
      this.lastAnchorHash = headHash;
      this.journal.append({ type: 'anchor', batchId, batchHash: headHash, txHash, vault: VAULTS.v3 });
      const attest = this.deps.attestFn ?? attestTrade;
      const { txHash: attestTx, attestationUid } = await attest(wallet, {
        // bytes32 proposalId: keccak of the agent position id (the id itself
        // is not hex — hashing it keeps the schema's bytes32 type honest).
        proposalId: keccak256(toUtf8Bytes(pos.id)),
        rationaleHash: headHash,
        txHash: swapTxHash,
        notionalUsd: BigInt(Math.floor(pos.sizeUsdt * 1e6)), // tUSDT smallest units
        exitPath: false,
        engine: 'hsk-verifiable-agent',
        origin: 'live-testnet',
      });
      this.journal.append({ type: 'attestation', attestationUid, txHash: attestTx, schemaUid: EAS.flowSchemaUid, positionId: pos.id, swapTxHash });
    } catch (e) {
      this.journal.append({ type: 'error', reason: `anchor/attest failed after live fill (trade stands, verifiability incomplete): ${(e as Error).message}` });
    }
  }

  private openPosition(p: Omit<Position, 'id' | 'entryTs' | 'vaultRegistered'>): Position {
    const pos: Position = { ...p, id: `pos-${Date.now()}`, entryTs: new Date().toISOString(), vaultRegistered: false };
    this.state.positions.push(pos);
    this.state.deployedToday += p.sizeUsdt;
    this.risk.deployedToday += p.sizeUsdt;
    this.state.trades++;
    return pos;
  }

  private async managePositions(currentPrice: number): Promise<void> {
    const cfg = this.state.config;
    const effective = this.state.effectiveCaps;
    const stopLoss = effective?.stopLoss ?? cfg.stopLoss;
    for (const pos of [...this.state.positions]) {
      // Vault stop first (view path): only send exitIfBreached when the stop
      // is actually breached, to avoid wasting gas on reverting calls.
      if (this.deps.wallet) {
        try {
          // Wallet-chain check first: an injected exit/trigger seam must
          // not run on a non-testnet wallet. A failure here is caught
          // below and the local stop is still enforced.
          await assertWalletTestnet(this.deps.wallet);
          const wouldTrigger = this.deps.exitWouldTriggerFn
            ? await this.deps.exitWouldTriggerFn(VAULTS.v3, pos.id)
            : await exitWouldTrigger(this.provider(), VAULTS.v3, pos.id);
          if (wouldTrigger) {
            const trigger = this.deps.triggerExitFn ?? triggerExitIfBreached;
            const txHash = await trigger(this.deps.wallet, VAULTS.v3, pos.id);
            this.journal.append({ type: 'exit', positionId: pos.id, reason: 'vault-stop-triggered', vaultTxHash: txHash, exitPrice: currentPrice });
            this.closePosition(pos, currentPrice, 'vault-stop-triggered');
            continue;
          }
        } catch (e) {
          this.journal.append({ type: 'error', reason: `vault stop check failed for ${pos.id}: ${(e as Error).message} — local stop still enforced` });
        }
      }
      const pnlPct = (currentPrice - pos.entryPrice) / pos.entryPrice;
      const gate = checkRisk(
        this.risk,
        { dailyLossLimit: effective?.dailyLossLimit ?? cfg.dailyLossLimit, maxDrawdown: effective?.maxDrawdown ?? cfg.maxDrawdown, stopLoss },
        { dataOk: true, positionPnlPct: pnlPct, today: this.risk.day },
      );
      const reverted = this.state.lastSignal !== null && this.state.lastSignal.score < cfg.minScore;
      if (pnlPct <= -pos.stopFraction || reverted) {
        const reason = pnlPct <= -pos.stopFraction ? 'stop-loss' : 'signal reverted below threshold';
        this.closePosition(pos, currentPrice, reason);
        if (!gate.pass && gate.reasons.some((r) => r.includes('drawdown') || r.includes('daily loss'))) {
          applyHalt(this.risk, gate.reasons.join('; '));
          this.state.halted = true;
          this.state.haltReason = gate.reasons.join('; ');
          this.journal.append({ type: 'halt', reason: this.state.haltReason });
        }
      }
    }
  }

  private closePosition(pos: Position, currentPrice: number, reason: string): void {
    const pnlPct = (currentPrice - pos.entryPrice) / pos.entryPrice;
    const pnl = pos.sizeUsdt * pnlPct;
    this.state.equity += pnl;
    this.state.dailyPnl += pnl;
    this.risk.equity = this.state.equity;
    this.risk.dailyPnl = this.state.dailyPnl;
    this.risk.peakEquity = Math.max(this.risk.peakEquity, this.state.equity);
    this.state.positions = this.state.positions.filter((x) => x.id !== pos.id);
    this.journal.append({ type: 'exit', positionId: pos.id, exitPrice: currentPrice, pnlUsdt: Math.round(pnl * 100) / 100, pnlPct: Math.round(pnlPct * 10000) / 100, reason });
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.poll().catch((e) => this.journal.append({ type: 'error', reason: (e as Error).message }));
    }, this.state.config.pollSeconds * 1000);
    void this.poll();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Live dry-run helper exposed to the CLI (quote -> build -> simulate, no send).
   *  Primary market: tUSDT -> tWHSK on the t-pool (fee 3000, 6-dec tUSDT). */
  static async dryRun(amountUsdt: number, from: string): Promise<unknown> {
    const provider = new JsonRpcProvider(TESTNET_RPC);
    const amountIn = BigInt(Math.floor(amountUsdt * 1e6));
    return dryRunSwap(provider, {
      tokenIn: TEST_TOKENS.tUsdt,
      tokenOut: TEST_TOKENS.tWhsk,
      amountIn,
      fee: T_POOL.fee,
      from,
      slippageBps: 50,
    });
  }
}
