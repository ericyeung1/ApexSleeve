import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  buildD34St34Iso1PctExampleSpec,
  buildIdlsV2FullNeutralExampleSpec,
  buildIdlsV2FullNeutralQuarterlyExampleSpec,
  getStrategySpecJsonSchema,
  parseAndValidateStrategySpec,
  STRATEGY_SPEC_SCHEMA_VERSION,
  type StrategySpec,
} from '../../../shared/schemas/strategySpec';
import type { Candle, PositionSide } from '../../../shared/schemas/trading';
import { openDatabase } from '../../db/database';
import { calculatePositionSize } from '../risk/riskMath';
import { computeSeriesIndicators, evaluateEngineC } from './indicators';
import { compileStrategySpec, evaluateCustomStrategySpec } from './specEngine';
import { StrategyRepository } from './strategyRepository';
import { collectPhase2Notices } from './strategyRoutes';

function makeSyntheticCandles(
  symbol: Candle['symbol'],
  count: number,
  options: { basePrice?: number; trend?: 'wave' | 'bull' | 'bear'; seed?: number } = {}
): Candle[] {
  const basePrice = options.basePrice ?? 100;
  const trend = options.trend ?? 'wave';
  const intervalMs = 4 * 3600 * 1000;
  const start = Date.UTC(2025, 0, 1, 0, 0, 0);
  const candles: Candle[] = [];

  let price = basePrice;
  for (let i = 0; i < count; i += 1) {
    let drift = 0;
    if (trend === 'bull') {
      drift = 0.0025 + Math.sin(i / 9) * 0.004;
    } else if (trend === 'bear') {
      drift = -0.0022 + Math.cos(i / 8) * 0.004;
    } else {
      // Multi-regime wave: steady uptrend, sharp breakout, pullback, downtrend, recovery
      if (i < 160) drift = 0.0018 + Math.sin(i / 7) * 0.0045;
      else if (i < 225) drift = 0.0055 + Math.sin(i / 5) * 0.006;
      else if (i < 260) drift = -0.0065 + Math.cos(i / 5) * 0.005;
      else drift = 0.0045 + Math.sin(i / 4) * 0.005;
    }

    const open = price;
    const close = Math.max(1, Number((open * (1 + drift)).toFixed(4)));
    const high = Number((Math.max(open, close) * 1.007).toFixed(4));
    const low = Number((Math.min(open, close) * 0.993).toFixed(4));
    const volume = 5000 + (i % 17) * 450;

    candles.push({
      symbol,
      timeframe: '4H',
      openTime: start + i * intervalMs,
      closeTime: start + (i + 1) * intervalMs - 1,
      open,
      high,
      low,
      close,
      volume,
      confirmed: true,
    });
    price = close;
  }

  return candles;
}

test('Schema validation accepts valid D34/ST3.4 example and exports JSON Schema', () => {
  const example = buildD34St34Iso1PctExampleSpec();
  const res = parseAndValidateStrategySpec(example);
  assert.equal(res.valid, true);
  assert.equal(res.errors.length, 0);
  assert.equal(res.spec?.schemaVersion, STRATEGY_SPEC_SCHEMA_VERSION);

  const jsonSchema = getStrategySpecJsonSchema();
  assert.equal(jsonSchema.version, STRATEGY_SPEC_SCHEMA_VERSION);
  assert.equal(jsonSchema.additionalProperties, false);
});

