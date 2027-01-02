import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SUPPORTED_TIMEFRAMES,
  bybitIntervalToTimeframe,
  getCurrentCandleOpenMs,
  getNextCandleCloseMs,
  isTimeframe,
  timeframeBarsPerDay,
  timeframeToBybitInterval,
  timeframeToHours,
  timeframeToMs,
  timeframeToOkxBar,
  timeframeToSeconds,
} from './timeframes';
import { buildSafeCsv, escapeCsvCell, sanitizeFilename } from './csv';
import {
  clamp,
  createSeededRng,
  floorToStep,
  getStepDecimals,
  roundTo,
  roundToStep,
} from './math';

test('timeframes module provides consistent conversions across all supported intervals', () => {
  assert.deepEqual([...SUPPORTED_TIMEFRAMES], ['1H', '2H', '4H', '12H', '1D']);

  assert.equal(timeframeToHours('1H'), 1);
  assert.equal(timeframeToHours('4H'), 4);
  assert.equal(timeframeToHours('1D'), 24);

  assert.equal(timeframeToSeconds('4H'), 14400);
  assert.equal(timeframeToMs('12H'), 12 * 3600 * 1000);
  assert.equal(timeframeBarsPerDay('1H'), 24);
  assert.equal(timeframeBarsPerDay('4H'), 6);
  assert.equal(timeframeBarsPerDay('1D'), 1);

  for (const tf of SUPPORTED_TIMEFRAMES) {
    const bybit = timeframeToBybitInterval(tf);
    assert.equal(bybitIntervalToTimeframe(bybit), tf);
    assert.equal(isTimeframe(tf), true);
  }
  assert.equal(bybitIntervalToTimeframe('invalid'), null);
  assert.equal(isTimeframe('15M'), false);

  assert.equal(timeframeToOkxBar('4H'), '4H');
  assert.equal(timeframeToOkxBar('1D'), '1Dutc');

  const sampleMs = Date.UTC(2026, 0, 1, 5, 30, 0); // 05:30 UTC
  assert.equal(getCurrentCandleOpenMs(sampleMs, '4H'), Date.UTC(2026, 0, 1, 4, 0, 0));
  assert.equal(getNextCandleCloseMs(sampleMs, '4H'), Date.UTC(2026, 0, 1, 8, 0, 0));
  assert.equal(getNextCandleCloseMs(sampleMs, 'UNKNOWN'), Date.UTC(2026, 0, 1, 8, 0, 0));
});

test('csv module escapes formula injection, quotes commas/newlines, and sanitizes filenames', () => {
  assert.equal(escapeCsvCell('=SUM(A1:A2)'), "'=SUM(A1:A2)");
  assert.equal(escapeCsvCell('+100'), "'+100");
  assert.equal(escapeCsvCell(-42.5), '-42.5'); // numeric negatives remain numeric
  assert.equal(escapeCsvCell('hello, "world"'), '"hello, ""world"""');
  assert.equal(escapeCsvCell(null), '');

  const csv = buildSafeCsv(['ColA', 'ColB'], [['ok', '=cmd']]);
  assert.equal(csv, "ColA,ColB\r\nok,'=cmd\r\n");

  assert.equal(sanitizeFilename('../../my run/test?.csv'), '.._.._my_run_test_.csv');
});

test('math module handles clamping, rounding, non-power-of-10 step quantization, and deterministic RNG', () => {
  assert.equal(clamp(15, 0, 10), 10);
  assert.equal(clamp(-3, 0, 10), 0);
  assert.equal(roundTo(1.23456, 2), 1.23);
  assert.equal(roundTo(Number.NaN, 2), 0);

  assert.equal(getStepDecimals(0.25), 2);
  assert.equal(getStepDecimals(1e-5), 5);
  assert.equal(getStepDecimals(10), 0);

  assert.equal(roundToStep(100.37, 0.25), 100.25);
  assert.equal(floorToStep(0.3, 0.1), 0.3);
  assert.equal(floorToStep(1.49, 0.25), 1.25);

  const rngA = createSeededRng(42);
  const rngB = createSeededRng(42);
  assert.equal(rngA(), rngB());
  assert.equal(rngA(), rngB());
});
