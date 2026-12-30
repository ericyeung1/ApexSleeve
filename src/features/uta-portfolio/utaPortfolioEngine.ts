import type { InstrumentInfo } from '../../../shared/schemas/trading';
import type {
  FlshR2SleeveConfig,
  FlshZ25SleeveConfig,
  IdlsV3SleeveConfig,
  PfadeSleeveConfig,
  TrendLSleeveConfig,
  UtaAltcoinShortCapConfig,
  UtaPortfolioSpec,
  Xs14dSleeveConfig,
} from '../../../shared/schemas/utaPortfolioSpec';
import { isTradFiOrNonCryptoSymbol } from '../market-data/bybitClient';
import { floorToQtyStep, roundToTickSize } from '../risk/riskMath';
import type { CausalPremStat } from './premDataService';

export interface UtaBar {
  symbol: string;
  openTime: number;
  closeTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  quoteVolume: number;
  spreadBps?: number;
  funding24h?: number; // signed 24h cumulative funding rate (e.g. -0.0025 = -0.25%/d)
}

export interface SuperTrend20Point {
  atr20: number | null;
  value: number | null;
  direction: 1 | -1 | 0; // +1 bullish, -1 bearish (< 0 triggers exit)
  finalUpper: number | null;
  finalLower: number | null;
}

export interface PyramidUnitSizingInput {
  sleeveEquityUsdt: number;
  entryPrice: number;
  atr20: number;
  slAtrMult: number;
  slMinPct: number;
  slMaxPct: number;
  unitIndex: 1 | 2 | 3 | 4;
  unitRiskPct: number;
  tierLeverage: number;
  marginMode: 'ISOLATED' | 'CROSS';
  isolatedMarginCapPct?: number;
  existingSlotMarginUsdt?: number;
  mmr?: number;
  probeMmrBufferMult?: number; // Applies on probe units u1..u3 for live safety
  instrument: Pick<InstrumentInfo, 'qtyStep' | 'minOrderQty' | 'tickSize' | 'maxLeverage'>;
}

export interface PyramidUnitSizingResult {
  slDistance: number;
  stopLoss: number;
  effectiveLeverage: number;
  /** Actual exchange / isolated position leverage applied (tier leverage capped by instrument & probe MMR buffer). */
  positionLeverage: number;
  probeBufferApplied: boolean;
  isolatedCapApplied: boolean;
  notionalUsdt: number;
  marginUsdt: number;
  qty: number;
  rejectedReason: string | null;
}

/**
 * Fallback Bybit-like instrument precision when live instrument metadata is unavailable.
 */
export function defaultInstrumentForPrice(
  price: number
): Pick<InstrumentInfo, 'qtyStep' | 'minOrderQty' | 'tickSize' | 'maxLeverage'> {
  if (price >= 10_000) return { qtyStep: 0.001, minOrderQty: 0.001, tickSize: 0.1, maxLeverage: 50 };
  if (price >= 500) return { qtyStep: 0.01, minOrderQty: 0.01, tickSize: 0.05, maxLeverage: 50 };
  if (price >= 10) return { qtyStep: 0.1, minOrderQty: 0.1, tickSize: 0.01, maxLeverage: 25 };
  if (price >= 1) return { qtyStep: 1, minOrderQty: 1, tickSize: 0.001, maxLeverage: 25 };
  if (price >= 0.01) return { qtyStep: 10, minOrderQty: 10, tickSize: 0.0001, maxLeverage: 25 };
  if (price >= 0.001) return { qtyStep: 100, minOrderQty: 100, tickSize: 0.00001, maxLeverage: 25 };
  if (price >= 0.0001) {
    return { qtyStep: 1000, minOrderQty: 1000, tickSize: 0.000001, maxLeverage: 25 };
  }
  return { qtyStep: 10_000, minOrderQty: 10_000, tickSize: 0.0000001, maxLeverage: 25 };
}

/**
 * Computes approximate Bybit isolated-margin LONG liquidation price:
 * entryPrice * (1 - 1 / positionLeverage + mmr).
 */
export function computeIsolatedLongLiqPrice(
  entryPrice: number,
  positionLeverage: number,
  mmr: number = 0.005
): number | null {
  if (!Number.isFinite(entryPrice) || entryPrice <= 0) return null;
  const lev = Math.max(1, positionLeverage);
  const liq = entryPrice * (1 - 1 / lev + mmr);
  return Number.isFinite(liq) && liq > 0 ? Number(liq.toPrecision(7)) : null;
}

export interface IntrabarExitInput {
  side: 'LONG' | 'SHORT';
  barOpen: number;
  barHigh: number;
  barLow: number;
  stopLoss: number | null;
  takeProfit: number | null;
  isolatedLiqPrice?: number | null;
}

export interface IntrabarExitResult {
  triggered: boolean;
  exitReason: 'STOP_LOSS' | 'TAKE_PROFIT' | 'ISO_LIQ' | null;
  fillPrice: number | null;
}

export interface RankedCandidate {
  symbol: string;
  score: number;
  close: number;
  atr20: number;
  qvMed20: number;
  premAvg6: number | null;
  premZ540: number | null;
}

export interface ShortSlotCandidate {
  symbol: string;
  score: number;
  close: number;
  ret24h: number;
  funding24h: number;
  spreadBps: number;
  dailyQv: number;
}

export interface Xs14dRebalancePlan {
  longs: Array<{ symbol: string; score: number; targetNotionalUsdt: number }>;
  shorts: Array<{ symbol: string; score: number; targetNotionalUsdt: number; capped: boolean }>;
  shortCapTriggers: number;
}

const MAJOR_LEVERAGE_SYMBOLS = new Set(['BTCUSDT', 'ETHUSDT']);

function isFinitePositive(v: number): boolean {
  return Number.isFinite(v) && v > 0;
}

function isValidBar(b: UtaBar): boolean {
  return (
    isFinitePositive(b.open) &&
    isFinitePositive(b.high) &&
    isFinitePositive(b.low) &&
    isFinitePositive(b.close) &&
    b.high >= b.low
  );
}

/**
 * Standard EMA seeded by SMA of first `period` valid closes. Strictly causal.
 */