test('Schema validation rejects unknown keys, out-of-range risk/leverage, invalid indicator refs, and malformed AST', () => {
  const base = buildD34St34Iso1PctExampleSpec();

  // 1. Unknown top-level key
  const unknownRoot = { ...base, maliciousCode: 'process.exit(1)' };
  const r1 = parseAndValidateStrategySpec(unknownRoot);
  assert.equal(r1.valid, false);
  assert.ok(r1.errors.length > 0);

  // 2. Unknown nested key in risk
  const unknownRisk = {
    ...base,
    risk: { ...base.risk, extraField: 123 },
  };
  const r2 = parseAndValidateStrategySpec(unknownRisk);
  assert.equal(r2.valid, false);

  // 3. Out-of-range riskPerTradePct (> 25) and maxLeverage (> 25)
  const highRisk = {
    ...base,
    risk: { ...base.risk, riskPerTradePct: 30 },
  };
  assert.equal(parseAndValidateStrategySpec(highRisk).valid, false);

  const highLev = {
    ...base,
    risk: { ...base.risk, maxLeverage: 50, maxGrossLeverageCap: 50 },
  };
  assert.equal(parseAndValidateStrategySpec(highLev).valid, false);

  // 4. Invalid indicator reference in rule AST
  const badRef: StrategySpec = {
    ...base,
    rules: {
      ...base.rules,
      entry: {
        long: {
          op: 'gt',
          left: { kind: 'price', field: 'close' },
          right: { kind: 'indicator', name: 'nonExistentIndicator' },
        },
        short: null,
      },
    },
  };
  const r4 = parseAndValidateStrategySpec(badRef);
  assert.equal(r4.valid, false);
  assert.ok(r4.errors.some((e) => e.message.includes('nonExistentIndicator')));

  // 5. Malformed AST node (unsupported operator)
  const malformedAst = {
    ...base,
    rules: {
      ...base.rules,
      entry: {
        long: {
          op: 'eval_js',
          code: 'return true',
        },
        short: null,
      },
    },
  };
  assert.equal(parseAndValidateStrategySpec(malformedAst).valid, false);

  // 6. Excessive AST nesting depth (> 10)
  let deepNode: Record<string, unknown> = {
    op: 'gt',
    left: { kind: 'const', value: 2 },
    right: { kind: 'const', value: 1 },
  };
  for (let d = 0; d < 12; d += 1) {
    deepNode = { op: 'not', condition: deepNode };
  }
  const tooDeep = {
    ...base,
    rules: {
      ...base.rules,
      entry: { long: deepNode, short: null },
    },
  };
  const r6 = parseAndValidateStrategySpec(tooDeep);
  assert.equal(r6.valid, false);
  assert.ok(r6.errors.some((e) => e.message.includes('maximum AST depth')));
});

test('Zero-lookahead: mutating bar t does not alter bar t-1 signal or causal Donchian high/low at bar t', () => {
  const spec = buildD34St34Iso1PctExampleSpec();
  const compiled = compileStrategySpec(spec);
  const candles = makeSyntheticCandles('ETHUSDT', 260, { basePrice: 3000, trend: 'wave' });
  const btcCandles = makeSyntheticCandles('BTCUSDT', 260, { basePrice: 90000, trend: 'wave' });

  const t = candles.length - 1;
  const evalPrevBefore = evaluateCustomStrategySpec({
    spec: compiled,
    candles,
    benchmarkCandles: btcCandles,
    currentSide: null,
    lockoutDirection: null,
    barIndex: t - 1,
  });
  const evalCurrBefore = evaluateCustomStrategySpec({
    spec: compiled,
    candles,
    benchmarkCandles: btcCandles,
    currentSide: null,
    lockoutDirection: null,
    barIndex: t,
  });

  // Dramatically mutate bar t (huge spike) and append an unconfirmed bar t+1
  const mutatedCandles = candles.map((c, idx) =>
    idx === t
      ? {
          ...c,
          open: c.open * 3,
          high: c.high * 5,
          low: c.low * 0.2,
          close: c.close * 4,
          volume: c.volume * 50,
        }
      : c
  );
  mutatedCandles.push({
    ...candles[t],
    openTime: candles[t].openTime + 4 * 3600 * 1000,
    closeTime: candles[t].closeTime + 4 * 3600 * 1000,
    high: candles[t].high * 10,
    low: candles[t].low * 0.1,
    close: candles[t].close * 8,
    confirmed: false, // Unclosed forming candle must be ignored
  });

  const evalPrevAfter = evaluateCustomStrategySpec({
    spec: compiled,
    candles: mutatedCandles,
    benchmarkCandles: btcCandles,
    currentSide: null,
    lockoutDirection: null,
    barIndex: t - 1,
  });
  const evalCurrAfter = evaluateCustomStrategySpec({
    spec: compiled,
    candles: mutatedCandles,
    benchmarkCandles: btcCandles,
    currentSide: null,
    lockoutDirection: null,
    barIndex: t,
  });

  // 1. Signal & all indicators at bar t-1 must be bit-for-bit identical
  assert.equal(evalPrevAfter.rawSignal, evalPrevBefore.rawSignal);
  assert.equal(evalPrevAfter.action, evalPrevBefore.action);
  assert.deepEqual(evalPrevAfter.indicators, evalPrevBefore.indicators);

  // 2. Causal Donchian High/Low at bar t must exclude bar t itself and remain identical
  assert.equal(evalCurrAfter.indicators.donchianHigh34, evalCurrBefore.indicators.donchianHigh34);
  assert.equal(evalCurrAfter.indicators.donchianLow34, evalCurrBefore.indicators.donchianLow34);
  assert.ok(evalCurrBefore.indicators.donchianHigh34 !== null);
});

