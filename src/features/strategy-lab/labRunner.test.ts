import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildD34St34Iso1PctExampleSpec,
  parseAndValidateStrategySpec,
} from '../../../shared/schemas/strategySpec';
import {
  LabRunConfigSchema,
  type Candle,
  type LabRunConfig,
  type Timeframe,
  type TradingSymbol,
} from '../../../shared/schemas/trading';
import { openDatabase } from '../../db/database';
import {
  createCausalSpecEvaluator,
  evaluateCustomStrategySpec,
} from '../strategy-engine/specEngine';
import { StrategyRepository } from '../strategy-engine/strategyRepository';
import { LabDataService, timeframeToMs } from './labDataService';
import { LabRepository, type LabFundingRate } from './labRepository';
import { runIsolatedLabBacktest } from './labRunner';

function makeSyntheticTrendCandles(params: {
  symbol: TradingSymbol;
  timeframe: Timeframe;
  count: number;
  startTs?: number;
  basePrice?: number;
}): Candle[] {
  const tfMs = timeframeToMs(params.timeframe);
  const startTs = params.startTs ?? Date.UTC(2024, 0, 1, 0, 0, 0);
  const base = params.basePrice ?? 100;
  const out: Candle[] = [];
  let price = base;

  for (let i = 0; i < params.count; i += 1) {
    const openTime = startTs + i * tfMs;
    const closeTime = openTime + tfMs - 1;

    // Gentle oscillation during warmup, then strong uptrend breakout, then pullback/downtrend, then second rally
    let deltaPct = 0.0004;
    if (i < 210) {
      deltaPct = Math.sin(i / 8) * 0.004 + 0.0005;
    } else if (i < 260) {
      deltaPct = 0.011;
    } else if (i < 310) {
      deltaPct = -0.009;
    } else {
      deltaPct = 0.01;
    }

    const open = price;
    const close = Math.max(1, open * (1 + deltaPct));
    const high = Math.max(open, close) * 1.008;
    const low = Math.min(open, close) * 0.992;
    price = close;

    out.push({
      symbol: params.symbol,
      timeframe: params.timeframe,
      openTime,
      closeTime,
      open: Number(open.toFixed(4)),
      high: Number(high.toFixed(4)),
      low: Number(low.toFixed(4)),
      close: Number(close.toFixed(4)),
      volume: 1000 + (i % 15) * 50,
      confirmed: true,
    });
  }
  return out;
}

function makeBaseConfig(overrides: Partial<LabRunConfig> = {}): LabRunConfig {
  return LabRunConfigSchema.parse({
    name: 'Test Lab Run',
    sourceType: 'PRESET',
    preset: 'D34_ST34_ISO1Pct',
    symbols: ['BTCUSDT'],
    benchmarkSymbol: 'BTCUSDT',
    timeframe: '4H',
    initialEquity: 25000,
    feeBpsTaker: 5.5,
    feeBpsMaker: 2.0,
    slippageBps: 2.0,
    includeFunding: false,
    isolatedMarginCapPct: 1.0,
    maxConcurrentPositions: 4,
    cooldownBars: 6,
    riskPerTradePct: 1.0,
    maxLeverage: 5,
    maxGrossLeverageCap: 5,
    slAtrMultiplier: 2.5,
    slMinDistancePct: 1.5,
    slMaxDistancePct: 10.0,
    tpRMultiple: null,
    useTrailingAtrStop: false,
    trailingAtrMultiplier: 2.5,
    orderMode: 'POST_ONLY_LIMIT',
    ...overrides,
  });
}

