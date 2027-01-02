import type {
  Candle,
  EngineType,
  IndicatorSnapshot,
  PositionSide,
  SignalDirection,
} from '../../../shared/schemas/trading';

export interface OhlcBar {
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface StrategyAction {
  action: 'OPEN_LONG' | 'OPEN_SHORT' | 'EXIT_TO_FLAT' | 'HOLD';
  reason: string;
  rawSignal: SignalDirection;
  nextLockoutDirection: PositionSide | null;
}

/**
 * Computes Exponential Moving Average (EMA) strictly on a closed price series.
 * Uses SMA of the first `period` valid closes as the initial seed, then standard
 * multiplier `k = 2 / (period + 1)`. NaN/gap-safe without altering finite series output.
 */
export function calculateEMA(values: readonly number[], period: number): Array<number | null> {
  const result: Array<number | null> = new Array(values.length).fill(null);
  if (period <= 0 || values.length < period) {
    return result;
  }

  let warmupSum = 0;
  let warmupCount = 0;
  let prevEma: number | null = null;
  const multiplier = 2 / (period + 1);

  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    if (!Number.isFinite(v)) {
      result[i] = null;
      continue;
    }
    if (prevEma === null) {
      warmupSum += v;
      warmupCount += 1;
      if (warmupCount === period) {
        prevEma = warmupSum / period;
        result[i] = prevEma;
      }
    } else {
      prevEma = (v - prevEma) * multiplier + prevEma;
      result[i] = prevEma;
    }
  }

  return result;
}

function isFinitePositive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function isValidCandle(c: OhlcBar): boolean {
  return (
    isFinitePositive(c.open) &&
    isFinitePositive(c.high) &&
    isFinitePositive(c.low) &&
    isFinitePositive(c.close) &&
    c.high >= c.low
  );
}

/**
 * Computes Wilder's Average True Range (ATR) strictly on closed OHLC candles.
 * NaN/gap-safe: corrupt/non-finite candles emit null without poisoning subsequent bars.
 */
export function calculateWilderATR(
  candles: readonly OhlcBar[],
  period: number = 14
): Array<number | null> {
  const result: Array<number | null> = new Array(candles.length).fill(null);
  if (period <= 0 || candles.length < period) {
    return result;
  }

  let prevValidClose: number | null = null;
  let warmupSum = 0;
  let warmupCount = 0;
  let prevAtr: number | null = null;

  for (let i = 0; i < candles.length; i += 1) {
    const c = candles[i];
    if (!isValidCandle(c)) {
      result[i] = null;
      continue;
    }

    const hl = c.high - c.low;
    const tr =
      prevValidClose === null
        ? hl
        : Math.max(hl, Math.abs(c.high - prevValidClose), Math.abs(c.low - prevValidClose));
    prevValidClose = c.close;

    if (!Number.isFinite(tr) || tr < 0) {
      result[i] = null;
      continue;
    }

    if (prevAtr === null) {
      warmupSum += tr;
      warmupCount += 1;
      if (warmupCount === period) {
        prevAtr = warmupSum / period;
        result[i] = prevAtr;
      }
    } else {
      prevAtr = (prevAtr * (period - 1) + tr) / period;
      result[i] = prevAtr;
    }
  }

  return result;
}

export interface DonchianPoint {
  high: number | null;
  low: number | null;
}

/**
 * Computes strictly causal Donchian High/Low over the PRIOR `period` bars [i - period .. i - 1],
 * explicitly excluding bar `i` to guarantee zero look-ahead bias.
 */