export function computeEma(values: readonly number[], period: number): Array<number | null> {
  const out: Array<number | null> = new Array(values.length).fill(null);
  if (period <= 0 || values.length < period) return out;

  let sum = 0;
  let validWarmup = 0;
  let prevEma: number | null = null;
  const k = 2 / (period + 1);

  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    if (!Number.isFinite(v)) {
      out[i] = null;
      continue;
    }
    if (prevEma === null) {
      sum += v;
      validWarmup += 1;
      if (validWarmup === period) {
        prevEma = sum / period;
        out[i] = prevEma;
      }
    } else {
      prevEma = (v - prevEma) * k + prevEma;
      out[i] = prevEma;
    }
  }
  return out;
}

/**
 * Wilder's smoothed ATR(period), default period = 20 for BY_FULL_INV_D.
 * Strictly causal and NaN/gap resilient.
 */
export function computeWilderAtr(
  bars: readonly UtaBar[],
  period: number = 20
): Array<number | null> {
  const out: Array<number | null> = new Array(bars.length).fill(null);
  if (period <= 0 || bars.length < period) return out;

  let prevClose: number | null = null;
  let warmupSum = 0;
  let warmupCount = 0;
  let prevAtr: number | null = null;

  for (let i = 0; i < bars.length; i += 1) {
    const b = bars[i];
    if (!isValidBar(b)) {
      out[i] = null;
      continue;
    }
    const hl = b.high - b.low;
    const tr =
      prevClose === null
        ? hl
        : Math.max(hl, Math.abs(b.high - prevClose), Math.abs(b.low - prevClose));
    prevClose = b.close;

    if (!Number.isFinite(tr) || tr < 0) {
      out[i] = null;
      continue;
    }

    if (prevAtr === null) {
      warmupSum += tr;
      warmupCount += 1;
      if (warmupCount === period) {
        prevAtr = warmupSum / period;
        out[i] = prevAtr;
      }
    } else {
      prevAtr = (prevAtr * (period - 1) + tr) / period;
      out[i] = prevAtr;
    }
  }
  return out;
}

/**
 * Wilder ATR20 SuperTrend(period=20, multiplier=3.4).
 * Strictly causal; direction < 0 triggers Trend_L / FLSH_R2 / FLSH_Z25 exit.
 */
export function computeSuperTrendWilder(
  bars: readonly UtaBar[],
  period: number = 20,
  multiplier: number = 3.4
): SuperTrend20Point[] {
  const atrSeries = computeWilderAtr(bars, period);
  const out: SuperTrend20Point[] = new Array(bars.length);

  let prevFinalUpper: number | null = null;
  let prevFinalLower: number | null = null;
  let prevDir: 1 | -1 | 0 = 0;
  let prevValidClose: number | null = null;

  for (let i = 0; i < bars.length; i += 1) {
    const b = bars[i];
    const atr = atrSeries[i];
    if (atr === null || !Number.isFinite(atr) || !isValidBar(b)) {
      out[i] = {
        atr20: atr,
        value: null,
        direction: 0,
        finalUpper: null,
        finalLower: null,
      };
      continue;
    }

    const hl2 = (b.high + b.low) / 2;
    const basicUpper = hl2 + multiplier * atr;
    const basicLower = hl2 - multiplier * atr;

    if (
      prevFinalUpper === null ||
      prevFinalLower === null ||
      prevDir === 0 ||
      prevValidClose === null
    ) {
      const initDir: 1 | -1 = b.close >= hl2 ? 1 : -1;
      prevFinalUpper = basicUpper;
      prevFinalLower = basicLower;
      prevDir = initDir;
      prevValidClose = b.close;
      out[i] = {
        atr20: atr,
        value: initDir === 1 ? basicLower : basicUpper,
        direction: initDir,
        finalUpper: basicUpper,
        finalLower: basicLower,
      };
      continue;
    }

    const finalUpper: number =
      basicUpper < prevFinalUpper || prevValidClose > prevFinalUpper
        ? basicUpper
        : prevFinalUpper;
    const finalLower: number =
      basicLower > prevFinalLower || prevValidClose < prevFinalLower
        ? basicLower
        : prevFinalLower;

    let dir: 1 | -1 = prevDir;
    if (prevDir === -1 && b.close > finalUpper) {
      dir = 1;
    } else if (prevDir === 1 && b.close < finalLower) {
      dir = -1;
    }

    const value = dir === 1 ? finalLower : finalUpper;
    prevFinalUpper = finalUpper;
    prevFinalLower = finalLower;
    prevDir = dir;
    prevValidClose = b.close;

    out[i] = {
      atr20: atr,
      value,
      direction: dir,
      finalUpper,
      finalLower,
    };
  }
  return out;
}

/**
 * Strictly causal Donchian High over the PRIOR `period` bars [i - period .. i - 1].
 * Never includes bar `i` so `cl[i] > DH(34)[i]` is a true breakout.
 */
export function computeCausalDonchianHigh(
  bars: readonly UtaBar[],
  period: number = 34
): Array<number | null> {
  const out: Array<number | null> = new Array(bars.length).fill(null);
  for (let i = period; i < bars.length; i += 1) {
    let maxH = -Infinity;
    for (let j = i - period; j < i; j += 1) {
      if (Number.isFinite(bars[j].high) && bars[j].high > 0 && bars[j].high > maxH) {
        maxH = bars[j].high;
      }
    }
    if (Number.isFinite(maxH) && maxH > 0) {
      out[i] = maxH;
    }
  }
  return out;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Computes `qv_med20` on 4H bars:
 * 1) 24h rolling quote volume = sum of 6 consecutive 4H bars ending at j (excluding zero-padded bars)
 * 2) 20-day (= 120 4H bars) rolling median of 24h quote volume, shifted by 1 bar
 *    so at bar `i`, only bars up to `i - 1` contribute (strictly causal).
 */
