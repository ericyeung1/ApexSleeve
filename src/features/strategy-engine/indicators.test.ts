import test from 'node:test';
import assert from 'node:assert/strict';
import type { Candle } from '../../../shared/schemas/trading';
import {
  calculateEMA,
  calculateKeltner,
  calculateSupertrend,
  calculateWilderATR,
  computeSeriesIndicators,
  evaluateEngineA,
  evaluateEngineB,
} from './indicators';

function makeCandles(
  closes: number[],
  spread: number = 2,
  allConfirmed: boolean = true
): Candle[] {
  const baseTime = 1700000000000;
  const intervalMs = 4 * 60 * 60 * 1000;
  return closes.map((close, idx) => ({
    symbol: 'BTCUSDT',
    timeframe: '4H',
    openTime: baseTime + idx * intervalMs,
    closeTime: baseTime + (idx + 1) * intervalMs - 1,
    open: idx === 0 ? close : closes[idx - 1],
    high: close + spread,
    low: close - spread,
    close,
    volume: 1000,
    confirmed: allConfirmed ? true : idx < closes.length - 1,
  }));
}

test('calculateEMA matches textbook SMA seed + exponential smoothing', () => {
  const values = [10, 12, 14, 16, 18, 20];
  const ema3 = calculateEMA(values, 3);
  assert.equal(ema3[0], null);
  assert.equal(ema3[1], null);
  assert.equal(ema3[2], 12); // (10 + 12 + 14) / 3
  // k = 2 / 4 = 0.5 -> (16 - 12)*0.5 + 12 = 14
  assert.equal(ema3[3], 14);
  // (18 - 14)*0.5 + 14 = 16
  assert.equal(ema3[4], 16);
  // (20 - 16)*0.5 + 16 = 18
  assert.equal(ema3[5], 18);
});

test('calculateWilderATR computes True Range and Wilder smoothing accurately', () => {
  // Constant range candles: high-low = 4, prevClose = close -> TR = 4 every bar
  const closes = Array.from({ length: 20 }, () => 100);
  const candles = makeCandles(closes, 2);
  const atr14 = calculateWilderATR(candles, 14);
  assert.equal(atr14[12], null);
  assert.equal(atr14[13], 4);
  assert.equal(atr14[14], 4);

  // Add a volatility spike on bar 15 (close jumps to 112 -> TR = max(4, |114-100|, |110-100|) = 14)
  candles[15] = { ...candles[15], high: 114, low: 110, close: 112 };
  const atrSpiked = calculateWilderATR(candles, 14);
  // Wilder formula: (4 * 13 + 14) / 14 = 66 / 14 = 4.7142857...
  assert.ok(atrSpiked[15] !== null);
  assert.ok(Math.abs(atrSpiked[15] - 66 / 14) < 1e-9);
});

test('computeSeriesIndicators enforces zero look-ahead by ignoring unconfirmed candles', () => {
  const closes = Array.from({ length: 25 }, () => 100);
  // Last candle is a huge breakout to 150, but confirmed = false (forming bar!)
  closes.push(150);
  const candlesWithOpenBar = makeCandles(closes, 2, false);

  const snapshots = computeSeriesIndicators(candlesWithOpenBar);
  assert.equal(snapshots.length, 25);
  const latest = snapshots[snapshots.length - 1];
  assert.equal(latest.close, 100);
  assert.equal(latest.rawSignalA, 0);

  // Now confirm the breakout candle -> Engine A triggers LONG breakout
  const confirmedCandles = candlesWithOpenBar.map((c) => ({ ...c, confirmed: true }));
  const confirmedSnapshots = computeSeriesIndicators(confirmedCandles);
  assert.equal(confirmedSnapshots.length, 26);
  const breakoutLatest = confirmedSnapshots[confirmedSnapshots.length - 1];
  assert.equal(breakoutLatest.close, 150);
  assert.equal(breakoutLatest.rawSignalA, 1);
});

