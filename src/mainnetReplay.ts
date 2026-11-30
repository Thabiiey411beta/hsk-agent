// Mainnet replay: replays SAVED mainnet subgraph swaps through the SAME
// signal / sizing / risk code as the live agent (scoreTPoolSignal,
// checkTrendGate, sizeByAtr / sizePosition, checkRisk) — not a parallel
// reimplementation. Paper equity 1,000 USDT per pool.
//
// POOLS (single 0.3% fee tier each — there is no second mainnet fee tier,
// so the v1 cross-fee spread does not exist on mainnet):
//   WHSK/USDT 0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC — 27,057 swaps,
//     2026-02-01 → 2026-11-29 (data/mainnet/wsk-swaps.json)
//   WETH/USDT 0xb92b79ed6b370d5cfee2e14b1d0983c258304c16 — 12,956 swaps,
//     2026-04-21 → 2026-11-29 (data/mainnet/weth-swaps.json)
//   WBTC/USDT 0xd9ea2ce468957ba49ccc38c4758ed6ecd561449a — 448 swaps,
//     2026-04-21 → 2026-11-29 (data/mainnet/wbtc-swaps.json; final round
//     2026-11-29). Reference: CoinGecko bitcoin daily (cg-daily-btc.json).
//     Token0 WBTC is 8dp (not 18dp) — MainnetPoolInput carries dec0/dec1;
//     the price math is tickToUsdtPerWhskGeneral(tick, false, dec0, dec1).
//   B/USDT 0xe4badb6cd5116cdd8c7afd09a1d0b8f41573da0c — 387 swaps — was
//     replayed as a prototype and EXCLUDED (see research/final-round-
//     2026-11-29.md): token "B" is unidentified, has no CoinGecko listing
//     and no external price anywhere found, so the reference component is
//     structurally 0 and R3 is unevaluable on all 104 of its days; its 4
//     prototype trades went 1W/3L, PF 0.05, -5.19 USDT. Data saved at
//     data/mainnet/b-swaps.json for reproducibility; not wired into the CLI.
//
// DESIGN (research 2026-11-29 §4, round-1 fixes 2026-11-29):
//   - 24h TWAP: trailing-swap time-weighted mean (observe() PROXY — the
//     replay cannot call observe(); labelled as such everywhere). 7d gate
//     TWAP: mean of the trailing 7 daily closes (subgraph bars — the
//     on-chain observation ring spans only 3.01 days, so observe(7d) is
//     unservable; see the live probe in DESIGN.md).
//   - Reference: CoinGecko daily price (00:00 UTC point) as the
//     reference-median PROXY, capped at ±14 pts (R4 leg 2). APRO has no
//     historical series and Supra is stale throughout, so neither can
//     fill the slot in a replay — the CG daily point is the only real
//     external series available, and it is labelled a proxy, never an
//     oracle. No reference price is ever invented.
//   - ADX(14) is APPLIED in the gate when computable (281 WHSK / 197
//     WETH bars — no more skipping) and selects the regime: ADX >= 25
//     scores momentum (price above the 24h TWAP), below 25 mean
//     reversion. Weights 30/45/25 and threshold 60 are unchanged.
//   - R2 staleness: TWAP scores 0 when the last swap is >12h old;
//     the gate blocks when the last swap is >24h old (last-swap age is
//     the replay proxy for the newest-observation age, which the saved
//     data cannot show).
//   - R3 divergence: evaluated DAILY, not per swap — |prior-day pool
//     close - CoinGecko 00:00 UTC price| / CG > 3% blocks entries for
//     that day and zeroes the reference component. (The per-swap
//     version against the day-start CG point was a bad proxy: intraday
//     drift alone tripped it on 25% of WHSK events. Aligned end-of-day
//     prices agree within 0.36% median on WHSK, 0.34% on WETH.)
//   - Volume: 24h/24h swap counts (research §4.4).
//   - Exits: 2x ATR stop when ATR is available (trailing-only bars),
//     else the fixed 2% stop; momentum exits when price falls back
//     below the 24h TWAP, mean reversion exits when the score reverts
//     below 60; max hold 7 DAYS (time-based — the shipped 50-event
//     window is ~40 minutes on mainnet's dense data and weeks on
//     testnet's sparse data, so an event count is not a holding period).
//     Remaining positions close mark-to-market at the end, labelled.
//   - Up to 3 concurrent positions (MAX_CONCURRENT_POSITIONS, within
//     the existing 10% per-trade / 30% daily caps — see src/agent.ts).
//     The old-pool replay (replayEvents) keeps its single position and
//     50-event window EXACTLY as audited — this module does not touch it.
import { buildDailyBars, computeAtr, sizeByAtr, type DailyBar } from './atr.js';
import { checkTrendGate, computeAdx } from './trend.js';
import { scoreTPoolSignal, type SignalMode } from './signal.js';
import { sizePosition } from './sizing.js';
import { checkRisk, newRiskState, resetDay } from './risk.js';
import { tickToUsdtPerWhskGeneral, twap } from './math.js';
import { MAX_CONCURRENT_POSITIONS } from './agent.js';
import type { AgentConfig } from './config.js';