export function computeCausalQvMed20_4h(bars: readonly UtaBar[]): Array<number | null> {
  const n = bars.length;
  const qv24h: Array<number | null> = new Array(n).fill(null);
  let rolling6 = 0;
  let valid6 = 0;
  for (let i = 0; i < n; i += 1) {
    const rawQv = bars[i].quoteVolume;
    const isPos = Number.isFinite(rawQv) && rawQv > 0;
    if (isPos) {
      rolling6 += rawQv;
      valid6 += 1;
    }
    if (i >= 6) {
      const dropQv = bars[i - 6].quoteVolume;
      if (Number.isFinite(dropQv) && dropQv > 0) {
        rolling6 -= dropQv;
        valid6 -= 1;
      }
    }
    if (i >= 5 && valid6 === 6 && rolling6 > 0) {
      qv24h[i] = rolling6;
    }
  }

  const out: Array<number | null> = new Array(n).fill(null);
  const windowBars = 120; // 20 days * 6 bars/day
  for (let i = 1; i < n; i += 1) {
    const end = i - 1; // strictly shifted by 1 bar
    const start = Math.max(5, end - windowBars + 1);
    if (end < 5) continue;
    const sample: number[] = [];
    for (let j = start; j <= end; j += 1) {
      const v = qv24h[j];
      if (v !== null && Number.isFinite(v) && v > 0) {
        sample.push(v);
      }
    }
    if (sample.length >= 20) {
      out[i] = median(sample);
    }
  }
  return out;
}

/**
 * Computes 7-day rolling median daily quote volume shifted by 1 bar (strictly causal).
 * Excludes zero-padded bars (quoteVolume <= 0).
 */
export function computeCausalQvMed7_1d(bars: readonly UtaBar[]): Array<number | null> {
  const n = bars.length;
  const out: Array<number | null> = new Array(n).fill(null);
  for (let i = 7; i < n; i += 1) {
    const sample: number[] = [];
    for (let j = i - 7; j < i; j += 1) {
      if (Number.isFinite(bars[j].quoteVolume) && bars[j].quoteVolume > 0) {
        sample.push(bars[j].quoteVolume);
      }
    }
    if (sample.length === 7) {
      out[i] = median(sample);
    }
  }
  return out;
}

/**
 * Clipped ATR20 stop distance: clip(slAtrMult * ATR20%, slMinPct%, slMaxPct%).
 */
export function computeAtr20StopDistance(
  entryPrice: number,
  atr20: number,
  slAtrMult: number = 3.0,
  slMinPct: number = 1.0,
  slMaxPct: number = 25.0
): number {
  const minD = slMinPct / 100;
  const maxD = slMaxPct / 100;
  if (entryPrice <= 0 || atr20 <= 0 || !Number.isFinite(atr20)) {
    return minD;
  }
  const raw = (slAtrMult * atr20) / entryPrice;
  return Math.min(maxD, Math.max(minD, raw));
}

/**
 * Resolves local tier leverage for 4H long sleeves (BTC/ETH primary tier, alts secondary tier).
 * Completely local to the UTA portfolio engine; never touches global BotConfigSchema maxLeverage.
 */
export function resolveUtaTierLeverage(
  symbol: string,
  primaryTier: number,
  secondaryTier: number
): number {
  return MAJOR_LEVERAGE_SYMBOLS.has(symbol.toUpperCase()) ? primaryTier : secondaryTier;
}

/**
 * 4-unit pyramid position sizing with:
 * - Risk-based sizing from sleeve equity and clipped ATR20 SL
 * - Live safety Probe MMR buffer on units u1..u3 (enforces liquidation distance >= buffer * SL distance)
 * - Isolated 12% margin cap (for Trend_L isolated sleeve)
 * - Read-only Bybit precision rounding (roundToTickSize, floorToQtyStep)
 */
export function computePyramidUnitSize(input: PyramidUnitSizingInput): PyramidUnitSizingResult {
  const slDistance = computeAtr20StopDistance(
    input.entryPrice,
    input.atr20,
    input.slAtrMult,
    input.slMinPct,
    input.slMaxPct
  );
  const stopLoss = roundToTickSize(input.entryPrice * (1 - slDistance), input.instrument.tickSize);

  if (input.sleeveEquityUsdt <= 0 || input.entryPrice <= 0) {
    return {
      slDistance,
      stopLoss,
      effectiveLeverage: 0,
      positionLeverage: 0,
      probeBufferApplied: false,
      isolatedCapApplied: false,
      notionalUsdt: 0,
      marginUsdt: 0,
      qty: 0,
      rejectedReason: 'Invalid sleeve equity or entry price',
    };
  }

  let maxAllowedLev = Math.min(input.tierLeverage, Math.max(1, input.instrument.maxLeverage));
  let probeBufferApplied = false;

  // Live safety: enforce >= probeMmrBufferMult * slDistance clearance to liquidation on probe units u1..u3
  const mmr = input.mmr ?? 0.005;
  const probeMult = input.probeMmrBufferMult ?? 1.2;
  if (input.marginMode === 'ISOLATED' && input.unitIndex <= 3 && probeMult >= 1.0) {
    const requiredLiqDist = probeMult * slDistance;
    const maxSafeLeverage = 1 / (requiredLiqDist + mmr);
    if (maxSafeLeverage < maxAllowedLev) {
      maxAllowedLev = Math.max(1, maxSafeLeverage);
      probeBufferApplied = true;
    }
  }

  const riskFraction = input.unitRiskPct / 100;
  let desiredNotional = (input.sleeveEquityUsdt * riskFraction) / slDistance;
  const maxNotionalByLev = input.sleeveEquityUsdt * maxAllowedLev;
  if (desiredNotional > maxNotionalByLev) {
    desiredNotional = maxNotionalByLev;
  }

  let isolatedCapApplied = false;
  if (
    input.marginMode === 'ISOLATED' &&
    input.isolatedMarginCapPct !== undefined &&
    input.isolatedMarginCapPct > 0
  ) {
    const maxIsoMargin = Math.max(
      0,
      input.sleeveEquityUsdt * (input.isolatedMarginCapPct / 100) -
        Math.max(0, input.existingSlotMarginUsdt ?? 0)
    );
    const maxIsoNotional = maxIsoMargin * maxAllowedLev;
    if (desiredNotional > maxIsoNotional) {
      desiredNotional = maxIsoNotional;
      isolatedCapApplied = true;
    }
  }

  const qty = floorToQtyStep(desiredNotional / input.entryPrice, input.instrument.qtyStep);
  const positionLeverage = Number(maxAllowedLev.toFixed(4));
  if (qty < input.instrument.minOrderQty) {
    return {
      slDistance,
      stopLoss,
      effectiveLeverage: positionLeverage,
      positionLeverage,
      probeBufferApplied,
      isolatedCapApplied,
      notionalUsdt: 0,
      marginUsdt: 0,
      qty: 0,
      rejectedReason: `Qty ${qty} below Bybit minOrderQty ${input.instrument.minOrderQty}`,
    };
  }

  const actualNotional = qty * input.entryPrice;
  const effectiveLeverage = Math.min(maxAllowedLev, actualNotional / input.sleeveEquityUsdt);
  const marginUsdt = actualNotional / Math.max(1, maxAllowedLev);

  return {
    slDistance,
    stopLoss,
    effectiveLeverage: Number(effectiveLeverage.toFixed(4)),
    positionLeverage,
    probeBufferApplied,
    isolatedCapApplied,
    notionalUsdt: Number(actualNotional.toFixed(2)),
    marginUsdt: Number(marginUsdt.toFixed(2)),
    qty,
    rejectedReason: null,
  };
}