test('Parity: D34/ST3.4 ISO 1% JSON StrategySpec matches built-in evaluateEngineC bar-by-bar', () => {
  const spec = buildD34St34Iso1PctExampleSpec();
  const compiled = compileStrategySpec(spec);

  const solCandles = makeSyntheticCandles('SOLUSDT', 280, { basePrice: 150, trend: 'wave' });
  const btcCandles = makeSyntheticCandles('BTCUSDT', 280, { basePrice: 80000, trend: 'wave' });

  const solSeries = computeSeriesIndicators(solCandles);
  const btcSeries = computeSeriesIndicators(btcCandles);

  let sideEngineC: PositionSide | null = null;
  let lockoutEngineC: PositionSide | null = null;

  let sideSpec: PositionSide | null = null;
  let lockoutSpec: PositionSide | null = null;

  let sawOpenLong = false;
  let sawExit = false;

  for (let i = 205; i < solCandles.length; i += 1) {
    const snap = solSeries[i];
    const btcSnap = btcSeries[i];

    const decC = evaluateEngineC(snap, sideEngineC, lockoutEngineC, {
      benchmarkClose: btcSnap.close,
      benchmarkEma200: btcSnap.ema200,
      maxAtrPct: spec.rules.filters.maxAtrPct,
      fundingCap8h: spec.rules.filters.fundingCap8h,
      cooldownBarsAfterStop: spec.rules.filters.cooldownBarsAfterStop,
    });

    const decSpec = evaluateCustomStrategySpec({
      spec: compiled,
      candles: solCandles,
      benchmarkCandles: btcCandles,
      currentSide: sideSpec,
      lockoutDirection: lockoutSpec,
      barIndex: i,
    });

    assert.equal(
      decSpec.rawSignal,
      decC.rawSignal,
      `rawSignal mismatch at bar ${i} (spec=${decSpec.rawSignal}, engineC=${decC.rawSignal})`
    );
    assert.equal(
      decSpec.action,
      decC.action,
      `action mismatch at bar ${i} (spec=${decSpec.action} [${decSpec.reason}], engineC=${decC.action} [${decC.reason}])`
    );
    assert.equal(decSpec.nextLockoutDirection, decC.nextLockoutDirection);

    if (decSpec.action === 'OPEN_LONG') {
      sawOpenLong = true;
      sideEngineC = 'LONG';
      sideSpec = 'LONG';
    } else if (decSpec.action === 'OPEN_SHORT') {
      sideEngineC = 'SHORT';
      sideSpec = 'SHORT';
    } else if (decSpec.action === 'EXIT_TO_FLAT') {
      sawExit = true;
      sideEngineC = null;
      sideSpec = null;
    }

    lockoutEngineC = decC.nextLockoutDirection;
    lockoutSpec = decSpec.nextLockoutDirection;
  }

  assert.equal(sawOpenLong, true, 'Synthetic parity test should trigger at least one OPEN_LONG');
  assert.equal(sawExit, true, 'Synthetic parity test should trigger at least one EXIT_TO_FLAT');
});

