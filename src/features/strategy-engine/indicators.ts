import type {
  Candle,
  EngineType,
  IndicatorSnapshot,
  PositionSide,
  SignalDirection,
} from '../../../shared/schemas/trading';

export interface StrategyAction {
  action: 'OPEN_LONG' | 'OPEN_SHORT' | 'EXIT_TO_FLAT' | 'HOLD';
  reason: string;
  rawSignal: SignalDirection;
  nextLockoutDirection: PositionSide | null;
}

/**
 * Computes Exponential Moving Average (EMA) strictly on a closed price series.
 * Uses SMA of the first `period` closes as the initial seed (index `period - 1`),
 * then standard multiplier `k = 2 / (period + 1)`.
 */
export function calculateEMA(values: readonly number[], period: number): Array<number | null> {
  const result: Array<number | null> = new Array(values.length).fill(null);
  if (period <= 0 || values.length < period) {
    return result;
  }

  let sum = 0;
  for (let i = 0; i < period; i += 1) {
    sum += values[i];
  }
  let prevEma = sum / period;
  result[period - 1] = prevEma;

  const multiplier = 2 / (period + 1);
  for (let i = period; i < values.length; i += 1) {
    prevEma = (values[i] - prevEma) * multiplier + prevEma;
    result[i] = prevEma;
  }

  return result;
}

/**
 * Computes Wilder's Average True Range (ATR) strictly on closed OHLC candles.
 * True Range:
 *  - bar 0: high - low
 *  - bar i > 0: max(high - low, |high - prevClose|, |low - prevClose|)
 * First ATR at index `period - 1` is SMA of first `period` True Ranges,
 * followed by Wilder smoothing: ATR_i = (ATR_{i-1} * (period - 1) + TR_i) / period.
 */
export function calculateWilderATR(
  candles: readonly Candle[],
  period: number = 14
): Array<number | null> {
  const result: Array<number | null> = new Array(candles.length).fill(null);
  if (period <= 0 || candles.length < period) {
    return result;
  }

  const trueRanges: number[] = new Array(candles.length);
  for (let i = 0; i < candles.length; i += 1) {
    const c = candles[i];
    if (i === 0) {
      trueRanges[i] = c.high - c.low;
    } else {
      const prevClose = candles[i - 1].close;
      const hl = c.high - c.low;
      const hc = Math.abs(c.high - prevClose);
      const lc = Math.abs(c.low - prevClose);
      trueRanges[i] = Math.max(hl, hc, lc);
    }
  }

  let initialSum = 0;
  for (let i = 0; i < period; i += 1) {
    initialSum += trueRanges[i];
  }
  let prevAtr = initialSum / period;
  result[period - 1] = prevAtr;

  for (let i = period; i < candles.length; i += 1) {
    prevAtr = (prevAtr * (period - 1) + trueRanges[i]) / period;
    result[i] = prevAtr;
  }

  return result;
}

export interface KeltnerBandsPoint {
  ema: number | null;
  atr: number | null;
  upper: number | null;
  lower: number | null;
}

/**
 * Computes Keltner Channel: EMA(emaPeriod) ± atrMultiplier * Wilder ATR(atrPeriod).
 */
export function calculateKeltner(
  candles: readonly Candle[],
  emaPeriod: number = 20,
  atrPeriod: number = 14,
  atrMultiplier: number = 2.0
): KeltnerBandsPoint[] {
  const closes = candles.map((c) => c.close);
  const emaSeries = calculateEMA(closes, emaPeriod);
  const atrSeries = calculateWilderATR(candles, atrPeriod);

  return candles.map((_, i) => {
    const ema = emaSeries[i];
    const atr = atrSeries[i];
    if (ema === null || atr === null) {
      return { ema, atr, upper: null, lower: null };
    }
    return {
      ema,
      atr,
      upper: ema + atrMultiplier * atr,
      lower: ema - atrMultiplier * atr,
    };
  });
}

export interface SupertrendPoint {
  value: number | null;
  direction: SignalDirection;
  finalUpper: number | null;
  finalLower: number | null;
}