/**
 * Checks if a pyramid add is triggered on the current bar close (`+0.50 ATR20` step).
 */
export function shouldTriggerPyramidAdd(params: {
  currentUnits: number;
  lastAddPrice: number;
  currentClose: number;
  atr20: number;
  addAtrStep: number;
}): boolean {
  if (params.currentUnits >= 4 || params.atr20 <= 0) return false;
  return params.currentClose >= params.lastAddPrice + params.addAtrStep * params.atr20;
}

/**
 * Strictly stop-first intrabar fill resolver.
 * - Gap-through open fills at `barOpen` (worst-case realistic fill).
 * - On ambiguous bars where both SL and TP fall within `[barLow, barHigh]`, SL wins strictly first.
 * - For isolated positions, checks isolated liquidation price if reached before/beyond SL.
 */
export function resolveIntrabarExitStopFirst(input: IntrabarExitInput): IntrabarExitResult {
  const { side, barOpen, barHigh, barLow, stopLoss, takeProfit, isolatedLiqPrice } = input;
  const hasLiq =
    isolatedLiqPrice !== null && isolatedLiqPrice !== undefined && Number.isFinite(isolatedLiqPrice);
  const hasSl = stopLoss !== null && Number.isFinite(stopLoss);

  if (side === 'LONG') {
    // 1. Gap-through open: compare ISO_LIQ vs STOP_LOSS strictly by whichever triggers first
    //    along the downward price path (higher trigger price wins; tie -> ISO_LIQ).
    const liqGap = hasLiq && barOpen <= isolatedLiqPrice!;
    const slGap = hasSl && barOpen <= stopLoss!;
    if (liqGap && slGap) {
      return isolatedLiqPrice! >= stopLoss!
        ? { triggered: true, exitReason: 'ISO_LIQ', fillPrice: barOpen }
        : { triggered: true, exitReason: 'STOP_LOSS', fillPrice: barOpen };
    }
    if (liqGap) {
      return { triggered: true, exitReason: 'ISO_LIQ', fillPrice: barOpen };
    }
    if (slGap) {
      return { triggered: true, exitReason: 'STOP_LOSS', fillPrice: barOpen };
    }

    // 2. Intrabar hit: strictly compare ISO_LIQ vs STOP_LOSS along downward bar path
    //    (higher price triggers first; tie -> ISO_LIQ) before TP.
    const liqHit = hasLiq && barLow <= isolatedLiqPrice!;
    const slHit = hasSl && barLow <= stopLoss!;
    if (liqHit && slHit) {
      return isolatedLiqPrice! >= stopLoss!
        ? { triggered: true, exitReason: 'ISO_LIQ', fillPrice: isolatedLiqPrice! }
        : { triggered: true, exitReason: 'STOP_LOSS', fillPrice: stopLoss! };
    }
    if (liqHit) {
      return { triggered: true, exitReason: 'ISO_LIQ', fillPrice: isolatedLiqPrice! };
    }
    if (slHit) {
      return { triggered: true, exitReason: 'STOP_LOSS', fillPrice: stopLoss! };
    }

    // 3. Take-profit gap or intrabar hit
    if (takeProfit !== null && barOpen >= takeProfit) {
      return { triggered: true, exitReason: 'TAKE_PROFIT', fillPrice: barOpen };
    }
    if (takeProfit !== null && barHigh >= takeProfit) {
      return { triggered: true, exitReason: 'TAKE_PROFIT', fillPrice: takeProfit };
    }
    return { triggered: false, exitReason: null, fillPrice: null };
  }

  // SHORT side (adverse price moves upward from barOpen to barHigh: lower trigger price wins; tie -> ISO_LIQ)
  const liqGap = hasLiq && barOpen >= isolatedLiqPrice!;
  const slGap = hasSl && barOpen >= stopLoss!;
  if (liqGap && slGap) {
    return isolatedLiqPrice! <= stopLoss!
      ? { triggered: true, exitReason: 'ISO_LIQ', fillPrice: barOpen }
      : { triggered: true, exitReason: 'STOP_LOSS', fillPrice: barOpen };
  }
  if (liqGap) {
    return { triggered: true, exitReason: 'ISO_LIQ', fillPrice: barOpen };
  }
  if (slGap) {
    return { triggered: true, exitReason: 'STOP_LOSS', fillPrice: barOpen };
  }

  const liqHit = hasLiq && barHigh >= isolatedLiqPrice!;
  const slHit = hasSl && barHigh >= stopLoss!;
  if (liqHit && slHit) {
    return isolatedLiqPrice! <= stopLoss!
      ? { triggered: true, exitReason: 'ISO_LIQ', fillPrice: isolatedLiqPrice! }
      : { triggered: true, exitReason: 'STOP_LOSS', fillPrice: stopLoss! };
  }
  if (liqHit) {
    return { triggered: true, exitReason: 'ISO_LIQ', fillPrice: isolatedLiqPrice! };
  }
  if (slHit) {
    return { triggered: true, exitReason: 'STOP_LOSS', fillPrice: stopLoss! };
  }

  if (takeProfit !== null && barOpen <= takeProfit) {
    return { triggered: true, exitReason: 'TAKE_PROFIT', fillPrice: barOpen };
  }
  if (takeProfit !== null && barLow <= takeProfit) {
    return { triggered: true, exitReason: 'TAKE_PROFIT', fillPrice: takeProfit };
  }
  return { triggered: false, exitReason: null, fillPrice: null };
}

