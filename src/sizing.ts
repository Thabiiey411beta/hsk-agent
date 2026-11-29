// Position sizing inside hard caps. Pure function, unit-tested.
import { clamp } from './math.js';

export interface SizingInput {
  equity: number; // USDT
  signalScore: number; // 0-100
  perTradeCap: number; // fraction of equity
  dailyCap: number; // fraction of equity
  deployedToday: number; // USDT already deployed today
  riskAppetite: number; // 0-1
  minScore: number;
}

export interface SizingResult {
  sizeUsdt: number;
  blocked: boolean;
  reason: string;
}

/** Size = perTradeCap * equity * (score/100) * (0.5 + riskAppetite), capped by
 *  daily headroom — AND by the per-trade cap itself. The appetite factor
 *  (0.5 + riskAppetite, up to 1.5x) used to multiply ABOVE the cap: at score
 *  100 + appetite 0.9 ("high" via chat) the size was 1.4x the cap (140 USDT
 *  on a 100 USDT cap). The cap is a hard cap — the final size never exceeds
 *  perTradeCap * equity. Non-finite inputs (NaN equity/score/caps) block:
 *  the old code let a NaN score through as blocked:false with a NaN size
 *  (NaN comparisons are all false, so the `size <= 0` guard never fired). */
export function sizePosition(input: SizingInput): SizingResult {
  const { equity, signalScore, perTradeCap, dailyCap, deployedToday, riskAppetite, minScore } = input;
  if (
    ![equity, signalScore, perTradeCap, dailyCap, deployedToday, riskAppetite, minScore].every(
      (v) => Number.isFinite(v),
    )
  ) {
    return { sizeUsdt: 0, blocked: true, reason: 'sizing blocked: non-finite input (equity/score/caps must be finite numbers)' };
  }
  if (equity <= 0 || perTradeCap <= 0 || dailyCap <= 0) {
    return { sizeUsdt: 0, blocked: true, reason: 'sizing blocked: equity and caps must be positive' };
  }
  if (input.signalScore < input.minScore) {
    return { sizeUsdt: 0, blocked: true, reason: `score ${input.signalScore} below threshold ${input.minScore}` };
  }
  const dailyHeadroom = input.dailyCap * input.equity - input.deployedToday;
  if (dailyHeadroom <= 0) {
    return { sizeUsdt: 0, blocked: true, reason: `daily cap reached (deployed ${input.deployedToday.toFixed(2)} of ${(input.dailyCap * input.equity).toFixed(2)} USDT)` };
  }
  const base = input.perTradeCap * input.equity;
  const scoreScale = input.signalScore / 100;
  const appetiteScale = 0.5 + clamp(input.riskAppetite, 0, 1);
  const size = Math.min(base * scoreScale * appetiteScale, base, dailyHeadroom);
  if (size <= 0) return { sizeUsdt: 0, blocked: true, reason: 'computed size is zero' };
  return {
    sizeUsdt: Math.round(size * 100) / 100,
    blocked: false,
    reason: `size ${size.toFixed(2)} USDT = cap ${(base).toFixed(2)} x score ${scoreScale.toFixed(2)} x appetite ${appetiteScale.toFixed(2)}, daily headroom ${dailyHeadroom.toFixed(2)}`,
  };
}