test('Strategy Lab: strict causality (future bars cannot alter prior entries) and causal spec evaluator parity', async () => {
  const btcCandles = makeSyntheticTrendCandles({
    symbol: 'BTCUSDT',
    timeframe: '4H',
    count: 340,
    basePrice: 40000,
  });

  // 1) Verify createCausalSpecEvaluator matches evaluateCustomStrategySpec bit-for-bit
  const spec = buildD34St34Iso1PctExampleSpec();
  const fastEval = createCausalSpecEvaluator({
    spec,
    candles: btcCandles,
    benchmarkCandles: btcCandles,
  });

  for (const idx of [50, 205, 225, 275, 330]) {
    const fast = fastEval.evaluateBar(idx, {
      currentSide: null,
      lockoutDirection: null,
      barsSinceStop: null,
      fundingRate8h: null,
    });
    const exact = evaluateCustomStrategySpec({
      spec,
      candles: btcCandles,
      benchmarkCandles: btcCandles,
      currentSide: null,
      lockoutDirection: null,
      barIndex: idx,
    });
    assert.equal(fast.action, exact.action, `action parity at bar ${idx}`);
    assert.equal(fast.rawSignal, exact.rawSignal, `rawSignal parity at bar ${idx}`);
    assert.equal(fast.slPct, exact.slPct, `slPct parity at bar ${idx}`);
  }

  // 2) Mutating future bars after cutoff bar 250 must not change trades entered before bar 250
  const cutoffTs = btcCandles[250].openTime;
  const mutatedCandles = btcCandles.map((c, idx) =>
    idx > 250
      ? {
          ...c,
          open: c.open * 0.5,
          high: c.high * 0.5,
          low: c.low * 0.4,
          close: c.close * 0.45,
        }
      : c
  );

  const cfg = makeBaseConfig({
    sourceType: 'CUSTOM_SPEC',
    preset: null,
    symbols: ['BTCUSDT'],
    endTs: cutoffTs,
  });

  const runA = await runIsolatedLabBacktest({
    runId: 'causal-a',
    config: cfg,
    candlesBySymbol: { BTCUSDT: btcCandles },
    customSpec: spec,
  });
  const runB = await runIsolatedLabBacktest({
    runId: 'causal-b',
    config: cfg,
    candlesBySymbol: { BTCUSDT: mutatedCandles },
    customSpec: spec,
  });

  assert.equal(runA.status, 'COMPLETED');
  assert.equal(runB.status, 'COMPLETED');
  assert.equal(runA.trades.length, runB.trades.length);
  assert.equal(runA.metrics.finalEquity, runB.metrics.finalEquity);
  for (let i = 0; i < runA.trades.length; i += 1) {
    assert.equal(runA.trades[i].entryTime, runB.trades[i].entryTime);
    assert.equal(runA.trades[i].entryPrice, runB.trades[i].entryPrice);
    assert.equal(runA.trades[i].exitPrice, runB.trades[i].exitPrice);
  }
});