/**
 * Computes Supertrend(period=14, multiplier=4.0) using Wilder ATR.
 * Direction: +1 (bullish, trailing support = finalLower), -1 (bearish, trailing resistance = finalUpper), 0 (warmup).
 */
export function calculateSupertrend(
  candles: readonly Candle[],
  period: number = 14,
  multiplier: number = 4.0
): SupertrendPoint[] {
  const atrSeries = calculateWilderATR(candles, period);
  const result: SupertrendPoint[] = [];

  let prevFinalUpper: number | null = null;
  let prevFinalLower: number | null = null;
  let prevDirection: SignalDirection = 0;

  for (let i = 0; i < candles.length; i += 1) {
    const c = candles[i];
    const atr = atrSeries[i];

    if (atr === null) {
      result.push({
        value: null,
        direction: 0,
        finalUpper: null,
        finalLower: null,
      });
      continue;
    }

    const hl2 = (c.high + c.low) / 2;
    const basicUpper = hl2 + multiplier * atr;
    const basicLower = hl2 - multiplier * atr;

    if (prevFinalUpper === null || prevFinalLower === null || prevDirection === 0) {
      const initialDir: SignalDirection = c.close >= hl2 ? 1 : -1;
      prevFinalUpper = basicUpper;
      prevFinalLower = basicLower;
      prevDirection = initialDir;
      result.push({
        value: initialDir === 1 ? basicLower : basicUpper,
        direction: initialDir,
        finalUpper: basicUpper,
        finalLower: basicLower,
      });
      continue;
    }

    const prevClose = candles[i - 1].close;
    const finalUpper: number =
      basicUpper < prevFinalUpper || prevClose > prevFinalUpper ? basicUpper : prevFinalUpper;
    const finalLower: number =
      basicLower > prevFinalLower || prevClose < prevFinalLower ? basicLower : prevFinalLower;

    let direction: SignalDirection = prevDirection;
    if (prevDirection === -1 && c.close > finalUpper) {
      direction = 1;
    } else if (prevDirection === 1 && c.close < finalLower) {
      direction = -1;
    }

    const value = direction === 1 ? finalLower : finalUpper;

    prevFinalUpper = finalUpper;
    prevFinalLower = finalLower;
    prevDirection = direction;

    result.push({
      value,
      direction,
      finalUpper,
      finalLower,
    });
  }

  return result;
}

/**
 * Filters to strictly confirmed (closed) candles sorted chronologically to guarantee zero look-ahead bias.
 */
export function filterConfirmedClosedCandles(candles: readonly Candle[]): Candle[] {
  return candles
    .filter((c) => c.confirmed)
    .slice()
    .sort((a, b) => a.openTime - b.openTime);
}

/**
 * Computes full indicator series strictly on confirmed closed candles.
 * Any unclosed/forming candle is completely ignored to prevent look-ahead bias.
 */
export function computeSeriesIndicators(candles: readonly Candle[]): IndicatorSnapshot[] {
  const closed = filterConfirmedClosedCandles(candles);
  if (closed.length === 0) {
    return [];
  }

  const closes = closed.map((c) => c.close);
  const keltner = calculateKeltner(closed, 20, 14, 2.0);
  const supertrend = calculateSupertrend(closed, 14, 4.0);
  const ema200 = calculateEMA(closes, 200);

  return closed.map((c, i) => {
    const k = keltner[i];
    const st = supertrend[i];
    const e200 = ema200[i];

    let rawSignalA: SignalDirection = 0;
    if (k.upper !== null && k.lower !== null) {
      if (c.close > k.upper) {
        rawSignalA = 1;
      } else if (c.close < k.lower) {
        rawSignalA = -1;
      }
    }

    let rawSignalB: SignalDirection = 0;
    if (e200 !== null && st.direction !== 0) {
      if (st.direction === 1 && c.close > e200) {
        rawSignalB = 1;
      } else if (st.direction === -1 && c.close < e200) {
        rawSignalB = -1;
      }
    }

    return {
      timestamp: c.openTime,
      close: c.close,
      ema20: k.ema,
      atr14: k.atr,
      keltnerUpper: k.upper,
      keltnerLower: k.lower,
      ema200: e200,
      supertrendValue: st.value,
      supertrendDir: st.direction,
      rawSignalA,
      rawSignalB,
    };
  });
}