test('Gap/NaN safety: SUPERTREND inside specEngine handles NaN/zero/gap bars without permanent poisoning', () => {
  const spec = buildD34St34Iso1PctExampleSpec();
  const compiled = compileStrategySpec(spec);
  const candles = makeSyntheticCandles('BTCUSDT', 260, { basePrice: 90000, trend: 'bull' });

  // Inject NaN bar, zero-price bar, and a +35% gap bar mid-series
  candles[220] = {
    ...candles[220],
    open: Number.NaN,
    high: Number.NaN,
    low: Number.NaN,
    close: Number.NaN,
  };
  candles[221] = {
    ...candles[221],
    open: 0,
    high: 0,
    low: 0,
    close: 0,
  };
  candles[222] = {
    ...candles[222],
    open: candles[219].close * 1.35,
    high: candles[219].close * 1.38,
    low: candles[219].close * 1.32,
    close: candles[219].close * 1.36,
  };

  // On corrupt bar 220, must not throw and must return null safely
  const onNan = evaluateCustomStrategySpec({
    spec: compiled,
    candles,
    benchmarkCandles: candles,
    currentSide: null,
    lockoutDirection: null,
    barIndex: 220,
  });
  assert.equal(onNan.indicators.st34Val, null);
  assert.equal(onNan.action, 'HOLD');

  // On later valid bar 259, Supertrend must have recovered finite values (not NaN / null)
  const afterRecovery = evaluateCustomStrategySpec({
    spec: compiled,
    candles,
    benchmarkCandles: candles,
    currentSide: null,
    lockoutDirection: null,
    barIndex: 259,
  });
  assert.ok(
    afterRecovery.indicators.st34Val !== null && Number.isFinite(afterRecovery.indicators.st34Val),
    `Expected finite recovered Supertrend value, got ${String(afterRecovery.indicators.st34Val)}`
  );
  assert.ok(
    afterRecovery.indicators.st34Dir === 1 || afterRecovery.indicators.st34Dir === -1,
    `Expected valid recovered Supertrend dir (+1/-1), got ${String(afterRecovery.indicators.st34Dir)}`
  );
});

test('Risk math enforces isolatedMarginCapPct and combinedPlannedSlCapPct caps', () => {
  const instrument = {
    symbol: 'BTCUSDT' as const,
    qtyStep: 0.001,
    minOrderQty: 0.001,
    tickSize: 0.1,
    maxLeverage: 50,
  };

  const uncapped = calculatePositionSize({
    sleeveEquity: 10000,
    totalAccountEquity: 10000,
    entryPrice: 100000,
    slDistance: 0.02,
    riskPerTradePct: 6,
    maxLeverage: 5,
    instrument,
  });

  const cappedBySl = calculatePositionSize({
    sleeveEquity: 10000,
    totalAccountEquity: 10000,
    entryPrice: 100000,
    slDistance: 0.02,
    riskPerTradePct: 6,
    maxLeverage: 5,
    combinedPlannedSlCapPct: 1.5,
    instrument,
  });

  const cappedByIsoMargin = calculatePositionSize({
    sleeveEquity: 10000,
    totalAccountEquity: 10000,
    entryPrice: 100000,
    slDistance: 0.02,
    riskPerTradePct: 6,
    maxLeverage: 5,
    isolatedMarginCapPct: 5, // max 5% of $10,000 = $500 margin => max $2,500 notional @ 5x
    instrument,
  });

  assert.ok(cappedBySl.notionalUsdt < uncapped.notionalUsdt);
  assert.ok(cappedByIsoMargin.notionalUsdt <= 2500.01);
});

test('StrategyRepository CRUD blocks deleting active strategy until deactivated', () => {
  const db = openDatabase(':memory:');
  const repo = new StrategyRepository(db);
  const spec = buildD34St34Iso1PctExampleSpec();

  const created = repo.create(spec);
  assert.equal(created.id, spec.id);
  assert.equal(created.active, false);
  assert.equal(repo.listSummaries().length, 1);

  const active = repo.setActive(spec.id);
  assert.equal(active.active, true);
  assert.equal(repo.getActive()?.id, spec.id);

  // Deleting an active strategy must throw
  assert.throws(() => repo.delete(spec.id), /currently active/i);

  // Deactivate then delete succeeds
  repo.deactivate(spec.id);
  assert.equal(repo.getActive(), null);
  repo.delete(spec.id);
  assert.equal(repo.listSummaries().length, 0);

  db.close();
});

