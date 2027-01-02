import { TimeframeSchema, type Timeframe } from '../schemas/trading';

/**
 * Single source of truth for all supported candle timeframes across
 * market data feeds, live engines, backtest lab, charts, and setup forms.
 */
export const SUPPORTED_TIMEFRAMES: readonly Timeframe[] = TimeframeSchema.options;

const TIMEFRAME_HOURS: Record<Timeframe, number> = {
  '1H': 1,
  '2H': 2,
  '4H': 4,
  '12H': 12,
  '1D': 24,
};

const TIMEFRAME_BYBIT_INTERVAL: Record<Timeframe, string> = {
  '1H': '60',
  '2H': '120',
  '4H': '240',
  '12H': '720',
  '1D': 'D',
};

const BYBIT_INTERVAL_TO_TIMEFRAME: Record<string, Timeframe> = {
  '60': '1H',
  '120': '2H',
  '240': '4H',
  '720': '12H',
  D: '1D',
};

const TIMEFRAME_OKX_BAR: Record<Timeframe, string> = {
  '1H': '1H',
  '2H': '2H',
  '4H': '4H',
  '12H': '12H',
  '1D': '1Dutc',
};

export function isTimeframe(value: string): value is Timeframe {
  return Object.prototype.hasOwnProperty.call(TIMEFRAME_HOURS, value);
}

export function timeframeToHours(timeframe: Timeframe): number {
  return TIMEFRAME_HOURS[timeframe];
}

export function timeframeToSeconds(timeframe: Timeframe): number {
  return TIMEFRAME_HOURS[timeframe] * 3600;
}

export function timeframeToMs(timeframe: Timeframe): number {
  return TIMEFRAME_HOURS[timeframe] * 3600 * 1000;
}

/**
 * Number of bars in a 24-hour UTC trading day for the given timeframe.
 */
export function timeframeBarsPerDay(timeframe: Timeframe): number {
  return 24 / TIMEFRAME_HOURS[timeframe];
}

/**
 * Maps a canonical Timeframe to Bybit V5 kline interval string.
 */
export function timeframeToBybitInterval(timeframe: Timeframe): string {
  return TIMEFRAME_BYBIT_INTERVAL[timeframe];
}

/**
 * Maps a Bybit V5 kline interval string back to a canonical Timeframe.
 */
export function bybitIntervalToTimeframe(interval: string): Timeframe | null {
  return BYBIT_INTERVAL_TO_TIMEFRAME[interval] ?? null;
}

/**
 * Maps a canonical Timeframe to OKX V5 candlestick bar string.
 */
export function timeframeToOkxBar(timeframe: Timeframe): string {
  return TIMEFRAME_OKX_BAR[timeframe];
}

/**
 * Returns the UTC open timestamp (ms) of the candle bucket containing `nowMs`.
 */
export function getCurrentCandleOpenMs(nowMs: number, timeframe: Timeframe): number {
  const intervalMs = timeframeToMs(timeframe);
  return Math.floor(nowMs / intervalMs) * intervalMs;
}

/**
 * Returns the UTC close boundary timestamp (ms) of the next bar for `timeframe`.
 * Accepts string inputs gracefully (defaulting to '4H' if unrecognized).
 */
export function getNextCandleCloseMs(
  nowMs: number,
  timeframe: Timeframe | string = '4H'
): number {
  const tf: Timeframe = isTimeframe(timeframe) ? timeframe : '4H';
  const intervalMs = timeframeToMs(tf);
  return (Math.floor(nowMs / intervalMs) + 1) * intervalMs;
}