/**
 * Resolves lockout clearance: if locked out in LONG, clears when rawSignal resets to 0 or flips to -1.
 * If locked out in SHORT, clears when rawSignal resets to 0 or flips to +1.
 */
export function updateLockoutState(
  currentLockout: PositionSide | null,
  rawSignal: SignalDirection
): PositionSide | null {
  if (currentLockout === 'LONG' && rawSignal <= 0) {
    return null;
  }
  if (currentLockout === 'SHORT' && rawSignal >= 0) {
    return null;
  }
  return currentLockout;
}

/**
 * Evaluates Engine A (Keltner Breakout L/S) on the latest confirmed closed candle snapshot.
 * - Long entry: flat and close > upper_band (respecting lockout)
 * - Short entry: flat and close < lower_band (respecting lockout)
 * - Signal exit: Long exits when close < EMA(20); Short exits when close > EMA(20)
 */
export function evaluateEngineA(
  snapshot: IndicatorSnapshot,
  currentSide: PositionSide | null,
  lockoutDirection: PositionSide | null
): StrategyAction {
  const { close, ema20, keltnerUpper, keltnerLower, rawSignalA } = snapshot;
  const nextLockout = updateLockoutState(lockoutDirection, rawSignalA);

  if (ema20 === null || keltnerUpper === null || keltnerLower === null) {
    return {
      action: 'HOLD',
      reason: 'Warming up EMA(20) / ATR(14)',
      rawSignal: 0,
      nextLockoutDirection: nextLockout,
    };
  }

  if (currentSide === 'LONG') {
    if (close < ema20) {
      return {
        action: 'EXIT_TO_FLAT',
        reason: `Keltner Long signal exit: close ${close.toFixed(4)} < EMA20 ${ema20.toFixed(4)}`,
        rawSignal: rawSignalA,
        nextLockoutDirection: nextLockout,
      };
    }
    return {
      action: 'HOLD',
      reason: 'Holding Long above EMA(20)',
      rawSignal: rawSignalA,
      nextLockoutDirection: nextLockout,
    };
  }

  if (currentSide === 'SHORT') {
    if (close > ema20) {
      return {
        action: 'EXIT_TO_FLAT',
        reason: `Keltner Short signal exit: close ${close.toFixed(4)} > EMA20 ${ema20.toFixed(4)}`,
        rawSignal: rawSignalA,
        nextLockoutDirection: nextLockout,
      };
    }
    return {
      action: 'HOLD',
      reason: 'Holding Short below EMA(20)',
      rawSignal: rawSignalA,
      nextLockoutDirection: nextLockout,
    };
  }

  // Currently flat
  if (close > keltnerUpper) {
    if (nextLockout === 'LONG') {
      return {
        action: 'HOLD',
        reason: 'Long entry blocked by post-SL/TP re-entry lockout until signal resets',
        rawSignal: rawSignalA,
        nextLockoutDirection: nextLockout,
      };
    }
    return {
      action: 'OPEN_LONG',
      reason: `Keltner Long breakout: close ${close.toFixed(4)} > upper ${keltnerUpper.toFixed(4)}`,
      rawSignal: rawSignalA,
      nextLockoutDirection: nextLockout,
    };
  }

  if (close < keltnerLower) {
    if (nextLockout === 'SHORT') {
      return {
        action: 'HOLD',
        reason: 'Short entry blocked by post-SL/TP re-entry lockout until signal resets',
        rawSignal: rawSignalA,
        nextLockoutDirection: nextLockout,
      };
    }
    return {
      action: 'OPEN_SHORT',
      reason: `Keltner Short breakout: close ${close.toFixed(4)} < lower ${keltnerLower.toFixed(4)}`,
      rawSignal: rawSignalA,
      nextLockoutDirection: nextLockout,
    };
  }

  return {
    action: 'HOLD',
    reason: 'Price inside Keltner bands',
    rawSignal: rawSignalA,
    nextLockoutDirection: nextLockout,
  };
}