function makeDailyCandles(
  symbol: Candle['symbol'],
  closes: number[],
  startMs: number = Date.UTC(2025, 0, 1, 0, 0, 0)
): Candle[] {
  const dayMs = 24 * 3600 * 1000;
  return closes.map((close, idx) => {
    const open = idx === 0 ? close : closes[idx - 1];
    return {
      symbol,
      timeframe: '1D',
      openTime: startMs + idx * dayMs,
      closeTime: startMs + (idx + 1) * dayMs - 1,
      open,
      high: Math.max(open, close) * 1.01,
      low: Math.min(open, close) * 0.99,
      close,
      volume: 1_000_000,
      confirmed: true,
    };
  });
}

test('IDLS-v2 + 1xL BTC Spot example spec validates cleanly with zero Phase-2 notices and rejects bad semantics', () => {
  const example = buildIdlsV2FullNeutralExampleSpec();
  const parsed = parseAndValidateStrategySpec(example);
  assert.equal(parsed.valid, true, `Expected valid IDLS-v2 spec, got: ${JSON.stringify(parsed.errors)}`);
  assert.ok(parsed.spec);
  assert.equal(parsed.spec.universe.symbolMode, 'DYNAMIC_TOP_N');
  assert.equal(parsed.spec.universe.rankBy, 'LOSER_RET_24H');
  assert.equal(parsed.spec.universe.topN, 10);
  assert.equal(parsed.spec.universe.maxConcurrentPositions, 10);
  assert.equal(parsed.spec.risk.sizingMode, 'FIXED_NOTIONAL_PCT');
  assert.equal(parsed.spec.risk.slotNotionalPct, 10);
  assert.equal(parsed.spec.risk.maxHoldBars, 14);
  assert.equal(parsed.spec.spotCollateralOverlay?.enabled, true);
  assert.equal(parsed.spec.spotCollateralOverlay?.symbol, 'BTCUSDT');

  // Implemented IDLS-v2 features must not emit obsolete Phase-2 notices
  const phase2 = collectPhase2Notices(parsed.spec);
  assert.equal(phase2.notices.length, 0, `Expected 0 Phase-2 notices, got: ${phase2.notices.join('; ')}`);

  // Semantic check: FIXED_NOTIONAL_PCT requires slotNotionalPct
  const missingSlot = structuredClone(example);
  delete (missingSlot.risk as { slotNotionalPct?: number }).slotNotionalPct;
  const badSlotRes = parseAndValidateStrategySpec(missingSlot);
  assert.equal(badSlotRes.valid, false);
  assert.ok(badSlotRes.errors.some((e) => e.path.includes('slotNotionalPct')));

  // Semantic check: minFunding24hForceExit must be <= minFunding24hSkipEntry
  const badFunding = structuredClone(example);
  badFunding.rules.filters.minFunding24hSkipEntry = -0.005;
  badFunding.rules.filters.minFunding24hForceExit = -0.001;
  const badFundingRes = parseAndValidateStrategySpec(badFunding);
  assert.equal(badFundingRes.valid, false);
  assert.ok(badFundingRes.errors.some((e) => e.path.includes('minFunding24hForceExit')));
});