test('Engine A Keltner Breakout L/S enters on band breakout and exits on EMA(20) cross', () => {
  const flatCloses = Array.from({ length: 25 }, () => 100);
  // Breakout above EMA20 + 2*ATR14 (100 + 8 = 108)
  const candles = makeCandles([...flatCloses, 115, 112, 99], 2, true);
  const keltner = calculateKeltner(candles, 20, 14, 2.0);
  assert.ok(keltner[25].upper !== null);
  assert.ok(115 > keltner[25].upper);

  const snaps = computeSeriesIndicators(candles);

  // Bar 25: close 115 > upper -> OPEN_LONG
  const openLong = evaluateEngineA(snaps[25], null, null);
  assert.equal(openLong.action, 'OPEN_LONG');

  // Bar 26: close 112 still > EMA20 -> HOLD
  const holdLong = evaluateEngineA(snaps[26], 'LONG', null);
  assert.equal(holdLong.action, 'HOLD');

  // Bar 27: close 99 < EMA20 -> EXIT_TO_FLAT
  const exitLong = evaluateEngineA(snaps[27], 'LONG', null);
  assert.equal(exitLong.action, 'EXIT_TO_FLAT');

  // Short breakout test
  const shortCandles = makeCandles([...flatCloses, 85, 103], 2, true);
  const shortSnaps = computeSeriesIndicators(shortCandles);
  assert.equal(evaluateEngineA(shortSnaps[25], null, null).action, 'OPEN_SHORT');
  assert.equal(evaluateEngineA(shortSnaps[26], 'SHORT', null).action, 'EXIT_TO_FLAT');
});

test('Engine B Supertrend(14, 4.0) + EMA(200) enters only when both trend and EMA200 align', () => {
  // 210 bars rising steadily from 100 to 310 -> bullish Supertrend and close > EMA200
  const uptrendCloses = Array.from({ length: 210 }, (_, i) => 100 + i);
  const upCandles = makeCandles(uptrendCloses, 1.5, true);
  const stSeries = calculateSupertrend(upCandles, 14, 4.0);
  assert.equal(stSeries[209].direction, 1);

  const snaps = computeSeriesIndicators(upCandles);
  const latest = snaps[snaps.length - 1];
  assert.ok(latest.ema200 !== null);
  assert.ok(latest.close > latest.ema200);
  assert.equal(latest.supertrendDir, 1);

  // Flat -> OPEN_LONG
  assert.equal(evaluateEngineB(latest, null, null).action, 'OPEN_LONG');

  // Sharp crash below EMA200 and Supertrend -> EXIT_TO_FLAT when holding LONG, OPEN_SHORT when flat
  const crashCandles = makeCandles([...uptrendCloses, 150, 140], 2, true);
  const crashSnaps = computeSeriesIndicators(crashCandles);
  const crashLatest = crashSnaps[crashSnaps.length - 1];
  assert.equal(crashLatest.supertrendDir, -1);
  assert.ok(crashLatest.ema200 !== null && crashLatest.close < crashLatest.ema200);

  assert.equal(evaluateEngineB(crashLatest, 'LONG', null).action, 'EXIT_TO_FLAT');
  assert.equal(evaluateEngineB(crashLatest, null, null).action, 'OPEN_SHORT');
});

test('calculateEMA handles EMA20/EMA50 warmup bounds and non-finite values safely', () => {
  const values = Array.from({ length: 60 }, (_, i) => 100 + i);
  const ema20 = calculateEMA(values, 20);
  const ema50 = calculateEMA(values, 50);

  // Warmup bounds
  assert.equal(ema20[18], null);
  assert.ok(ema20[19] !== null && Number.isFinite(ema20[19]));
  assert.equal(ema50[48], null);
  assert.ok(ema50[49] !== null && Number.isFinite(ema50[49]));
  assert.ok((ema20[59] as number) > (ema50[59] as number));

  // Shorter series than period returns all nulls
  const tooShort = calculateEMA([10, 20, 30], 20);
  assert.deepEqual(tooShort, [null, null, null]);
});