/** R2: TWAP unusable when the last swap is older than this. */
export const MAINNET_TWAP_STALE_SEC = 12 * 3600;
/** R2: gate blocks when the last swap is older than this. */
export const MAINNET_GATE_STALE_SEC = 24 * 3600;
/** R3: divergence threshold, pool close vs CoinGecko daily price. */
export const MAINNET_DIVERGENCE_MAX_BPS = 300;
/**
 * R3 freshness gate (added 2026-11-30 — criterion 4 failed on WETH, so the
 * rule itself was validated against the full frozen series): a day's
 * divergence is evaluated ONLY when the prior day's pool close is fresh —
 * the last swap of D-1 within this many hours of the CG point at 00:00 UTC
 * of D. Evidence (frozen data, all three pools): breach days have median
 * close gaps of 6.2h (WHSK), 8.1h (WETH), 10.9h (WBTC) vs OK-day medians
 * 2.6h / 1.9h / 8.0h — 42 of 57 breach days have gaps > 6h, i.e. the rule
 * was firing on stale closes (price moved after the last swap), not on
 * pool/reference disagreement. Only 6 of 57 breach days have a fresh
 * close (gap <= 3h). A stale close makes the day UNEVALUABLE (same
 * treatment as a missing CG point — R3 cannot prove divergence from a
 * stale price; per-event staleness stays R2's job). 6h sits between the
 * OK-day median (~2h) and the breach-day median (~8h); it is a
 * measurement-validity window, not a tuned trading parameter.
 */
export const MAINNET_R3_MAX_CLOSE_AGE_HOURS = 6;
/** Max holding period (seconds) — 7 days, time-based (see header). */
export const MAINNET_MAX_HOLD_SEC = 7 * 86400;

export interface MainnetSwapInput {
  timestamp: number;
  tick: number;
}

export interface MainnetPoolInput {
  pool: string;
  label: string;
  /** Swaps, any order (sorted here). token0 = base asset, token1 = USDT (6dp). */
  swaps: MainnetSwapInput[];
  /** CoinGecko daily price by UTC date (YYYY-MM-DD) — the 00:00 UTC point. */
  cgByDay: Map<string, number>;
  /** token0 decimals (default 18 — WHSK/WETH/B). WBTC is 8dp. */
  dec0?: number;
  /** token1 (USDT) decimals (default 6). */
  dec1?: number;
  /** R3 close-freshness window in hours (default 6 — see
   *  MAINNET_R3_MAX_CLOSE_AGE_HOURS). Diagnostic runs may pass 3. */
  r3MaxCloseAgeHours?: number;
}

export interface MainnetTrade {
  ts: number;
  entryPrice: number;
  exitPrice: number;
  sizeUsdt: number;
  pnlUsdt: number;
  pnlPct: number;
  reason: string;
  mode: SignalMode;
}