/**
 * Applies optional per-coin altcoin short capacity cap (e.g. $250k-$500k per slot above $5M-$10M equity).
 */
export function applyAltcoinShortCapacityCap(params: {
  symbol: string;
  desiredNotionalUsdt: number;
  totalPortfolioEquityUsdt: number;
  capConfig: UtaAltcoinShortCapConfig;
}): { notionalUsdt: number; capped: boolean } {
  const sym = params.symbol.toUpperCase();
  if (
    !params.capConfig.enabled ||
    sym === 'BTCUSDT' ||
    params.totalPortfolioEquityUsdt <= params.capConfig.activateAboveEquityUsdt
  ) {
    return { notionalUsdt: params.desiredNotionalUsdt, capped: false };
  }
  if (params.desiredNotionalUsdt > params.capConfig.maxNotionalPerSlotUsdt) {
    return {
      notionalUsdt: params.capConfig.maxNotionalPerSlotUsdt,
      capped: true,
    };
  }
  return { notionalUsdt: params.desiredNotionalUsdt, capped: false };
}

function filterLiquid4hUniverse<
  T extends { symbol: string; ageBars: number; qvMed20: number | null },
>(
  symbols: readonly T[],
  config: { minAgeBars: number; minQvMed20Usdt: number; topNByQvMed20: number }
): T[] {
  return symbols
    .filter(
      (s) =>
        !isTradFiOrNonCryptoSymbol(s.symbol) &&
        s.ageBars >= config.minAgeBars &&
        s.qvMed20 !== null &&
        s.qvMed20 >= config.minQvMed20Usdt
    )
    .sort((a, b) => (b.qvMed20 ?? 0) - (a.qvMed20 ?? 0))
    .slice(0, config.topNByQvMed20);
}

/**
 * Evaluates Trend_L (I12_180p) entry candidates strictly causally at closed bar index `idx`.
 * Signal uses bar `idx` (i.e. close[t-1]) so execution occurs at open[t] = open[idx+1].
 */