test('Strategy Lab: stop-first on ambiguous bars and gap-through open fills', async () => {
  const candles = makeSyntheticTrendCandles({
    symbol: 'BTCUSDT',
    timeframe: '4H',
    count: 250,
    basePrice: 1000,
  });

  // First run to discover exact entry bar index for Keltner Breakout
  const probeCfg = makeBaseConfig({
    sourceType: 'PRESET',
    preset: '4Coin_Keltner',
    symbols: ['BTCUSDT'],
    isolatedMarginCapPct: null,
    tpRMultiple: 2.0,
    slMinDistancePct: 2.0,
    slMaxDistancePct: 5.0,
    slippageBps: 0,
  });

  const probe = await runIsolatedLabBacktest({
    runId: 'probe-stop',
    config: probeCfg,
    candlesBySymbol: { BTCUSDT: candles },
  });
  assert.ok(probe.trades.length > 0, 'expected at least one Keltner trade');
  const firstEntryTs = probe.trades[0].entryTime;
  const firstSide = probe.trades[0].side;
  const firstEntryIdx = candles.findIndex((c) => c.openTime === firstEntryTs);
  assert.ok(firstEntryIdx >= 0 && firstEntryIdx + 1 < candles.length);

  // Case A: Ambiguous bar where BOTH SL and TP are touched -> SL must trigger first
  const ambiguousCandles = candles.map((c, idx) => {
    if (idx === firstEntryIdx + 1) {
      return {
        ...c,
        high: c.open * 1.35,
        low: c.open * 0.65,
      };
    }
    return c;
  });

  const resAmbiguous = await runIsolatedLabBacktest({
    runId: 'ambiguous-stop-first',
    config: probeCfg,
    candlesBySymbol: { BTCUSDT: ambiguousCandles },
  });
  assert.equal(resAmbiguous.trades[0].exitReason, 'STOP_LOSS');

  // Case B: Gap-through open beyond SL -> exit fills at gapped open price (worse than static SL)
  const gapOpen =
    firstSide === 'LONG' ? probe.trades[0].stopLoss * 0.92 : probe.trades[0].stopLoss * 1.08;
  const gappedCandles = candles.map((c, idx) => {
    if (idx === firstEntryIdx + 1) {
      return {
        ...c,
        open: Number(gapOpen.toFixed(4)),
        high: Math.max(gapOpen * 1.01, c.open),
        low: Math.min(gapOpen * 0.99, c.low),
        close: Number(gapOpen.toFixed(4)),
      };
    }
    return c;
  });

  const resGap = await runIsolatedLabBacktest({
    runId: 'gap-through-fill',
    config: probeCfg,
    candlesBySymbol: { BTCUSDT: gappedCandles },
  });
  assert.equal(resGap.trades[0].exitReason, 'STOP_LOSS');
  if (firstSide === 'LONG') {
    assert.ok(
      resGap.trades[0].exitPrice <= gapOpen + 1e-3 &&
        resGap.trades[0].exitPrice < resGap.trades[0].stopLoss,
      `expected LONG gap-through exit (${resGap.trades[0].exitPrice}) < SL (${resGap.trades[0].stopLoss})`
    );
  } else {
    assert.ok(
      resGap.trades[0].exitPrice >= gapOpen - 1e-3 &&
        resGap.trades[0].exitPrice > resGap.trades[0].stopLoss,
      `expected SHORT gap-through exit (${resGap.trades[0].exitPrice}) > SL (${resGap.trades[0].stopLoss})`
    );
  }
});

test('Strategy Lab: isolated 1% margin hard-cap triggers ISO_LIQ on -40% flash-crash wick with pnl_pct_equity >= -1.00%', async () => {
  const candles = makeSyntheticTrendCandles({
    symbol: 'ETHUSDT',
    timeframe: '4H',
    count: 265,
    basePrice: 2000,
  });

  const cfg = makeBaseConfig({
    sourceType: 'PRESET',
    preset: 'D34_ST34_ISO1Pct',
    symbols: ['ETHUSDT'],
    benchmarkSymbol: 'ETHUSDT',
    isolatedMarginCapPct: 1.0,
    riskPerTradePct: 1.0,
    maxLeverage: 5,
    cooldownBars: 6,
  });

  const baseline = await runIsolatedLabBacktest({
    runId: 'iso-baseline',
    config: cfg,
    candlesBySymbol: { ETHUSDT: candles },
  });
  assert.ok(baseline.trades.length > 0, 'expected D34/ST3.4 trade');
  const firstEntryIdx = candles.findIndex((c) => c.openTime === baseline.trades[0].entryTime);
  assert.ok(firstEntryIdx > 0 && firstEntryIdx + 1 < candles.length);

  // Inject -40% flash-crash wick immediately on the bar after entry
  const flashCrashCandles = candles.map((c, idx) => {
    if (idx === firstEntryIdx + 1) {
      return {
        ...c,
        open: Number((c.open * 0.72).toFixed(4)),
        low: Number((c.open * 0.60).toFixed(4)),
        close: Number((c.open * 0.65).toFixed(4)),
      };
    }
    return c;
  });

  const crashRun = await runIsolatedLabBacktest({
    runId: 'iso-flash-crash',
    config: cfg,
    candlesBySymbol: { ETHUSDT: flashCrashCandles },
  });

  const crashTrade = crashRun.trades[0];
  assert.equal(crashTrade.exitReason, 'ISO_LIQ');
  assert.ok(
    crashTrade.pnlPctEquity >= -1.0001,
    `expected pnlPctEquity >= -1.00%, got ${crashTrade.pnlPctEquity}%`
  );
  assert.ok(crashRun.metrics.isoLiqCount >= 1);
  assert.equal(crashRun.metrics.tradesOver1PctLoss, 0);
});