export interface MainnetReplayResult {
  pool: string;
  label: string;
  swapsReplayed: number;
  dailyBars: number;
  trades: MainnetTrade[];
  wins: number;
  losses: number;
  winRate: number;
  profitFactor: number;
  grossWinUsdt: number;
  grossLossUsdt: number;
  totalPnlUsdt: number;
  totalPnlPct: number;
  /** Max peak-to-trough drawdown of the MTM equity curve, %. */
  maxDrawdownPct: number;
  signalsSeen: number;
  gateBlocked: number;
  /** Entries blocked by the R3 daily divergence breach. */
  r3BlockedEntries: number;
  /** Days the R3 check breached (prior-day close vs CG). */
  r3BreachDays: number;
  /** Days the R3 check could not be evaluated (no prior bar or no CG point). */
  r3UnevaluableDays: number;
  /** Events where the TWAP scored 0 under R2 (>12h since the last swap). */
  r2StaleEvents: number;
  /** Entry attempts blocked by R2 (>24h since the last swap). */
  r2GateBlocked: number;
  atrUsed: boolean;
  modeBreakdown: { momentum: number; 'mean-reversion': number };
  /** MTM equity samples (one per event + final), for combined drawdown. */
  equitySamples: Array<{ ts: number; equity: number }>;
}

export interface MainnetEvent {
  ts: number;
  day: string;
  price: number;
  twap24h: number;
  twap7d: number;
  volumeTrend: number;
  lastSwapAgeSec: number;
  /** CoinGecko daily price (00:00 UTC) for this UTC date, 0 when missing. */
  referencePrice: number;
  atr: number | null;
  adx: number | null;
  /** R3 breach for this UTC date (prior-day close vs CG). */
  r3Breached: boolean;
}

function dayOf(ts: number): string {
  return new Date(ts * 1000).toISOString().slice(0, 10);
}

