// APRO oracle reader — mainnet HSK/USD corroborating reference.
// Mainnet: 0x86CE42c1b714149Dc3A7b17169EF67b5F78A224b (chain 177).
// Verified live 2026-11-29 14:40 SAST: latestRoundData() -> $0.08003592
// (8dp), last push 4.92h old, -0.22% vs the reference median. Accurate
// price, but the push cadence breaches its documented 1h heartbeat — so
// this reader uses a 6h freshness rule (APRO_MAX_AGE_SEC), NOT 1h: a 1h
// rule would reject good data. It is a CORROBORATING reference only:
// it never fills the signal's reference slot on its own in the live
// agent (precedence APRO -> median -> Supra is a REPLAY design; the live
// agent never talks to mainnet — see src/config.ts — so this module is
// used by the mainnet replay only, never wired into Agent.poll()).
//
// Interface: latestRoundData() -> (roundId, answer, startedAt, updatedAt,
// answeredInRound); decimals() -> 8. HSK ~ WHSK 1:1, USD ~ USDT 1:1, so
// HSK/USD is directly comparable to the pool price (documented
// approximation, same as Supra).
//
// Divergence check (research R3): |poolSpot - median| / median > 3%
// breaches. The check is against the reference MEDIAN, not against APRO
// itself — the pool cannot validate itself, and neither can a single
// oracle. checkDivergence() is the pure helper the replay (and any
// future live wiring) uses; a breach zeroes the reference component and
// blocks new entries.
//
// Read-only: eth_call only, never sends a transaction.
import { Contract, type JsonRpcProvider } from 'ethers';

export const APRO_MAINNET_HSK_USD = '0x86CE42c1b714149Dc3A7b17169EF67b5F78A224b';
/** Documented heartbeat is 1h, but the live feed was 4.92h old while still
 *  accurate (-0.22% vs median) on 2026-11-29 — a 1h rule would reject good
 *  data. 6h matches Supra's documented cadence and the observed push
 *  pattern. Monitor pushes over days: if they stop for >24h, APRO drops
 *  out of precedence until it resumes. */
export const APRO_MAX_AGE_SEC = 6 * 3600;
/** R3 divergence threshold (bps): pool spot vs reference median. Grounded
 *  in the 2026-11-29 cross-checks (pool-vs-median -0.29%, APRO-vs-median
 *  -0.22%, venue spread 1.25%): 3% is ~2.4x the observed venue spread. */
export const APRO_DIVERGENCE_MAX_BPS = 300;

export const APRO_ABI = [
  'function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)',
  'function decimals() view returns (uint8)',
] as const;

export interface AproReading {
  /** Human-unit price, e.g. USD per HSK (answer / 10^decimals). */
  price: number;
  decimals: number;
  /** Feed timestamp (updatedAt), seconds since epoch. */
  timestampSec: number;
  /** Seconds between the feed timestamp and the read. */
  ageSec: number;
  /** ageSec <= maxAgeSec at read time. */
  fresh: boolean;
  /** Raw round id reported by the feed (opaque; kept for audit). */
  roundId: string;
}

/** Minimal contract surface the reader needs — lets tests inject a fake. */
export interface AproContractLike {
  latestRoundData(): Promise<{
    roundId: bigint;
    answer: bigint;
    startedAt: bigint;
    updatedAt: bigint;
    answeredInRound: bigint;
  }>;
  decimals(): Promise<number>;
}

export interface AproReaderOptions {
  /** Oracle contract address (default: mainnet HSK/USD). */
  address?: string;
  /** Max age in seconds for a reading to count as fresh (default 6h). */
  maxAgeSec?: number;
  /** Injected contract (tests) — skips creating a live ethers Contract. */
  contract?: AproContractLike;
  /** Clock override (tests). */
  nowMs?: () => number;
}

export class AproReader {
  readonly address: string;
  readonly maxAgeSec: number;
  private contract: AproContractLike;
  private nowMs: () => number;

  constructor(provider: JsonRpcProvider | null, opts: AproReaderOptions = {}) {
    this.address = opts.address ?? APRO_MAINNET_HSK_USD;
    this.maxAgeSec = opts.maxAgeSec ?? APRO_MAX_AGE_SEC;
    this.nowMs = opts.nowMs ?? Date.now;
    this.contract =
      opts.contract ??
      (new Contract(this.address, APRO_ABI, provider!) as unknown as AproContractLike);
  }

  /**
   * Read the latest round. Returns the reading (with fresh=false when
   * stale) or null on ANY failure: revert, bad decode, zero/negative
   * price, implausible timestamp. Callers must check `fresh` — a stale
   * reading is a missing reference, never a score.
   */
  async readPrice(): Promise<AproReading | null> {
    let raw;
    let decimals: number;
    try {
      [raw, decimals] = await Promise.all([
        this.contract.latestRoundData(),
        this.contract.decimals(),
      ]);
    } catch {
      return null; // revert / RPC failure -> missing reference, fail-closed
    }
    try {
      const dec = Number(decimals);
      const updatedSec = Number(raw.updatedAt);
      const now = this.nowMs();
      if (!Number.isFinite(dec) || dec < 0 || dec > 30) return null;
      if (raw.answer <= 0n) return null; // zero/negative price -> missing
      if (!Number.isFinite(updatedSec) || updatedSec <= 0) return null;
      if (updatedSec * 1000 > now + 300_000) return null; // >5 min in the future: implausible
      const price = Number(raw.answer) / 10 ** dec;
      if (!Number.isFinite(price) || price <= 0) return null;
      const ageSec = Math.max(0, now / 1000 - updatedSec);
      return {
        price,
        decimals: dec,
        timestampSec: updatedSec,
        ageSec,
        fresh: ageSec <= this.maxAgeSec,
        roundId: raw.roundId.toString(),
      };
    } catch {
      return null; // bad decode -> missing reference
    }
  }
}

/**
 * R3 divergence check (pure): pool spot vs the reference median (NOT an
 * oracle). Returns the divergence in bps and whether it breaches the 3%
 * rule. A breach zeroes the reference component and blocks new entries —
 * it never auto-switches to the divergent source, and the pool TWAP never
 * overrides it (the pool cannot validate itself).
 */
export function checkDivergence(
  poolPrice: number,
  medianPrice: number,
  maxBps: number = APRO_DIVERGENCE_MAX_BPS,
): { divergenceBps: number; breached: boolean } {
  if (!(poolPrice > 0) || !(medianPrice > 0)) return { divergenceBps: 0, breached: false };
  const divergenceBps = (Math.abs(poolPrice - medianPrice) / medianPrice) * 10_000;
  return { divergenceBps, breached: divergenceBps > maxBps };
}