export function evaluateTrendLCandidates(params: {
  config: TrendLSleeveConfig;
  idx: number;
  btcClose: number;
  btcEma100Curr: number | null;
  btcEma100Prev5: number | null;
  symbols: Array<{
    symbol: string;
    bar: UtaBar;
    ageBars: number;
    qvMed20: number | null;
    dh34: number | null;
    ema100: number | null;
    atr20: number | null;
    premStat: CausalPremStat | null;
  }>;
}): RankedCandidate[] {
  const { config, btcClose, btcEma100Curr, btcEma100Prev5 } = params;
  if (!config.enabled) return [];
  if (btcEma100Curr === null || btcEma100Prev5 === null) return [];
  // BTC > EMA(100) rising (vs 5 bars ago)
  if (!(btcClose > btcEma100Curr && btcEma100Curr > btcEma100Prev5)) {
    return [];
  }

  // Filter eligible universe: age >= 120 bars & qv_med20 >= $10M, then Top-5 by qv_med20
  const liquid = filterLiquid4hUniverse(params.symbols, config);

  const candidates: RankedCandidate[] = [];
  for (const s of liquid) {
    if (s.dh34 === null || s.ema100 === null || s.atr20 === null || s.qvMed20 === null) continue;
    const premAvg6 = s.premStat?.premAvg6 ?? null;
    if (premAvg6 === null) continue;

    const cl = s.bar.close;
    const entryCond =
      cl > s.dh34 && cl > s.ema100 && premAvg6 <= config.entryPremAvg6Max;
    if (!entryCond) continue;

    const atr20Pct = s.atr20 / cl;
    const score = Math.log(1 + s.qvMed20) / Math.max(atr20Pct, 0.005);
    candidates.push({
      symbol: s.symbol,
      score,
      close: cl,
      atr20: s.atr20,
      qvMed20: s.qvMed20,
      premAvg6,
      premZ540: s.premStat?.premZ540 ?? null,
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates;
}

/**
 * Evaluates Trend_L exit condition at closed bar:
 * SuperTrend(20, 3.4) < 0 OR (prem_avg6 >= +12bp & cl < EMA(20)).
 */
export function evaluateTrendLExit(params: {
  config: TrendLSleeveConfig;
  close: number;
  ema20: number | null;
  superTrendDir: 1 | -1 | 0;
  premAvg6: number | null;
}): { shouldExit: boolean; reason: string | null } {
  if (params.superTrendDir < 0) {
    return { shouldExit: true, reason: 'SUPERTREND_20_34_FLIP' };
  }
  if (
    params.premAvg6 !== null &&
    params.ema20 !== null &&
    params.premAvg6 >= params.config.exitPremAvg6Min &&
    params.close < params.ema20
  ) {
    return { shouldExit: true, reason: 'PREM_AVG6_HEAT_AND_BELOW_EMA20' };
  }
  return { shouldExit: false, reason: null };
}

/**
 * Evaluates FLSH_R2 entry candidates strictly causally at closed 4H bar:
 * Top-10 (>= $10M, age >= 120 bars),
 * any(prem_low <= -0.15%, 3) & cl > op & (cl - lo)/(hi - lo) >= 0.55 & cl > EMA(20) & BTC > EMA(200).
 */
export function evaluateFlshR2Candidates(params: {
  config: FlshR2SleeveConfig;
  btcClose: number;
  btcEma200: number | null;
  symbols: Array<{
    symbol: string;
    bar: UtaBar;
    ageBars: number;
    qvMed20: number | null;
    ema20: number | null;
    atr20: number | null;
    premStat: CausalPremStat | null;
  }>;
}): RankedCandidate[] {
  const { config, btcClose, btcEma200 } = params;
  if (!config.enabled || btcEma200 === null || !(btcClose > btcEma200)) return [];

  const liquid = filterLiquid4hUniverse(params.symbols, config);

  const candidates: RankedCandidate[] = [];
  for (const s of liquid) {
    if (s.ema20 === null || s.atr20 === null || s.qvMed20 === null) continue;
    const premLowMin3 = s.premStat?.premLowMin3 ?? null;
    if (premLowMin3 === null || premLowMin3 > config.premLowThreshold) continue;

    const { open: op, high: hi, low: lo, close: cl } = s.bar;
    const range = hi - lo;
    const closePos = range > 0 ? (cl - lo) / range : 0;
    if (cl > op && closePos >= config.minClosePositionInBar && cl > s.ema20) {
      // Deeper negative premium flush ranks highest
      candidates.push({
        symbol: s.symbol,
        score: -premLowMin3,
        close: cl,
        atr20: s.atr20,
        qvMed20: s.qvMed20,
        premAvg6: s.premStat?.premAvg6 ?? null,
        premZ540: s.premStat?.premZ540 ?? null,
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates;
}

export function evaluateFlshR2Exit(params: {
  config: FlshR2SleeveConfig;
  superTrendDir: 1 | -1 | 0;
  premAvg6: number | null;
}): { shouldExit: boolean; reason: string | null } {
  if (params.superTrendDir < 0) {
    return { shouldExit: true, reason: 'SUPERTREND_20_34_FLIP' };
  }
  if (params.premAvg6 !== null && params.premAvg6 >= params.config.exitPremAvg6Min) {
    return { shouldExit: true, reason: 'PREM_AVG6_MEAN_REVERT' };
  }
  return { shouldExit: false, reason: null };
}

/**
 * Evaluates FLSH_Z25 entry candidates strictly causally at closed 4H bar:
 * Same filters as FLSH_R2 with any(prem_z540 <= -2.5, 3).
 */
export function evaluateFlshZ25Candidates(params: {
  config: FlshZ25SleeveConfig;
  btcClose: number;
  btcEma200: number | null;
  symbols: Array<{
    symbol: string;
    bar: UtaBar;
    ageBars: number;
    qvMed20: number | null;
    ema20: number | null;
    atr20: number | null;
    premStat: CausalPremStat | null;
  }>;
}): RankedCandidate[] {
  const { config, btcClose, btcEma200 } = params;
  if (!config.enabled || btcEma200 === null || !(btcClose > btcEma200)) return [];

  const liquid = filterLiquid4hUniverse(params.symbols, config);

  const candidates: RankedCandidate[] = [];
  for (const s of liquid) {
    if (s.ema20 === null || s.atr20 === null || s.qvMed20 === null) continue;
    const premZMin3 = s.premStat?.premZ540Min3 ?? null;
    if (premZMin3 === null || premZMin3 > config.premZ540EntryThreshold) continue;

    const { open: op, high: hi, low: lo, close: cl } = s.bar;
    const range = hi - lo;
    const closePos = range > 0 ? (cl - lo) / range : 0;
    if (cl > op && closePos >= config.minClosePositionInBar && cl > s.ema20) {
      candidates.push({
        symbol: s.symbol,
        score: -premZMin3,
        close: cl,
        atr20: s.atr20,
        qvMed20: s.qvMed20,
        premAvg6: s.premStat?.premAvg6 ?? null,
        premZ540: s.premStat?.premZ540 ?? null,
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates;
}

export function evaluateFlshZ25Exit(params: {
  config: FlshZ25SleeveConfig;
  close: number;
  ema20: number | null;
  superTrendDir: 1 | -1 | 0;
  premZ540: number | null;
}): { shouldExit: boolean; reason: string | null } {
  if (params.superTrendDir < 0) {
    return { shouldExit: true, reason: 'SUPERTREND_20_34_FLIP' };
  }
  if (
    params.premZ540 !== null &&
    params.ema20 !== null &&
    params.premZ540 >= params.config.exitPremZ540Min &&
    params.close < params.ema20
  ) {
    return { shouldExit: true, reason: 'PREM_Z540_OVERHEAT_AND_BELOW_EMA20' };
  }
  return { shouldExit: false, reason: null };
}

/**
 * Unified 4H sleeve exit dispatcher for Trend_L, FLSH_R2, and FLSH_Z25.
 */
export function evaluate4hSleeveExit(params: {
  sleeveId: 'TREND_L' | 'FLSH_R2' | 'FLSH_Z25';
  spec: UtaPortfolioSpec;
  close: number;
  ema20: number | null;
  superTrendDir: 1 | -1 | 0;
  premAvg6: number | null;
  premZ540: number | null;
}): { shouldExit: boolean; reason: string | null } {
  if (params.sleeveId === 'TREND_L') {
    return evaluateTrendLExit({
      config: params.spec.sleeves.TREND_L,
      close: params.close,
      ema20: params.ema20,
      superTrendDir: params.superTrendDir,
      premAvg6: params.premAvg6,
    });
  }
  if (params.sleeveId === 'FLSH_R2') {
    return evaluateFlshR2Exit({
      config: params.spec.sleeves.FLSH_R2,
      superTrendDir: params.superTrendDir,
      premAvg6: params.premAvg6,
    });
  }
  return evaluateFlshZ25Exit({
    config: params.spec.sleeves.FLSH_Z25,
    close: params.close,
    ema20: params.ema20,
    superTrendDir: params.superTrendDir,
    premZ540: params.premZ540,
  });
}

/**
 * Evaluates IDLS-v3 (tp35) daily 00:00 UTC short candidates:
 * Pure crypto (>= $10M/d, age >= 5d, spread <= 10bp, excl BTC), max 10 slots x 10%.
 * Top-10 24h losers & BTC 24h >= 0% & EMA(20) < EMA(50) & cl < EMA(20) & fund_24h >= -0.25%/d.
 */
export function evaluateIdlsV3Candidates(params: {
  config: IdlsV3SleeveConfig;
  btcRet24h: number;
  symbols: Array<{
    symbol: string;
    bar: UtaBar;
    prevClose: number | null;
    ageDays: number;
    ema20: number | null;
    ema50: number | null;
  }>;
}): ShortSlotCandidate[] {
  const { config, btcRet24h } = params;
  if (!config.enabled || !Number.isFinite(btcRet24h) || btcRet24h < config.btcRet24hMin) {
    return [];
  }

  // First determine eligible pure crypto universe & rank by 24h losers (most negative ret24h first)
  const eligible: Array<{
    symbol: string;
    bar: UtaBar;
    ret24h: number;
    ema20: number | null;
    ema50: number | null;
    spreadBps: number;
    funding24h: number;
  }> = [];

  for (const s of params.symbols) {
    const sym = s.symbol.toUpperCase();
    if (config.excludeBtc && sym === 'BTCUSDT') continue;
    if (isTradFiOrNonCryptoSymbol(sym)) continue;
    if (s.ageDays < config.minAgeDays) continue;
    if (s.bar.quoteVolume < config.minDailyQvUsdt) continue;
    const spreadBps = s.bar.spreadBps ?? 4;
    if (spreadBps > config.maxSpreadBps) continue;
    if (s.prevClose === null || s.prevClose <= 0) continue;

    const ret24h = s.bar.close / s.prevClose - 1;
    eligible.push({
      symbol: sym,
      bar: s.bar,
      ret24h,
      ema20: s.ema20,
      ema50: s.ema50,
      spreadBps,
      funding24h: s.bar.funding24h ?? 0,
    });
  }

  // Top-10 24h losers
  eligible.sort((a, b) => a.ret24h - b.ret24h);
  const top10Losers = eligible.slice(0, config.maxSlots);

  const passed: ShortSlotCandidate[] = [];
  for (const item of top10Losers) {
    if (item.ema20 === null || item.ema50 === null) continue;
    if (
      item.ema20 < item.ema50 &&
      item.bar.close < item.ema20 &&
      item.funding24h >= config.minFunding24hRate
    ) {
      passed.push({
        symbol: item.symbol,
        score: -item.ret24h, // bigger drop = higher priority
        close: item.bar.close,
        ret24h: item.ret24h,
        funding24h: item.funding24h,
        spreadBps: item.spreadBps,
        dailyQv: item.bar.quoteVolume,
      });
    }
  }
  return passed;
}

/**
 * Evaluates PFADE (80_bg0) daily 00:00 UTC short candidates:
 * Pure crypto (>= $5M/d, age >= 5d, excl BTC), max 10 slots x 10%.
 * hi_7d / prev_lo_7d - 1 >= +80% & ret_1d < -5% & cl <= 0.85 * hi_7d & BTC 24h >= 0% & fund_24h >= -0.25%/d.
 */
export function evaluatePfadeCandidates(params: {
  config: PfadeSleeveConfig;
  btcRet24h: number;
  symbols: Array<{
    symbol: string;
    bar: UtaBar;
    prevClose: number | null;
    ageDays: number;
    hi7d: number | null;
    prevLo7d: number | null;
  }>;
}): ShortSlotCandidate[] {
  const { config, btcRet24h } = params;
  if (!config.enabled || !Number.isFinite(btcRet24h) || btcRet24h < config.btcRet24hMin) {
    return [];
  }

  const passed: ShortSlotCandidate[] = [];
  for (const s of params.symbols) {
    const sym = s.symbol.toUpperCase();
    if (config.excludeBtc && sym === 'BTCUSDT') continue;
    if (isTradFiOrNonCryptoSymbol(sym)) continue;
    if (s.ageDays < config.minAgeDays) continue;
    if (s.bar.quoteVolume < config.minDailyQvUsdt) continue;
    if (
      s.prevClose === null ||
      s.prevClose <= 0 ||
      s.hi7d === null ||
      s.prevLo7d === null ||
      s.prevLo7d <= 0
    ) {
      continue;
    }

    const pumpRatio = s.hi7d / s.prevLo7d - 1;
    const ret1d = s.bar.close / s.prevClose - 1;
    const funding24h = s.bar.funding24h ?? 0;

    if (
      pumpRatio >= config.pumpRatioMin &&
      ret1d < config.ret1dMax &&
      s.bar.close <= config.closeMaxOfHi7d * s.hi7d &&
      funding24h >= config.minFunding24hRate
    ) {
      passed.push({
        symbol: sym,
        score: pumpRatio,
        close: s.bar.close,
        ret24h: ret1d,
        funding24h,
        spreadBps: s.bar.spreadBps ?? 6,
        dailyQv: s.bar.quoteVolume,
      });
    }
  }

  passed.sort((a, b) => b.score - a.score);
  return passed.slice(0, config.maxSlots);
}

/**
 * Evaluates live/backtest funding & hold exit rules for IDLS-v3 and PFADE short slots.
 */
export function evaluateDailyShortForceExit(params: {
  holdDays: number;
  maxHoldDays: number;
  funding24h: number;
  forceExitFunding24hRate: number;
  cumulativeFundingBleedPct: number; // e.g. -2.1 means -2.1% equity/notional funding bleed
  live1hFundingBleedExitPct: number;
}): { shouldExit: boolean; reason: string | null } {
  if (params.funding24h < params.forceExitFunding24hRate) {
    return { shouldExit: true, reason: 'FUNDING_24H_FORCE_EXIT' };
  }
  if (params.cumulativeFundingBleedPct <= params.live1hFundingBleedExitPct) {
    return { shouldExit: true, reason: 'LIVE_1H_FUNDING_BLEED_EXIT' };
  }
  if (params.holdDays >= params.maxHoldDays) {
    return { shouldExit: true, reason: 'TIME_STOP_21D' };
  }
  return { shouldExit: false, reason: null };
}

/**
 * Evaluates XS_14d cross-sectional L/S rebalance (strictly every 3 UTC days):
 * - 7d med qv >= $10M/d, age >= 30d
 * - Rank: ret_14d / max(std_14d, 0.01)
 * - Long Top-5 (50% of sleeve) + Short Bottom-5 (50% of sleeve, excl BTC, skip fund_24h < -0.40%/d)
 * - No per-coin SL
 */
export function evaluateXs14dRebalance(params: {
  config: Xs14dSleeveConfig;
  sleeveNotionalUsdt: number;
  totalPortfolioEquityUsdt: number;
  shortCapConfig: UtaAltcoinShortCapConfig;
  symbols: Array<{
    symbol: string;
    ageDays: number;
    med7dQv: number | null;
    ret14d: number | null;
    std14d: number | null;
    funding24h: number;
  }>;
}): Xs14dRebalancePlan {
  const { config, sleeveNotionalUsdt } = params;
  if (!config.enabled || sleeveNotionalUsdt <= 0) {
    return { longs: [], shorts: [], shortCapTriggers: 0 };
  }

  const ranked = params.symbols
    .filter(
      (s) =>
        !isTradFiOrNonCryptoSymbol(s.symbol) &&
        s.ageDays >= config.minAgeDays &&
        s.med7dQv !== null &&
        s.med7dQv >= config.minMed7dQvUsdt &&
        s.ret14d !== null &&
        s.std14d !== null &&
        Number.isFinite(s.ret14d) &&
        Number.isFinite(s.std14d)
    )
    .map((s) => ({
      symbol: s.symbol.toUpperCase(),
      score: (s.ret14d as number) / Math.max(s.std14d as number, config.stdFloor),
      funding24h: s.funding24h,
    }));

  if (ranked.length === 0) {
    return { longs: [], shorts: [], shortCapTriggers: 0 };
  }

  const desc = ranked.slice().sort((a, b) => b.score - a.score);
  const longPicks = desc.slice(0, config.longTopN);
  const longSelectedSet = new Set(longPicks.map((p) => p.symbol));

  const ascForShorts = ranked
    .filter((s) => {
      if (longSelectedSet.has(s.symbol)) return false;
      if (config.excludeBtcFromShort && s.symbol === 'BTCUSDT') return false;
      if (s.funding24h < config.skipShortFunding24hBelow) return false;
      return true;
    })
    .sort((a, b) => a.score - b.score);

  const shortPicks = ascForShorts.slice(0, config.shortBottomN);

  const longNotionalPerSlot =
    longPicks.length > 0 ? (sleeveNotionalUsdt * config.longLegShare) / longPicks.length : 0;
  const shortNotionalPerSlot =
    shortPicks.length > 0 && config.shortBottomN > 0
      ? (sleeveNotionalUsdt * config.shortLegShare) / config.shortBottomN
      : 0;

  let shortCapTriggers = 0;
  const shorts = shortPicks.map((p) => {
    const capRes = applyAltcoinShortCapacityCap({
      symbol: p.symbol,
      desiredNotionalUsdt: shortNotionalPerSlot,
      totalPortfolioEquityUsdt: params.totalPortfolioEquityUsdt,
      capConfig: params.shortCapConfig,
    });
    if (capRes.capped) shortCapTriggers += 1;
    return {
      symbol: p.symbol,
      score: p.score,
      targetNotionalUsdt: Number(capRes.notionalUsdt.toFixed(2)),
      capped: capRes.capped,
    };
  });

  const longs = longPicks.map((p) => ({
    symbol: p.symbol,
    score: p.score,
    targetNotionalUsdt: Number(longNotionalPerSlot.toFixed(2)),
  }));

  return { longs, shorts, shortCapTriggers };
}

/**
 * Checks whether a UTC day index triggers an XS_14d rebalance (every `rebalanceEveryDays` = 3d).
 */
export function isXs14dRebalanceDay(dayIndex: number, rebalanceEveryDays: number = 3): boolean {
  return dayIndex >= 0 && dayIndex % Math.max(1, rebalanceEveryDays) === 0;
}

/**
 * Computes daily 00:00 UTC portfolio rebalance fee and 12% USDT borrow APR accrual.
 */
export function computeDailyRebalanceAndBorrowCosts(params: {
  rebalanceTurnoverUsdt: number;
  rebalanceFeeBps: number;
  usdtCashBalance: number;
  usdtBorrowAprPct: number;
}): {
  rebalanceFeeUsdt: number;
  borrowedUsdt: number;
  dailyBorrowInterestUsdt: number;
} {
  const feeRate = Math.max(0, params.rebalanceFeeBps) / 10_000;
  const rebalanceFeeUsdt = Math.max(0, params.rebalanceTurnoverUsdt) * feeRate;
  const borrowedUsdt = params.usdtCashBalance < 0 ? Math.abs(params.usdtCashBalance) : 0;
  const dailyBorrowInterestUsdt = borrowedUsdt * (Math.max(0, params.usdtBorrowAprPct) / 100 / 365);

  return {
    rebalanceFeeUsdt: Number(rebalanceFeeUsdt.toFixed(4)),
    borrowedUsdt: Number(borrowedUsdt.toFixed(2)),
    dailyBorrowInterestUsdt: Number(dailyBorrowInterestUsdt.toFixed(4)),
  };
}

/**
 * Helper summarizing enabled sleeve weights and mandatory portfolio risk warnings.
 */
export function buildUtaSafetyWarnings(spec: UtaPortfolioSpec): Array<{
  severity: 'WARNING' | 'CRITICAL';
  title: string;
  message: string;
}> {
  const warnings: Array<{ severity: 'WARNING' | 'CRITICAL'; title: string; message: string }> = [
    {
      severity: 'CRITICAL',
      title: 'CROSS Margin & Uncapped Stop-Loss Notice',
      message:
        'IDLS-v3, PFADE, FLSH_R2, and FLSH_Z25 execute on CROSS margin; XS_14d and Spot BTC carry NO per-coin stop-loss. Bind a dedicated Bybit subaccount only.',
    },
  ];

  if (spec.sleeves.FLSH_Z25.enabled) {
    warnings.push({
      severity: 'WARNING',
      title: 'FLSH_Z25 Small Sample Advisory',
      message: 'FLSH_Z25 has small sample size (n=37) and negative in-sample return (-8.6%).',
    });
  }
  if (spec.sleeves.PFADE.enabled) {
    warnings.push({
      severity: 'WARNING',
      title: 'PFADE Tail-Squeeze History',
      message: 'PFADE lost -84.4% in 2021 on Binance proxy during parabolic altcoin squeezes.',
    });
  }
  if (spec.sleeves.TREND_L.enabled) {
    warnings.push({
      severity: 'WARNING',
      title: 'Trend_L Local Leverage & Probe MMR Buffer',
      message: `Trend_L uses local ${spec.sleeves.TREND_L.leverageTierPrimary}x/${spec.sleeves.TREND_L.leverageTierSecondary}x isolated leverage (${spec.sleeves.TREND_L.isolatedMarginCapPct}% cap, mmr=${spec.sleeves.TREND_L.mmr}) with ${spec.sleeves.TREND_L.probeMmrBufferMult.toFixed(1)}x SL probe MMR safety buffer on u1..u3.`,
    });
  }

  return warnings;
}