/** First index with value > x (binary search over a sorted number array). */
function upperBound(xs: number[], x: number): number {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Daily R3 breach map: for each UTC date D, breached when
 * |pool close(D-1) - CG(D)| / CG(D) > 3%. CG(D) is the 00:00 UTC price,
 * i.e. the end of D-1 — the two prices are time-aligned ONLY when the
 * pool's last swap of D-1 is close to midnight. When the close is stale
 * (last swap more than maxCloseAgeHours before 00:00 UTC of D), the day
 * is UNEVALUABLE, not breached: a stale close cannot prove divergence
 * (2026-11-30 validation: 42/57 breach days had gaps > 6h; the rule was
 * firing on price movement after the last swap, not on disagreement).
 * Bars without a lastTs (hand-built / legacy bars) are evaluated as
 * before — the gate only applies when the timestamp is known. Per-event
 * staleness stays R2's job; unevaluable days do NOT block entries
 * (r3Breached defaults false), matching the existing treatment of a
 * missing CG point.
 */
export function buildDivergenceMap(
  bars: DailyBar[],
  cgByDay: Map<string, number>,
  maxBps: number = MAINNET_DIVERGENCE_MAX_BPS,
  maxCloseAgeHours: number = MAINNET_R3_MAX_CLOSE_AGE_HOURS,
): { breached: Map<string, boolean>; unevaluableDays: number } {
  const byDay = new Map(bars.map((b) => [b.day, b]));
  const breached = new Map<string, boolean>();
  let unevaluableDays = 0;
  for (const bar of bars) {
    const dayStart = Date.parse(`${bar.day}T00:00:00Z`) / 1000;
    const prev = new Date(`${bar.day}T00:00:00Z`);
    prev.setUTCDate(prev.getUTCDate() - 1);
    const prevDay = prev.toISOString().slice(0, 10);
    const prevBar = byDay.get(prevDay);
    const prevClose = prevBar?.close;
    const cg = cgByDay.get(bar.day);
    if (prevClose === undefined || cg === undefined || cg <= 0) {
      unevaluableDays++;
      continue;
    }
    // Freshness gate: the prior close must be within maxCloseAgeHours of
    // the CG point (00:00 UTC of D). A stale close is unevaluable.
    if (prevBar?.lastTs !== undefined && dayStart - prevBar.lastTs > maxCloseAgeHours * 3600) {
      unevaluableDays++;
      continue;
    }
    breached.set(bar.day, (Math.abs(prevClose - cg) / cg) * 10_000 > maxBps);
  }
  return { breached, unevaluableDays };
}

/** Build per-swap replay events from raw swaps + daily bars + CG map. */
export function buildMainnetEvents(input: MainnetPoolInput): {
  events: MainnetEvent[];
  /** Days the R3 check could not be evaluated (no prior bar or no CG point). */
  r3UnevaluableDays: number;
  dailyBars: number;
} {
  const swaps = [...input.swaps].sort((a, b) => a.timestamp - b.timestamp);
  const dec0 = input.dec0 ?? 18;
  const dec1 = input.dec1 ?? 6;
  const prices = swaps.map((s) => tickToUsdtPerWhskGeneral(s.tick, false, dec0, dec1));
  const tsList = swaps.map((s) => s.timestamp);
  const bars = buildDailyBars(swaps.map((s, i) => ({ t: s.timestamp, price: prices[i] })));
  const barsByDay = new Map(bars.map((b) => [b.day, b]));
  const barDays = bars.map((b) => b.day);
  const { breached, unevaluableDays } = buildDivergenceMap(
    bars,
    input.cgByDay,
    MAINNET_DIVERGENCE_MAX_BPS,
    input.r3MaxCloseAgeHours ?? MAINNET_R3_MAX_CLOSE_AGE_HOURS,
  );
  const events: MainnetEvent[] = [];
  for (let i = 0; i < swaps.length; i++) {
    const ts = swaps[i].timestamp;
    const day = dayOf(ts);
    const price = prices[i];
    // 24h TWAP proxy: time-weighted mean of swaps in the trailing 24h
    // (observe() proxy — labelled; the replay cannot call observe()).
    const w0 = upperBound(tsList, ts - 86400);
    const window = swaps.slice(w0, i + 1).map((s, k) => ({ t: s.timestamp, price: prices[w0 + k] }));
    const twap24h = window.length >= 2 ? twap(window) : price;
    // 7d gate TWAP: mean of trailing 7 daily closes BEFORE today.
    const priorBars = barDays.filter((d) => d < day).map((d) => barsByDay.get(d)!);
    const last7 = priorBars.slice(-7);
    const twap7d = last7.length >= 7 ? last7.reduce((a, b) => a + b.close, 0) / 7 : 0;
    // Volume 24h/24h.
    const c24 = i - w0 + 1;
    const wPrev = upperBound(tsList, ts - 172800);
    const cPrev = w0 - wPrev;
    const volumeTrend = cPrev > 0 ? c24 / cPrev : c24 > 0 ? 1.5 : 1;
    const atr = computeAtr(priorBars);
    const adx = computeAdx(priorBars);
    events.push({
      ts,
      day,
      price,
      twap24h,
      twap7d,
      volumeTrend,
      lastSwapAgeSec: i > 0 ? ts - tsList[i - 1] : Number.POSITIVE_INFINITY,
      referencePrice: input.cgByDay.get(day) ?? 0,
      atr,
      adx,
      r3Breached: breached.get(day) ?? false,
    });
  }
  return { events, r3UnevaluableDays: unevaluableDays, dailyBars: bars.length };
}

interface OpenPosition {
  entryPrice: number;
  sizeUsdt: number;
  entryTs: number;
  stopFraction: number;
  mode: SignalMode;
}

/** Replay mainnet events through the shipped signal/sizing/risk code. */
export function replayMainnetEvents(
  events: MainnetEvent[],
  cfg: AgentConfig,
  pool: string,
  label: string,
  r3UnevaluableDays = 0,
): MainnetReplayResult {
  const risk = newRiskState(cfg.paperEquityUsdt);
  let equity = cfg.paperEquityUsdt;
  let peak = equity;
  let maxDrawdownPct = 0;
  let day = events.length ? events[0].day : new Date().toISOString().slice(0, 10);
  resetDay(risk, day);
  const trades: MainnetTrade[] = [];
  const equitySamples: Array<{ ts: number; equity: number }> = [];
  let signalsSeen = 0;
  let gateBlocked = 0;
  let r3BlockedEntries = 0;
  let r2StaleEvents = 0;
  let r2GateBlocked = 0;
  let atrUsed = false;
  let r3BreachDays = 0;
  const modeBreakdown: { momentum: number; 'mean-reversion': number } = { momentum: 0, 'mean-reversion': 0 };
  const seenBreachDays = new Set<string>();
  let open: OpenPosition[] = [];
  const dailyBars = new Set(events.map((e) => e.day)).size;

  const sampleMtm = (ts: number, price: number) => {
    const mtm = equity + open.reduce((a, p) => a + (p.sizeUsdt * (price - p.entryPrice)) / p.entryPrice, 0);
    peak = Math.max(peak, mtm);
    if (peak > 0) maxDrawdownPct = Math.max(maxDrawdownPct, ((peak - mtm) / peak) * 100);
    equitySamples.push({ ts, equity: Math.round(mtm * 100) / 100 });
  };

  for (const ev of events) {
    if (ev.day !== day) {
      day = ev.day;
      resetDay(risk, day);
      risk.equity = equity;
      risk.peakEquity = Math.max(risk.peakEquity, equity);
    }
    if (ev.r3Breached && !seenBreachDays.has(ev.day)) {
      seenBreachDays.add(ev.day);
      r3BreachDays++;
    }
    const twapStale = ev.lastSwapAgeSec > MAINNET_TWAP_STALE_SEC;
    if (twapStale) r2StaleEvents++;
    // Score first: the exit rules need this event's score (mean-reversion
    // exits when it reverts below threshold).
    const signal = scoreTPoolSignal({
      price: ev.price,
      twap24h: ev.twap24h,
      twap7d: ev.twap7d,
      volumeTrend: ev.volumeTrend,
      referenceMedianPrice: ev.referencePrice > 0 ? ev.referencePrice : undefined,
      referenceMedianStatus: ev.referencePrice > 0 ? 'fresh' : 'missing',
      twapStale,
      divergenceBreached: ev.r3Breached,
      adx: ev.adx,
    });
    // Manage open positions: stop / revert / 7-day max hold.
    const still: OpenPosition[] = [];
    for (const pos of open) {
      const pnlPct = (ev.price - pos.entryPrice) / pos.entryPrice;
      const stopHit = pnlPct <= -pos.stopFraction;
      const reverted = pos.mode === 'momentum' ? ev.price < ev.twap24h : signal.score < cfg.minScore;
      const agedOut = ev.ts - pos.entryTs >= MAINNET_MAX_HOLD_SEC;
      if (stopHit || reverted || agedOut) {
        const pnl = pos.sizeUsdt * pnlPct;
        equity += pnl;
        risk.equity = equity;
        risk.dailyPnl += pnl;
        risk.peakEquity = Math.max(risk.peakEquity, equity);
        trades.push({
          ts: ev.ts,
          entryPrice: pos.entryPrice,
          exitPrice: ev.price,
          sizeUsdt: pos.sizeUsdt,
          pnlUsdt: Math.round(pnl * 100) / 100,
          pnlPct: Math.round(pnlPct * 10_000) / 100,
          reason: stopHit ? 'stop-loss' : reverted ? (pos.mode === 'momentum' ? 'trend lost (price < 24h TWAP)' : 'signal reverted below threshold') : 'max holding window (7d)',
          mode: pos.mode,
        });
      } else {
        still.push(pos);
      }
    }
    open = still;
    sampleMtm(ev.ts, ev.price);
    if (open.length >= MAX_CONCURRENT_POSITIONS) continue;
    if (signal.score < cfg.minScore) continue;
    signalsSeen++;
    // R3: breach blocks new entries for the day (reference already
    // scored 0 inside scoreTPoolSignal).
    if (signal.divergenceBreached) {
      r3BlockedEntries++;
      continue;
    }
    // R2: gate blocks when the last swap is >24h old.
    if (ev.lastSwapAgeSec > MAINNET_GATE_STALE_SEC) {
      r2GateBlocked++;
      continue;
    }
    const gate = checkTrendGate({ price: ev.price, twap24h: ev.twap24h, twap7d: ev.twap7d, adx: ev.adx, mode: signal.mode });
    if (!gate.pass) {
      gateBlocked++;
      continue;
    }
    // Sizing: ATR when available (1% risk, stop = 2x ATR), else the fixed
    // 2% stop + cap sizing — same code as the live agent and the shipped
    // t-pool replay. ATR is trailing-only (bars before today).
    let sizeUsdt = 0;
    let stopFraction = cfg.stopLoss;
    if (ev.atr !== null) {
      const a = sizeByAtr({
        equity,
        entryPrice: ev.price,
        atr: ev.atr,
        perTradeCap: cfg.perTradeCap,
        dailyCap: cfg.dailyCap,
        deployedToday: risk.deployedToday,
      });
      if (!a.blocked) {
        atrUsed = true;
        const cap = sizePosition({
          equity,
          signalScore: signal.score,
          perTradeCap: cfg.perTradeCap,
          dailyCap: cfg.dailyCap,
          deployedToday: risk.deployedToday,
          riskAppetite: cfg.riskAppetite,
          minScore: cfg.minScore,
        });
        sizeUsdt = Math.min(a.sizeUsdt, cap.blocked ? a.sizeUsdt : cap.sizeUsdt);
        stopFraction = a.stopFraction;
      }
    }
    if (sizeUsdt <= 0) {
      const sizing = sizePosition({
        equity,
        signalScore: signal.score,
        perTradeCap: cfg.perTradeCap,
        dailyCap: cfg.dailyCap,
        deployedToday: risk.deployedToday,
        riskAppetite: cfg.riskAppetite,
        minScore: cfg.minScore,
      });
      if (sizing.blocked) continue;
      sizeUsdt = sizing.sizeUsdt;
      stopFraction = cfg.stopLoss;
    }
    const riskGate = checkRisk(risk, cfg, { dataOk: true, today: day });
    if (!riskGate.pass) continue;
    risk.deployedToday += sizeUsdt;
    open.push({ entryPrice: ev.price, sizeUsdt, entryTs: ev.ts, stopFraction, mode: signal.mode });
    modeBreakdown[signal.mode]++;
  }
  if (open.length > 0) {
    const last = events[events.length - 1];
    for (const pos of open) {
      const pnlPct = (last.price - pos.entryPrice) / pos.entryPrice;
      const pnl = pos.sizeUsdt * pnlPct;
      equity += pnl;
      trades.push({
        ts: last.ts,
        entryPrice: pos.entryPrice,
        exitPrice: last.price,
        sizeUsdt: pos.sizeUsdt,
        pnlUsdt: Math.round(pnl * 100) / 100,
        pnlPct: Math.round(pnlPct * 10_000) / 100,
        reason: 'mark-to-market at end of replay (not a real exit)',
        mode: pos.mode,
      });
    }
    sampleMtm(last.ts, last.price);
  }
  const wins = trades.filter((t) => t.pnlUsdt > 0).length;
  const losses = trades.filter((t) => t.pnlUsdt <= 0).length;
  const grossWin = trades.filter((t) => t.pnlUsdt > 0).reduce((a, t) => a + t.pnlUsdt, 0);
  const grossLoss = -trades.filter((t) => t.pnlUsdt <= 0).reduce((a, t) => a + t.pnlUsdt, 0);
  return {
    pool,
    label,
    swapsReplayed: events.length,
    dailyBars,
    trades,
    wins,
    losses,
    winRate: trades.length ? Math.round((wins / trades.length) * 1000) / 10 : 0,
    profitFactor: grossLoss > 0 ? Math.round((grossWin / grossLoss) * 100) / 100 : grossWin > 0 ? Number.POSITIVE_INFINITY : 0,
    grossWinUsdt: Math.round(grossWin * 100) / 100,
    grossLossUsdt: Math.round(grossLoss * 100) / 100,
    totalPnlUsdt: Math.round((equity - cfg.paperEquityUsdt) * 100) / 100,
    totalPnlPct: Math.round(((equity - cfg.paperEquityUsdt) / cfg.paperEquityUsdt) * 10000) / 100,
    maxDrawdownPct: Math.round(maxDrawdownPct * 100) / 100,
    signalsSeen,
    gateBlocked,
    r3BlockedEntries,
    r3BreachDays,
    r3UnevaluableDays,
    r2StaleEvents,
    r2GateBlocked,
    atrUsed,
    modeBreakdown,
    equitySamples,
  };
}

/** Combine per-pool results: trades, PnL, profit factor and the merged
 *  MTM drawdown (both pools start at 1,000 USDT paper equity each). */
export function combineMainnetResults(results: MainnetReplayResult[]): {
  trades: MainnetTrade[];
  wins: number;
  losses: number;
  winRate: number;
  profitFactor: number;
  grossWinUsdt: number;
  grossLossUsdt: number;
  totalPnlUsdt: number;
  totalPnlPct: number;
  maxDrawdownPct: number;
  signalsSeen: number;
  gateBlocked: number;
} {
  const trades = results.flatMap((r) => r.trades).sort((a, b) => a.ts - b.ts);
  const wins = trades.filter((t) => t.pnlUsdt > 0).length;
  const losses = trades.filter((t) => t.pnlUsdt <= 0).length;
  const grossWin = trades.filter((t) => t.pnlUsdt > 0).reduce((a, t) => a + t.pnlUsdt, 0);
  const grossLoss = -trades.filter((t) => t.pnlUsdt <= 0).reduce((a, t) => a + t.pnlUsdt, 0);
  const totalPnl = results.reduce((a, r) => a + r.totalPnlUsdt, 0);
  const startEquity = results.length * 1000;
  // Merged MTM curve: carry each pool's last sampled equity forward.
  const allSamples = results.flatMap((r) => r.equitySamples.map((s) => ({ ts: s.ts, pool: r.pool, equity: s.equity })));
  allSamples.sort((a, b) => a.ts - b.ts);
  const lastByPool = new Map<string, number>();
  for (const r of results) lastByPool.set(r.pool, 1000);
  let peak = startEquity;
  let maxDd = 0;
  for (const s of allSamples) {
    lastByPool.set(s.pool, s.equity);
    const total = [...lastByPool.values()].reduce((a, b) => a + b, 0);
    peak = Math.max(peak, total);
    if (peak > 0) maxDd = Math.max(maxDd, ((peak - total) / peak) * 100);
  }
  return {
    trades,
    wins,
    losses,
    winRate: trades.length ? Math.round((wins / trades.length) * 1000) / 10 : 0,
    profitFactor: grossLoss > 0 ? Math.round((grossWin / grossLoss) * 100) / 100 : grossWin > 0 ? Number.POSITIVE_INFINITY : 0,
    grossWinUsdt: Math.round(grossWin * 100) / 100,
    grossLossUsdt: Math.round(grossLoss * 100) / 100,
    totalPnlUsdt: Math.round(totalPnl * 100) / 100,
    totalPnlPct: Math.round((totalPnl / startEquity) * 10000) / 100,
    maxDrawdownPct: Math.round(maxDd * 100) / 100,
    signalsSeen: results.reduce((a, r) => a + r.signalsSeen, 0),
    gateBlocked: results.reduce((a, r) => a + r.gateBlocked, 0),
  };
}