export function calculateDonchianCausal(
  candles: readonly OhlcBar[],
  period: number = 34
): DonchianPoint[] {
  const result: DonchianPoint[] = new Array(candles.length);
  for (let i = 0; i < candles.length; i += 1) {
    if (period <= 0 || i < period) {
      result[i] = { high: null, low: null };
      continue;
    }

    let maxHigh = -Infinity;
    let minLow = Infinity;
    let validCount = 0;
    for (let j = i - period; j < i; j += 1) {
      const c = candles[j];
      if (!isValidCandle(c)) continue;
      if (c.high > maxHigh) maxHigh = c.high;
      if (c.low < minLow) minLow = c.low;
      validCount += 1;
    }

    if (validCount === 0 || !Number.isFinite(maxHigh) || !Number.isFinite(minLow)) {
      result[i] = { high: null, low: null };
    } else {
      result[i] = { high: maxHigh, low: minLow };
    }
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
  atr: number | null;
  value: number | null;
  direction: SignalDirection;
  finalUpper: number | null;
  finalLower: number | null;
}

/**
 * Computes Supertrend(period=14, multiplier=4.0) using Wilder ATR.
 * NaN/gap-safe: corrupt/non-finite candles emit neutral null without poisoning
 * subsequent bars' trailing band state.
 */
export function calculateSupertrend(
  candles: readonly OhlcBar[],
  period: number = 14,
  multiplier: number = 4.0
): SupertrendPoint[] {
  const atrSeries = calculateWilderATR(candles, period);
  const result: SupertrendPoint[] = [];

  let prevFinalUpper: number | null = null;
  let prevFinalLower: number | null = null;
  let prevDirection: SignalDirection = 0;
  let prevValidClose: number | null = null;

  for (let i = 0; i < candles.length; i += 1) {
    const c = candles[i];
    const atr = atrSeries[i];

    if (atr === null || !Number.isFinite(atr) || !isValidCandle(c)) {
      result.push({
        atr,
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

    if (
      prevFinalUpper === null ||
      prevFinalLower === null ||
      prevDirection === 0 ||
      prevValidClose === null
    ) {
      const initialDir: SignalDirection = c.close >= hl2 ? 1 : -1;
      prevFinalUpper = basicUpper;
      prevFinalLower = basicLower;
      prevDirection = initialDir;
      prevValidClose = c.close;
      result.push({
        atr,
        value: initialDir === 1 ? basicLower : basicUpper,
        direction: initialDir,
        finalUpper: basicUpper,
        finalLower: basicLower,
      });
      continue;
    }

    const finalUpper: number =
      basicUpper < prevFinalUpper || prevValidClose > prevFinalUpper ? basicUpper : prevFinalUpper;
    const finalLower: number =
      basicLower > prevFinalLower || prevValidClose < prevFinalLower ? basicLower : prevFinalLower;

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
    prevValidClose = c.close;

    result.push({
      atr,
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
  const supertrend34 = calculateSupertrend(closed, 14, 3.4);
  const donchian34 = calculateDonchianCausal(closed, 34);
  const ema200 = calculateEMA(closes, 200);

  return closed.map((c, i) => {
    const k = keltner[i];
    const st = supertrend[i];
    const st34 = supertrend34[i];
    const d34 = donchian34[i];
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

    let rawSignalC: SignalDirection = 0;
    if (d34.high !== null && d34.low !== null && st34.direction !== 0 && e200 !== null) {
      if (c.close > d34.high && st34.direction === 1 && c.close > e200) {
        rawSignalC = 1;
      } else if (c.close < d34.low && st34.direction === -1 && c.close < e200) {
        rawSignalC = -1;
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
      donchianHigh34: d34.high,
      donchianLow34: d34.low,
      supertrend34Value: st34.value,
      supertrend34Dir: st34.direction,
      rawSignalC,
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

export interface EngineCOptions {
  benchmarkClose?: number | null;
  benchmarkEma200?: number | null;
  maxAtrPct?: number | null;
  fundingRate8h?: number | null;
  fundingCap8h?: number | null;
  barsSinceStop?: number | null;
  cooldownBarsAfterStop?: number;
}

/**
 * Evaluates Engine C (D34/ST3.4 ISO 1% Hard-Cap: Causal Donchian 34 + Supertrend(14, 3.4)
 * gated by BTC EMA(200) regime alignment).
 * - Long entry: BTC regime bullish AND close > causal DonchianHigh(34) AND Supertrend(14,3.4) === +1
 * - Short entry: BTC regime bearish AND close < causal DonchianLow(34) AND Supertrend(14,3.4) === -1
 * - Long exit: Supertrend(14,3.4) < +1 OR close < causal DonchianLow(34)
 * - Short exit: Supertrend(14,3.4) > -1 OR close > causal DonchianHigh(34)
 */
export function evaluateEngineC(
  snapshot: IndicatorSnapshot,
  currentSide: PositionSide | null,
  lockoutDirection: PositionSide | null,
  options: EngineCOptions = {}
): StrategyAction {
  const { close, atr14 } = snapshot;
  const donchianHigh34 = snapshot.donchianHigh34 ?? null;
  const donchianLow34 = snapshot.donchianLow34 ?? null;
  const st34Dir: SignalDirection = snapshot.supertrend34Dir ?? 0;

  const regimeClose =
    options.benchmarkClose !== undefined && options.benchmarkClose !== null
      ? options.benchmarkClose
      : close;
  const regimeEma200 =
    options.benchmarkEma200 !== undefined ? options.benchmarkEma200 : snapshot.ema200;

  const regimeLongOk = regimeEma200 !== null && regimeClose > regimeEma200;
  const regimeShortOk = regimeEma200 !== null && regimeClose < regimeEma200;

  let rawSignal: SignalDirection = 0;
  if (donchianHigh34 !== null && donchianLow34 !== null && st34Dir !== 0 && regimeEma200 !== null) {
    if (regimeLongOk && close > donchianHigh34 && st34Dir === 1) {
      rawSignal = 1;
    } else if (regimeShortOk && close < donchianLow34 && st34Dir === -1) {
      rawSignal = -1;
    }
  }

  const nextLockout = updateLockoutState(lockoutDirection, rawSignal);

  if (donchianHigh34 === null || donchianLow34 === null || st34Dir === 0 || regimeEma200 === null) {
    return {
      action: 'HOLD',
      reason: 'Warming up Donchian(34) / Supertrend(14,3.4) / Regime EMA(200)',
      rawSignal: 0,
      nextLockoutDirection: nextLockout,
    };
  }

  if (currentSide === 'LONG') {
    if (st34Dir < 1 || close < donchianLow34) {
      return {
        action: 'EXIT_TO_FLAT',
        reason:
          st34Dir < 1
            ? 'D34/ST3.4 Long exit: Supertrend(14,3.4) flipped bearish'
            : `D34/ST3.4 Long exit: close ${close.toFixed(4)} < DonchianLow34 ${donchianLow34.toFixed(4)}`,
        rawSignal,
        nextLockoutDirection: nextLockout,
      };
    }
    return {
      action: 'HOLD',
      reason: 'Holding Long above DonchianLow(34) with bullish Supertrend(14,3.4)',
      rawSignal,
      nextLockoutDirection: nextLockout,
    };
  }

  if (currentSide === 'SHORT') {
    if (st34Dir > -1 || close > donchianHigh34) {
      return {
        action: 'EXIT_TO_FLAT',
        reason:
          st34Dir > -1
            ? 'D34/ST3.4 Short exit: Supertrend(14,3.4) flipped bullish'
            : `D34/ST3.4 Short exit: close ${close.toFixed(4)} > DonchianHigh34 ${donchianHigh34.toFixed(4)}`,
        rawSignal,
        nextLockoutDirection: nextLockout,
      };
    }
    return {
      action: 'HOLD',
      reason: 'Holding Short below DonchianHigh(34) with bearish Supertrend(14,3.4)',
      rawSignal,
      nextLockoutDirection: nextLockout,
    };
  }

  // Filter checks when flat
  const atrPct = atr14 !== null && close > 0 ? (atr14 / close) * 100 : null;
  if (
    options.maxAtrPct !== undefined &&
    options.maxAtrPct !== null &&
    atrPct !== null &&
    atrPct > options.maxAtrPct
  ) {
    return {
      action: 'HOLD',
      reason: `Blocked by maxAtrPct filter (${atrPct.toFixed(2)}% > ${options.maxAtrPct.toFixed(2)}%)`,
      rawSignal,
      nextLockoutDirection: nextLockout,
    };
  }

  if (
    options.fundingCap8h !== undefined &&
    options.fundingCap8h !== null &&
    options.fundingRate8h !== undefined &&
    options.fundingRate8h !== null &&
    Math.abs(options.fundingRate8h) > options.fundingCap8h
  ) {
    return {
      action: 'HOLD',
      reason: `Blocked by fundingCap8h filter (|${options.fundingRate8h.toFixed(4)}%| > ${options.fundingCap8h.toFixed(4)}%)`,
      rawSignal,
      nextLockoutDirection: nextLockout,
    };
  }

  if (
    options.cooldownBarsAfterStop &&
    options.cooldownBarsAfterStop > 0 &&
    options.barsSinceStop !== undefined &&
    options.barsSinceStop !== null &&
    options.barsSinceStop < options.cooldownBarsAfterStop
  ) {
    return {
      action: 'HOLD',
      reason: `Blocked by post-stop cooldown (${options.barsSinceStop}/${options.cooldownBarsAfterStop} bars)`,
      rawSignal,
      nextLockoutDirection: nextLockout,
    };
  }

  if (rawSignal === 1) {
    if (nextLockout === 'LONG') {
      return {
        action: 'HOLD',
        reason: 'Long entry blocked by post-SL/TP re-entry lockout until signal resets',
        rawSignal,
        nextLockoutDirection: nextLockout,
      };
    }
    return {
      action: 'OPEN_LONG',
      reason: `D34/ST3.4 Long breakout: close ${close.toFixed(4)} > DonchianHigh34 ${donchianHigh34.toFixed(4)} & ST3.4 bullish`,
      rawSignal,
      nextLockoutDirection: nextLockout,
    };
  }

  if (rawSignal === -1) {
    if (nextLockout === 'SHORT') {
      return {
        action: 'HOLD',
        reason: 'Short entry blocked by post-SL/TP re-entry lockout until signal resets',
        rawSignal,
        nextLockoutDirection: nextLockout,
      };
    }
    return {
      action: 'OPEN_SHORT',
      reason: `D34/ST3.4 Short breakout: close ${close.toFixed(4)} < DonchianLow34 ${donchianLow34.toFixed(4)} & ST3.4 bearish`,
      rawSignal,
      nextLockoutDirection: nextLockout,
    };
  }

  return {
    action: 'HOLD',
    reason: 'D34/ST3.4 conditions not aligned',
    rawSignal: 0,
    nextLockoutDirection: nextLockout,
  };
}

export function evaluateSleeveSignal(
  engine: EngineType,
  snapshot: IndicatorSnapshot,
  currentSide: PositionSide | null,
  lockoutDirection: PositionSide | null,
  engineCOptions?: EngineCOptions
): StrategyAction {
  if (engine === 'KELTNER_BREAKOUT') {
    return evaluateEngineA(snapshot, currentSide, lockoutDirection);
  }
  if (engine === 'DONCHIAN_SUPERTREND') {
    return evaluateEngineC(snapshot, currentSide, lockoutDirection, engineCOptions);
  }
  return evaluateEngineB(snapshot, currentSide, lockoutDirection);
}