test('LOSER_RET_24H ranks worst 24h loser highest and returns -1e9 during warmup or NaN', () => {
  const compiled = compileStrategySpec(buildIdlsV2FullNeutralExampleSpec());

  // 70 daily bars: BTC rising steadily (+1%/d), ALT_WORST drops -12% on last bar, ALT_MILD drops -3%
  const btcCloses = Array.from({ length: 70 }, (_, i) => 50000 * Math.pow(1.005, i));
  const altBase = Array.from({ length: 69 }, (_, i) => 100 * Math.pow(0.992, i));
  const altWorstCloses = [...altBase, altBase[altBase.length - 1] * 0.88];
  const altMildCloses = [...altBase, altBase[altBase.length - 1] * 0.97];

  const btcCandles = makeDailyCandles('BTCUSDT', btcCloses);
  const worstCandles = makeDailyCandles('WIFUSDT', altWorstCloses);
  const mildCandles = makeDailyCandles('SOLUSDT', altMildCloses);

  const worstRes = evaluateCustomStrategySpec({
    spec: compiled,
    candles: worstCandles,
    benchmarkCandles: btcCandles,
    currentSide: null,
    lockoutDirection: null,
    barIndex: 69,
    sumFunding24h: 0.0003,
  });
  const mildRes = evaluateCustomStrategySpec({
    spec: compiled,
    candles: mildCandles,
    benchmarkCandles: btcCandles,
    currentSide: null,
    lockoutDirection: null,
    barIndex: 69,
    sumFunding24h: 0.0003,
  });

  assert.equal(worstRes.action, 'OPEN_SHORT');
  assert.equal(mildRes.action, 'OPEN_SHORT');
  assert.ok(
    worstRes.score > mildRes.score,
    `Expected worst loser score (${worstRes.score}) > mild loser score (${mildRes.score})`
  );
  assert.ok(Math.abs(worstRes.score - 0.12) < 1e-4);

  // Warmup / barIndex 0 has no prior 24h bar -> -1e9 sentinel
  const warmupRes = evaluateCustomStrategySpec({
    spec: compiled,
    candles: worstCandles,
    benchmarkCandles: btcCandles,
    currentSide: null,
    lockoutDirection: null,
    barIndex: 0,
  });
  assert.equal(warmupRes.score, -1e9);

  // NaN close on bar 69 -> -1e9 sentinel and HOLD
  const nanCandles = worstCandles.map((c, idx) => (idx === 69 ? { ...c, close: Number.NaN } : c));
  const nanRes = evaluateCustomStrategySpec({
    spec: compiled,
    candles: nanCandles,
    benchmarkCandles: btcCandles,
    currentSide: null,
    lockoutDirection: null,
    barIndex: 69,
  });
  assert.equal(nanRes.score, -1e9);
  assert.equal(nanRes.action, 'HOLD');
});

test('IDLS-v2 enforces TIME_STOP at maxHoldBars and signed FUNDING_EXIT rules', () => {
  const compiled = compileStrategySpec(buildIdlsV2FullNeutralExampleSpec());
  const btcCloses = Array.from({ length: 70 }, (_, i) => 50000 * Math.pow(1.005, i));
  const altCloses = Array.from({ length: 70 }, (_, i) => 100 * Math.pow(0.99, i));
  const btcCandles = makeDailyCandles('BTCUSDT', btcCloses);
  const altCandles = makeDailyCandles('WIFUSDT', altCloses);

  // 1) Entry skipped when trailing 24h funding < -0.0025 (-0.25%/d)
  const skippedEntry = evaluateCustomStrategySpec({
    spec: compiled,
    candles: altCandles,
    benchmarkCandles: btcCandles,
    currentSide: null,
    lockoutDirection: null,
    barIndex: 69,
    sumFunding24h: -0.003,
  });
  assert.equal(skippedEntry.action, 'HOLD');
  assert.match(skippedEntry.reason, /funding/i);

  // 2) Holding SHORT with barsHeld = 13 (< 14) -> HOLD
  const holdBar13 = evaluateCustomStrategySpec({
    spec: compiled,
    candles: altCandles,
    benchmarkCandles: btcCandles,
    currentSide: 'SHORT',
    lockoutDirection: null,
    barIndex: 69,
    barsHeld: 13,
    sumFunding24h: 0.0001,
  });
  assert.equal(holdBar13.action, 'HOLD');

  // 3) Holding SHORT with barsHeld = 14 (>= maxHoldBars) -> EXIT_TO_FLAT with TIME_STOP
  const timeStop = evaluateCustomStrategySpec({
    spec: compiled,
    candles: altCandles,
    benchmarkCandles: btcCandles,
    currentSide: 'SHORT',
    lockoutDirection: null,
    barIndex: 69,
    barsHeld: 14,
    sumFunding24h: 0.0001,
  });
  assert.equal(timeStop.action, 'EXIT_TO_FLAT');
  assert.equal(timeStop.exitReason, 'TIME_STOP');

  // 4) Holding SHORT with sumFunding24h < -0.0050 -> EXIT_TO_FLAT with FUNDING_EXIT
  const fundingExit24h = evaluateCustomStrategySpec({
    spec: compiled,
    candles: altCandles,
    benchmarkCandles: btcCandles,
    currentSide: 'SHORT',
    lockoutDirection: null,
    barIndex: 69,
    barsHeld: 3,
    sumFunding24h: -0.006,
  });
  assert.equal(fundingExit24h.action, 'EXIT_TO_FLAT');
  assert.equal(fundingExit24h.exitReason, 'FUNDING_EXIT');

  // 5) Holding SHORT with 1h funding interval & cumulative bleed <= -2.0% -> EXIT_TO_FLAT with FUNDING_EXIT
  const fundingExit1h = evaluateCustomStrategySpec({
    spec: compiled,
    candles: altCandles,
    benchmarkCandles: btcCandles,
    currentSide: 'SHORT',
    lockoutDirection: null,
    barIndex: 69,
    barsHeld: 3,
    sumFunding24h: -0.001,
    fundingIntervalHour: 1,
    cumPositionFundingPct: -2.1,
  });
  assert.equal(fundingExit1h.action, 'EXIT_TO_FLAT');
  assert.equal(fundingExit1h.exitReason, 'FUNDING_EXIT');
});