/**
 * Evaluates Engine B (Supertrend 14/4.0 + EMA200 L/S) on the latest confirmed closed candle snapshot.
 * - Long entry: Supertrend bullish (+1) AND close > EMA(200)
 * - Short entry: Supertrend bearish (-1) AND close < EMA(200)
 * - Signal exit: Exit to flat whenever Supertrend flips or price crosses against EMA(200)
 */
export function evaluateEngineB(
  snapshot: IndicatorSnapshot,
  currentSide: PositionSide | null,
  lockoutDirection: PositionSide | null
): StrategyAction {
  const { close, ema200, supertrendDir, rawSignalB } = snapshot;
  const nextLockout = updateLockoutState(lockoutDirection, rawSignalB);

  if (ema200 === null || supertrendDir === 0) {
    return {
      action: 'HOLD',
      reason: 'Warming up Supertrend(14,4) / EMA(200)',
      rawSignal: 0,
      nextLockoutDirection: nextLockout,
    };
  }

  if (currentSide === 'LONG') {
    if (supertrendDir !== 1 || close <= ema200) {
      return {
        action: 'EXIT_TO_FLAT',
        reason:
          supertrendDir !== 1
            ? 'Supertrend flipped bearish'
            : `Price crossed below EMA200 (${close.toFixed(4)} <= ${ema200.toFixed(4)})`,
        rawSignal: rawSignalB,
        nextLockoutDirection: nextLockout,
      };
    }
    return {
      action: 'HOLD',
      reason: 'Holding Long with bullish Supertrend above EMA(200)',
      rawSignal: rawSignalB,
      nextLockoutDirection: nextLockout,
    };
  }

  if (currentSide === 'SHORT') {
    if (supertrendDir !== -1 || close >= ema200) {
      return {
        action: 'EXIT_TO_FLAT',
        reason:
          supertrendDir !== -1
            ? 'Supertrend flipped bullish'
            : `Price crossed above EMA200 (${close.toFixed(4)} >= ${ema200.toFixed(4)})`,
        rawSignal: rawSignalB,
        nextLockoutDirection: nextLockout,
      };
    }
    return {
      action: 'HOLD',
      reason: 'Holding Short with bearish Supertrend below EMA(200)',
      rawSignal: rawSignalB,
      nextLockoutDirection: nextLockout,
    };
  }

  // Currently flat
  if (supertrendDir === 1 && close > ema200) {
    if (nextLockout === 'LONG') {
      return {
        action: 'HOLD',
        reason: 'Long entry blocked by post-SL/TP re-entry lockout until signal resets',
        rawSignal: rawSignalB,
        nextLockoutDirection: nextLockout,
      };
    }
    return {
      action: 'OPEN_LONG',
      reason: `Supertrend bullish & close ${close.toFixed(4)} > EMA200 ${ema200.toFixed(4)}`,
      rawSignal: rawSignalB,
      nextLockoutDirection: nextLockout,
    };
  }

  if (supertrendDir === -1 && close < ema200) {
    if (nextLockout === 'SHORT') {
      return {
        action: 'HOLD',
        reason: 'Short entry blocked by post-SL/TP re-entry lockout until signal resets',
        rawSignal: rawSignalB,
        nextLockoutDirection: nextLockout,
      };
    }
    return {
      action: 'OPEN_SHORT',
      reason: `Supertrend bearish & close ${close.toFixed(4)} < EMA200 ${ema200.toFixed(4)}`,
      rawSignal: rawSignalB,
      nextLockoutDirection: nextLockout,
    };
  }

  return {
    action: 'HOLD',
    reason: 'Trend regime and EMA200 not aligned',
    rawSignal: rawSignalB,
    nextLockoutDirection: nextLockout,
  };
}

export function evaluateSleeveSignal(
  engine: EngineType,
  snapshot: IndicatorSnapshot,
  currentSide: PositionSide | null,
  lockoutDirection: PositionSide | null
): StrategyAction {
  return engine === 'KELTNER_BREAKOUT'
    ? evaluateEngineA(snapshot, currentSide, lockoutDirection)
    : evaluateEngineB(snapshot, currentSide, lockoutDirection);
}