test('Strategy Lab: 8h funding settlement debits LONG on positive funding and respects post-SL cooldown', async () => {
  const candles = makeSyntheticTrendCandles({
    symbol: 'SOLUSDT',
    timeframe: '4H',
    count: 270,
    basePrice: 100,
  });

  // Positive 8h funding rate (0.001 = 0.1% per 8h) at every 2nd 4H bar close
  const funding: LabFundingRate[] = [];
  for (let i = 0; i < candles.length; i += 2) {
    funding.push({
      symbol: 'SOLUSDT',
      fundingTime: candles[i].closeTime,
      fundingRate: 0.001,
    });
  }

  const baseCfg = makeBaseConfig({
    sourceType: 'PRESET',
    preset: 'D34_ST34_ISO1Pct',
    symbols: ['SOLUSDT'],
    benchmarkSymbol: 'SOLUSDT',
    includeFunding: true,
    cooldownBars: 6,
  });

  const withFunding = await runIsolatedLabBacktest({
    runId: 'funding-on',
    config: baseCfg,
    candlesBySymbol: { SOLUSDT: candles },
    fundingBySymbol: { SOLUSDT: funding },
  });

  const withoutFunding = await runIsolatedLabBacktest({
    runId: 'funding-off',
    config: { ...baseCfg, includeFunding: false },
    candlesBySymbol: { SOLUSDT: candles },
    fundingBySymbol: { SOLUSDT: funding },
  });

  assert.ok(withFunding.trades.length > 0);
  const longTrade = withFunding.trades.find((t) => t.side === 'LONG');
  assert.ok(longTrade, 'expected a LONG trade');
  assert.ok(
    longTrade.fundingUsdt < 0,
    `expected LONG to pay positive funding (fundingUsdt < 0), got ${longTrade.fundingUsdt}`
  );
  assert.ok(
    withFunding.metrics.fundingPaidPct > 0,
    `expected fundingPaidPct > 0, got ${withFunding.metrics.fundingPaidPct}`
  );
  assert.ok(withFunding.metrics.finalEquity < withoutFunding.metrics.finalEquity);

  // Verify post-SL cooldown prevents immediate re-entry within 6 bars
  const stopCandles = candles.slice();
  const entryIdx = stopCandles.findIndex((c) => c.openTime === longTrade.entryTime);
  if (entryIdx > 0 && entryIdx + 2 < stopCandles.length) {
    stopCandles[entryIdx + 1] = {
      ...stopCandles[entryIdx + 1],
      low: stopCandles[entryIdx + 1].open * 0.85,
    };
    const cooldownRun = await runIsolatedLabBacktest({
      runId: 'cooldown-check',
      config: { ...baseCfg, includeFunding: false, cooldownBars: 6 },
      candlesBySymbol: { SOLUSDT: stopCandles },
    });
    const stopped = cooldownRun.trades.find(
      (t) => t.exitReason === 'STOP_LOSS' || t.exitReason === 'ISO_LIQ'
    );
    if (stopped) {
      const nextTrade = cooldownRun.trades.find((t) => t.entryTime > stopped.exitTime);
      if (nextTrade) {
        const tfMs = timeframeToMs('4H');
        const barsGap = Math.floor((nextTrade.entryTime - stopped.exitTime) / tfMs);
        assert.ok(
          barsGap >= 6,
          `expected at least 6 bars cooldown after stop, got ${barsGap}`
        );
      }
    }
  }
});