test('Quarterly IDLS-v2 template & uploaded spec validate cleanly and enforce minHistoryBars gating', () => {
  const quarterly = buildIdlsV2FullNeutralQuarterlyExampleSpec();
  const parsedQ = parseAndValidateStrategySpec(quarterly);
  assert.equal(parsedQ.valid, true, `Expected valid Quarterly IDLS-v2 spec: ${JSON.stringify(parsedQ.errors)}`);
  assert.ok(parsedQ.spec);
  assert.equal(parsedQ.spec.id, 'idls-v2-1xl-btc-neutral-q-v1');
  assert.equal(parsedQ.spec.spotCollateralOverlay?.rebalanceFreq, 'QUARTERLY');
  assert.equal(parsedQ.spec.spotCollateralOverlay?.spotFeeBps, 10);
  assert.equal(parsedQ.spec.spotCollateralOverlay?.usdtBorrowAprPct, 12);
  assert.equal(parsedQ.spec.universe.minHistoryBars, 60);
  assert.equal(parsedQ.spec.rules.filters.reentryLockoutAfterStop, false);
  assert.equal(collectPhase2Notices(parsedQ.spec).notices.length, 0);

  // Also verify the uploaded strategy spec file if present in workspace
  const uploadedPath = path.resolve(process.cwd(), 'public/assets/aistudio/strategy_spec_733e5bf0.json');
  if (fs.existsSync(uploadedPath)) {
    const raw = JSON.parse(fs.readFileSync(uploadedPath, 'utf8'));
    const parsedUploaded = parseAndValidateStrategySpec(raw);
    assert.equal(parsedUploaded.valid, true, `Uploaded spec errors: ${JSON.stringify(parsedUploaded.errors)}`);
    assert.equal(collectPhase2Notices(parsedUploaded.spec!).notices.length, 0);
  }

  // minHistoryBars=60 blocks entries at barIndex 58 (59 bars) and allows entry at barIndex 59 (60 bars)
  const compiled = compileStrategySpec(parsedQ.spec);
  const btcCloses = Array.from({ length: 70 }, (_, i) => 50000 * Math.pow(1.005, i));
  const altCloses = Array.from({ length: 70 }, (_, i) => 100 * Math.pow(0.99, i));
  const btcCandles = makeDailyCandles('BTCUSDT', btcCloses);
  const altCandles = makeDailyCandles('WIFUSDT', altCloses);

  const tooYoung = evaluateCustomStrategySpec({
    spec: compiled,
    candles: altCandles,
    benchmarkCandles: btcCandles,
    currentSide: null,
    lockoutDirection: null,
    barIndex: 58,
    sumFunding24h: 0.0002,
  });
  assert.equal(tooYoung.action, 'HOLD');
  assert.match(tooYoung.reason, /minHistoryBars/i);

  const matureEnough = evaluateCustomStrategySpec({
    spec: compiled,
    candles: altCandles,
    benchmarkCandles: btcCandles,
    currentSide: null,
    lockoutDirection: null,
    barIndex: 59,
    sumFunding24h: 0.0002,
  });
  assert.equal(matureEnough.action, 'OPEN_SHORT');
});