test('Strategy Lab: strict DB isolation (live tables remain empty), CSV validation, and shareable spec round-trip', async () => {
  const db = openDatabase(':memory:');
  const labRepo = new LabRepository(db);
  const dataService = new LabDataService(labRepo);
  const strategyRepo = new StrategyRepository(db);

  // 1) CSV import rejects invalid/NaN/negative OHLC rows
  assert.throws(
    () =>
      dataService.importCsvToLab({
        symbol: 'BTCUSDT',
        timeframe: '4H',
        csvText: 'open_time,open,high,low,close,volume\n1704067200000,100,90,110,105,10',
      }),
    /invalid OHLCV/i
  );

  assert.throws(
    () =>
      dataService.importCsvToLab({
        symbol: 'BTCUSDT',
        timeframe: '4H',
        csvText: 'open_time,open,high,low,close,volume\n1704067200000,NaN,110,90,105,10',
      }),
    /invalid OHLCV/i
  );

  // 2) Valid CSV import persists exclusively into lab_candles
  const candles = makeSyntheticTrendCandles({
    symbol: 'BTCUSDT',
    timeframe: '4H',
    count: 260,
    basePrice: 30000,
  });
  const csvRows = [
    'open_time,open,high,low,close,volume',
    ...candles.map((c) => `${c.openTime},${c.open},${c.high},${c.low},${c.close},${c.volume}`),
  ].join('\n');

  const importRes = dataService.importCsvToLab({
    symbol: 'BTCUSDT',
    timeframe: '4H',
    csvText: csvRows,
  });
  assert.equal(importRes.importedBars, 260);

  const coverage = labRepo.getDatasetCoverage();
  assert.equal(coverage.length, 1);
  assert.equal(coverage[0].barCount, 260);

  // 3) Run isolated backtest and persist run + trades into lab_* tables
  const config = makeBaseConfig({
    name: 'Shareable Round-Trip Run',
    sourceType: 'PRESET',
    preset: 'D34_ST34_ISO1Pct',
    symbols: ['BTCUSDT'],
  });
  labRepo.createRun({
    id: 'run-roundtrip-1',
    name: config.name,
    strategyId: null,
    sourceType: config.sourceType,
    preset: config.preset,
    timeframe: config.timeframe,
    config,
  });

  const result = await runIsolatedLabBacktest({
    runId: 'run-roundtrip-1',
    config,
    candlesBySymbol: { BTCUSDT: labRepo.getCandles('BTCUSDT', '4H') },
  });
  assert.equal(result.status, 'COMPLETED');

  labRepo.insertTrades(result.trades);
  labRepo.completeRun('run-roundtrip-1', {
    status: 'COMPLETED',
    strategySpecJson: result.strategySpecJson,
    metrics: result.metrics,
    equityCurve: result.equityCurve,
  });

  // 4) Strict DB isolation: zero rows mutated in any live trading table
  const liveTables = [
    'candles',
    'positions',
    'orders',
    'fills',
    'trades',
    'equity_snapshots',
    'account_bot_config',
  ];
  for (const tbl of liveTables) {
    const row = db.prepare(`SELECT COUNT(*) AS cnt FROM ${tbl}`).get() as { cnt: number };
    assert.equal(row.cnt, 0, `live table "${tbl}" must remain completely untouched (0 rows)`);
  }

  // 5) Shareable Strategy Contract: frozen spec validates cleanly, carries backtestRef, and saves to custom_strategies
  const parsedSpec = parseAndValidateStrategySpec(JSON.parse(result.strategySpecJson));
  assert.equal(parsedSpec.valid, true);
  assert.ok(parsedSpec.spec);
  assert.equal(parsedSpec.spec.backtestRef?.runId, 'run-roundtrip-1');
  assert.equal(typeof parsedSpec.spec.backtestRef?.sharpe, 'number');
  assert.equal(typeof parsedSpec.spec.backtestRef?.worstTradePct, 'number');

  const saved = strategyRepo.create(parsedSpec.spec);
  labRepo.markPromoted('run-roundtrip-1', saved.id);
  const detail = labRepo.getRunDetail('run-roundtrip-1', 1, 50);
  assert.ok(detail);
  assert.equal(detail.promotedStrategyId, saved.id);
  assert.equal(strategyRepo.getById(saved.id)?.valid, true);

  // 6) Verify AbortSignal cancels cooperatively
  const ac = new AbortController();
  ac.abort();
  const longSeries = makeSyntheticTrendCandles({
    symbol: 'BTCUSDT',
    timeframe: '4H',
    count: 600,
    basePrice: 30000,
  });
  const cancelled = await runIsolatedLabBacktest({
    runId: 'run-cancel-1',
    config,
    candlesBySymbol: { BTCUSDT: longSeries },
    abortSignal: ac.signal,
  });
  assert.equal(cancelled.status, 'CANCELLED');

  db.close();
});
