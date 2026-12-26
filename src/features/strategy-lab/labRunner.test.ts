import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildD34St34Iso1PctExampleSpec,
  buildIdlsV2FullNeutralExampleSpec,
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
import { computeLabTradeSummary } from './labTradeSummary';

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

function makeDailyLabCandles(params: {
  symbol: TradingSymbol;
  closes: number[];
  startTs?: number;
}): Candle[] {
  const tfMs = timeframeToMs('1D');
  const startTs = params.startTs ?? Date.UTC(2025, 0, 1, 0, 0, 0);
  return params.closes.map((close, idx) => {
    const open = idx === 0 ? close : params.closes[idx - 1];
    return {
      symbol: params.symbol,
      timeframe: '1D',
      openTime: startTs + idx * tfMs,
      closeTime: startTs + (idx + 1) * tfMs - 1,
      open: Number(open.toFixed(4)),
      high: Number((Math.max(open, close) * 1.005).toFixed(4)),
      low: Number((Math.min(open, close) * 0.995).toFixed(4)),
      close: Number(close.toFixed(4)),
      volume: 15_000_000,
      confirmed: true,
    };
  });
}

test('IDLS-v2 + 1xL BTC Spot parity backtest verifies LOSER_RET_24H, FIXED_NOTIONAL_PCT, TIME_STOP, FUNDING_EXIT, and Spot rebalance', async () => {
  const startTs = Date.UTC(2025, 0, 1, 0, 0, 0);
  const dayMs = timeframeToMs('1D');
  const barCount = 105; // spans Jan -> Apr (3 monthly boundaries)

  // BTCUSDT steadily drifts upward (+0.3%/day) so BTC 24h return >= 0% gate passes every day
  const btcCloses = Array.from({ length: barCount }, (_, i) => 50000 * Math.pow(1.003, i));

  // WIFUSDT (dynamic non-12-enum symbol): steady mild decline (-0.3%/day) so neither SL (+20%) nor TP (-25%) hits in 14d -> TIME_STOP
  const wifCloses = Array.from({ length: barCount }, (_, i) => 100 * Math.pow(0.997, i));
  // Make day 55 drop -6% so WIFUSDT is the worst 24h loser on day 55
  for (let i = 55; i < barCount; i += 1) {
    wifCloses[i] = wifCloses[54] * 0.94 * Math.pow(0.999, i - 55);
  }

  // SOLUSDT: declines gently (-0.4%/day) — will be hit with severe negative 24h funding on day 60 -> FUNDING_EXIT
  const solCloses = Array.from({ length: barCount }, (_, i) => 200 * Math.pow(0.996, i));

  // DOGEUSDT: declines gently (-0.2%/day) — will get 1h funding bleed <= -2.0% -> FUNDING_EXIT
  const dogeCloses = Array.from({ length: barCount }, (_, i) => 10 * Math.pow(0.998, i));

  const candlesBySymbol: Record<TradingSymbol, Candle[]> = {
    BTCUSDT: makeDailyLabCandles({ symbol: 'BTCUSDT', closes: btcCloses, startTs }),
    WIFUSDT: makeDailyLabCandles({ symbol: 'WIFUSDT', closes: wifCloses, startTs }),
    SOLUSDT: makeDailyLabCandles({ symbol: 'SOLUSDT', closes: solCloses, startTs }),
    DOGEUSDT: makeDailyLabCandles({ symbol: 'DOGEUSDT', closes: dogeCloses, startTs }),
  };

  // Funding series:
  // - SOLUSDT: 3x 8h negative funding intervals on day 60 summing to -0.009 (< -0.0050 -> FUNDING_EXIT)
  // - DOGEUSDT: 1h funding intervals on days 58-59 of -0.0012 each (48 * -0.12% = -5.76% <= -2.0% -> FUNDING_EXIT)
  const fundingBySymbol: Record<TradingSymbol, LabFundingRate[]> = {
    WIFUSDT: Array.from({ length: barCount }, (_, i) => ({
      symbol: 'WIFUSDT',
      fundingTime: startTs + i * dayMs + 8 * 3600 * 1000,
      fundingRate: 0.0001,
    })),
    SOLUSDT: [
      ...Array.from({ length: barCount }, (_, i) => ({
        symbol: 'SOLUSDT',
        fundingTime: startTs + i * dayMs + 8 * 3600 * 1000,
        fundingRate: 0.0001,
      })),
      // Severe negative funding burst on bar 60
      { symbol: 'SOLUSDT', fundingTime: startTs + 60 * dayMs + 1 * 3600 * 1000, fundingRate: -0.003 },
      { symbol: 'SOLUSDT', fundingTime: startTs + 60 * dayMs + 9 * 3600 * 1000, fundingRate: -0.003 },
      { symbol: 'SOLUSDT', fundingTime: startTs + 60 * dayMs + 17 * 3600 * 1000, fundingRate: -0.003 },
    ],
    DOGEUSDT: [
      // 1h funding cadence on days 58-60 bleeding -0.0007 per hour (-1.68%/day -> crosses -2.0% cumulative bleed quickly)
      ...Array.from({ length: 48 }, (_, h) => ({
        symbol: 'DOGEUSDT',
        fundingTime: startTs + 58 * dayMs + h * 3600 * 1000,
        fundingRate: -0.0007,
      })),
    ],
  };

  const baseSpec = buildIdlsV2FullNeutralExampleSpec();
  const customSpec = {
    ...baseSpec,
    universe: {
      ...baseSpec.universe,
      symbolMode: 'FIXED' as const,
      symbols: ['WIFUSDT', 'SOLUSDT', 'DOGEUSDT'],
      maxConcurrentPositions: 3,
    },
  };

  const config = makeBaseConfig({
    name: 'IDLS-v2 + 1xL BTC Parity Test',
    sourceType: 'CUSTOM_SPEC',
    preset: null,
    timeframe: '1D',
    symbols: ['WIFUSDT', 'SOLUSDT', 'DOGEUSDT'],
    benchmarkSymbol: 'BTCUSDT',
    initialEquity: 100000,
    feeBpsTaker: 5.5,
    feeBpsMaker: 2.0,
    slippageBps: 0,
    includeFunding: true,
  });

  const result = await runIsolatedLabBacktest({
    runId: 'run-idls-v2-parity',
    config,
    customSpec,
    candlesBySymbol,
    fundingBySymbol,
  });

  assert.equal(result.status, 'COMPLETED');
  assert.ok(result.trades.length >= 3, `Expected >= 3 IDLS-v2 trades, got ${result.trades.length}`);

  // All entries must be SHORT-only
  assert.ok(result.trades.every((t) => t.side === 'SHORT'));

  // Dynamic non-12-enum symbol WIFUSDT must have traded and exited via TIME_STOP
  const wifTrades = result.trades.filter((t) => t.symbol === 'WIFUSDT');
  assert.ok(wifTrades.length >= 1, 'Expected WIFUSDT dynamic symbol to trade');
  assert.ok(
    wifTrades.some((t) => t.exitReason === 'TIME_STOP'),
    `Expected WIFUSDT TIME_STOP exit, saw: ${wifTrades.map((t) => t.exitReason).join(', ')}`
  );

  // FIXED_NOTIONAL_PCT sizing (10% of ~$100k+ total equity, NOT 1/3 sleeve)
  const firstWifNotional = wifTrades[0].qty * wifTrades[0].entryPrice;
  assert.ok(
    firstWifNotional >= 8000 && firstWifNotional <= 16000,
    `Expected ~10% total-equity slot notional, got $${firstWifNotional.toFixed(2)}`
  );

  // FUNDING_EXIT must fire on SOLUSDT or DOGEUSDT due to extreme negative funding
  const fundingExits = result.trades.filter((t) => t.exitReason === 'FUNDING_EXIT');
  assert.ok(
    fundingExits.length >= 1,
    `Expected at least 1 FUNDING_EXIT trade, got reasons: ${result.trades.map((t) => `${t.symbol}:${t.exitReason}`).join(', ')}`
  );

  // Spot BTC collateral overlay must have held BTC and executed monthly rebalances
  assert.ok(
    (result.metrics.spotBtcQtyFinal ?? 0) > 0,
    `Expected positive final Spot BTC qty, got ${String(result.metrics.spotBtcQtyFinal)}`
  );
  assert.ok(
    (result.metrics.spotCollateralRebalances ?? 0) >= 1,
    `Expected >= 1 monthly Spot BTC rebalance, got ${String(result.metrics.spotCollateralRebalances)}`
  );
  assert.equal(result.metrics.effectiveBtcHaircutPct, 5);
  assert.ok(
    (result.metrics.minEffectiveCollateralRatio ?? 0) > 0 &&
      (result.metrics.minEffectiveCollateralRatio ?? 2) <= 1.0,
    `Expected effective collateral ratio in (0, 1], got ${String(result.metrics.minEffectiveCollateralRatio)}`
  );
  assert.ok(Array.isArray(result.metrics.parityNotes) && result.metrics.parityNotes.length >= 1);
});

test('Strategy Lab parity: DYNAMIC_TOP_N listingTimeBySymbol avoids false mid-life skips, shortCompoundingMode & bulk delisted import work', async () => {
  const startTs = Date.UTC(2025, 0, 1, 0, 0, 0);
  const dayMs = timeframeToMs('1D');
  const barCount = 85;

  const btcCloses = Array.from({ length: barCount }, (_, i) => 60000 * Math.pow(1.003, i));
  // MATUREUSDT starts at window startTs (no explicit listingTime -> treated as mature mid-life window)
  const matureCloses = Array.from({ length: barCount }, (_, i) => 50 * Math.pow(0.996, i));
  for (let i = 52; i < barCount; i += 1) {
    matureCloses[i] = matureCloses[51] * 0.92 * Math.pow(0.999, i - 52);
  }
  // NEWCOINUSDT has explicit listingTime at day 50 -> violates minListingAgeDays=30 until day 80
  const newCoinCloses = Array.from({ length: barCount }, (_, i) => 20 * Math.pow(0.995, i));
  for (let i = 52; i < barCount; i += 1) {
    newCoinCloses[i] = newCoinCloses[51] * 0.85 * Math.pow(0.999, i - 52);
  }

  const candlesBySymbol: Record<TradingSymbol, Candle[]> = {
    BTCUSDT: makeDailyLabCandles({ symbol: 'BTCUSDT', closes: btcCloses, startTs }),
    MATUREUSDT: makeDailyLabCandles({ symbol: 'MATUREUSDT', closes: matureCloses, startTs }),
    NEWCOINUSDT: makeDailyLabCandles({ symbol: 'NEWCOINUSDT', closes: newCoinCloses, startTs }),
  };

  const baseSpec = buildIdlsV2FullNeutralExampleSpec();
  const dynamicSpec = {
    ...baseSpec,
    universe: {
      ...baseSpec.universe,
      symbolMode: 'DYNAMIC_TOP_N' as const,
      topN: 10,
      minListingAgeDays: 30,
      minDailyQuoteVolumeUsdt: 1_000_000,
      maxConcurrentPositions: 5,
    },
  };

  const runMtm = await runIsolatedLabBacktest({
    runId: 'run-listing-mtm',
    config: makeBaseConfig({
      sourceType: 'CUSTOM_SPEC',
      preset: null,
      timeframe: '1D',
      symbols: ['BTCUSDT', 'MATUREUSDT', 'NEWCOINUSDT'],
      benchmarkSymbol: 'BTCUSDT',
      initialEquity: 100000,
      includeFunding: false,
      shortCompoundingMode: 'MTM_EQUITY',
    }),
    customSpec: dynamicSpec,
    candlesBySymbol,
    listingTimeBySymbol: {
      NEWCOINUSDT: startTs + 50 * dayMs,
    },
  });

  const runFrozen = await runIsolatedLabBacktest({
    runId: 'run-listing-frozen',
    config: makeBaseConfig({
      sourceType: 'CUSTOM_SPEC',
      preset: null,
      timeframe: '1D',
      symbols: ['BTCUSDT', 'MATUREUSDT', 'NEWCOINUSDT'],
      benchmarkSymbol: 'BTCUSDT',
      initialEquity: 100000,
      includeFunding: false,
      shortCompoundingMode: 'SLEEVE_REBALANCE_FROZEN',
    }),
    customSpec: dynamicSpec,
    candlesBySymbol,
    listingTimeBySymbol: {
      NEWCOINUSDT: startTs + 50 * dayMs,
    },
  });

  assert.equal(runMtm.status, 'COMPLETED');
  assert.equal(runFrozen.status, 'COMPLETED');
  assert.equal(runMtm.metrics.shortCompoundingMode, 'MTM_EQUITY');
  assert.equal(runFrozen.metrics.shortCompoundingMode, 'SLEEVE_REBALANCE_FROZEN');

  // MATUREUSDT (mid-life window, no explicit listingTime) must NOT be falsely filtered out
  assert.ok(
    runMtm.trades.some((t) => t.symbol === 'MATUREUSDT'),
    'Expected MATUREUSDT to trade under DYNAMIC_TOP_N'
  );
  // NEWCOINUSDT must not enter before day 80 (listingTime day 50 + 30d minListingAgeDays)
  const earlyNewCoinTrade = runMtm.trades.find(
    (t) => t.symbol === 'NEWCOINUSDT' && t.entryTime < startTs + 80 * dayMs
  );
  assert.equal(earlyNewCoinTrade, undefined, 'NEWCOINUSDT should be filtered out before minListingAgeDays');

  // Verify Bulk Historical Import (including delisted symbol + funding CSV + filename sanitization)
  const db = openDatabase(':memory:');
  const labRepo = new LabRepository(db);
  const dataService = new LabDataService(labRepo);

  const sampleCandles = makeDailyLabCandles({
    symbol: 'LUNA2USDT',
    closes: [10, 9.5, 9.0, 8.5, 8.0],
    startTs,
  });
  const ohlcvCsv = [
    'open_time,open,high,low,close,volume',
    ...sampleCandles.map((c) => `${c.openTime},${c.open},${c.high},${c.low},${c.close},${c.volume}`),
  ].join('\n');
  const fundingCsv = [
    'funding_time,funding_rate',
    `${startTs + 8 * 3600 * 1000},-0.0005`,
    `${startTs + 16 * 3600 * 1000},0.0002`,
  ].join('\n');

  const bulkRes = dataService.importBulkToLab({
    defaultTimeframe: '1D',
    defaultStatus: 'DELISTED',
    files: [
      {
        filename: '../../evil/LUNA2USDT_1D.csv',
        csvText: ohlcvCsv,
        fundingCsvText: fundingCsv,
        status: 'DELISTED',
        listingTime: Date.UTC(2022, 4, 28),
      },
    ],
  });

  assert.equal(bulkRes.importedCount, 1);
  assert.equal(bulkRes.failedCount, 0);
  assert.equal(bulkRes.results[0]?.symbol, 'LUNA2USDT');
  assert.equal(bulkRes.totalBarsImported, 5);
  assert.equal(bulkRes.totalFundingImported, 2);

  const allSynced = labRepo.listAllSyncedSymbols('1D', 1500);
  assert.deepEqual(allSynced, ['LUNA2USDT']);
  const meta = labRepo.getSymbolMetadataMap();
  assert.equal(meta.get('LUNA2USDT')?.status, 'DELISTED');
  assert.equal(meta.get('LUNA2USDT')?.listingTime, Date.UTC(2022, 4, 28));

  db.close();
});

test('Strategy Lab: computeLabTradeSummary computes accurate trade, streak, side, and exit-reason metrics', () => {
  const empty = computeLabTradeSummary([]);
  assert.equal(empty.totalTrades, 0);
  assert.equal(empty.medianR, null);
  assert.deepEqual(empty.exitReasons, []);

  const hourMs = 3600 * 1000;
  const t0 = Date.UTC(2025, 0, 1);
  const summary = computeLabTradeSummary([
    {
      side: 'LONG',
      exitReason: 'TAKE_PROFIT',
      entryTime: t0,
      exitTime: t0 + 24 * hourMs,
      grossPnl: 320,
      feesUsdt: 15,
      fundingUsdt: -5,
      netPnl: 300,
      pnlPctEquity: 3.0,
      rMultiple: 2.0,
    },
    {
      side: 'SHORT',
      exitReason: 'TAKE_PROFIT',
      entryTime: t0 + 24 * hourMs,
      exitTime: t0 + 48 * hourMs,
      grossPnl: 210,
      feesUsdt: 10,
      fundingUsdt: 0,
      netPnl: 200,
      pnlPctEquity: 2.0,
      rMultiple: 1.5,
    },
    {
      side: 'SHORT',
      exitReason: 'STOP_LOSS',
      entryTime: t0 + 48 * hourMs,
      exitTime: t0 + 60 * hourMs,
      grossPnl: -90,
      feesUsdt: 10,
      fundingUsdt: 0,
      netPnl: -100,
      pnlPctEquity: -1.0,
      rMultiple: -1.0,
    },
    {
      side: 'LONG',
      exitReason: 'STOP_LOSS',
      entryTime: t0 + 60 * hourMs,
      exitTime: t0 + 96 * hourMs,
      grossPnl: -195,
      feesUsdt: 10,
      fundingUsdt: 5,
      netPnl: -200,
      pnlPctEquity: -2.0,
      rMultiple: -1.5,
    },
  ]);

  assert.equal(summary.totalTrades, 4);
  assert.equal(summary.winCount, 2);
  assert.equal(summary.lossCount, 2);
  assert.equal(summary.breakevenCount, 0);
  assert.equal(summary.grossPnlUsdt, 245);
  assert.equal(summary.feesUsdt, 45);
  assert.equal(summary.fundingUsdt, 0);
  assert.equal(summary.netPnlUsdt, 200);
  assert.equal(summary.avgWinUsdt, 250);
  assert.equal(summary.avgLossUsdt, -150);
  assert.equal(summary.expectancyUsdt, 50);
  assert.equal(summary.avgR, 0.25);
  assert.equal(summary.medianR, 0.25);
  assert.equal(summary.payoffRatio, 1.67);
  assert.equal(summary.bestTradeUsdt, 300);
  assert.equal(summary.worstTradeUsdt, -200);
  assert.equal(summary.avgHoldHours, 24);
  assert.equal(summary.maxWinStreak, 2);
  assert.equal(summary.maxLossStreak, 2);
  assert.equal(summary.longStats.count, 2);
  assert.equal(summary.longStats.netPnlUsdt, 100);
  assert.equal(summary.shortStats.count, 2);
  assert.equal(summary.shortStats.netPnlUsdt, 100);
  assert.equal(summary.exitReasons.length, 2);
  assert.deepEqual(
    summary.exitReasons.map((r) => r.reason),
    ['STOP_LOSS', 'TAKE_PROFIT']
  );
});

test('Strategy Lab: LabRepository.getRunDetail returns distinct paginated pages and tradeSummary', () => {
  const db = openDatabase(':memory:');
  const repo = new LabRepository(db);
  const runId = 'lab-pagination-test';

  repo.createRun({
    id: runId,
    name: 'Pagination Test Run',
    strategyId: null,
    sourceType: 'PRESET',
    preset: 'D34_ST34_ISO1Pct',
    timeframe: '1D',
    config: makeBaseConfig({ timeframe: '1D', symbols: ['BTCUSDT'] }),
  });

  const baseTs = Date.UTC(2025, 0, 1);
  const trades = Array.from({ length: 120 }, (_, i) => {
    const isWin = i % 3 !== 0;
    const netPnl = isWin ? 150 : -75;
    const side: 'LONG' | 'SHORT' = i % 2 === 0 ? 'LONG' : 'SHORT';
    const exitReason: 'TAKE_PROFIT' | 'STOP_LOSS' = isWin ? 'TAKE_PROFIT' : 'STOP_LOSS';
    return {
      id: `tr-${String(i + 1).padStart(4, '0')}`,
      runId,
      symbol: (i % 2 === 0 ? 'BTCUSDT' : 'ETHUSDT') as TradingSymbol,
      engine: 'DONCHIAN_SUPERTREND' as const,
      side,
      qty: 1,
      entryPrice: 100,
      exitPrice: isWin ? 115 : 92.5,
      entryTime: baseTs + Math.floor(i / 2) * 86_400_000,
      exitTime: baseTs + (Math.floor(i / 2) + 1) * 86_400_000, // intentional duplicate timestamps to test tie-breaker
      stopLoss: 92,
      exitReason,
      unitIndex: 1,
      grossPnl: netPnl + 5,
      feesUsdt: 5,
      fundingUsdt: 0,
      netPnl,
      pnlPctEquity: netPnl / 250,
      rMultiple: isWin ? 1.5 : -0.75,
    };
  });
  repo.insertTrades(trades);

  const page1 = repo.getRunDetail(runId, 1, 50);
  const page2 = repo.getRunDetail(runId, 2, 50);
  const page3 = repo.getRunDetail(runId, 3, 50);
  const clampedPage = repo.getRunDetail(runId, 99, 50);

  assert.ok(page1 && page2 && page3 && clampedPage);
  assert.equal(page1.totalTradesCount, 120);
  assert.equal(page1.tradesPage, 1);
  assert.equal(page1.trades.length, 50);
  assert.equal(page2.tradesPage, 2);
  assert.equal(page2.trades.length, 50);
  assert.equal(page3.tradesPage, 3);
  assert.equal(page3.trades.length, 20);
  assert.equal(clampedPage.tradesPage, 3);
  assert.equal(clampedPage.trades.length, 20);

  // Every trade across pages 1..3 must be unique and cover all 120 trades
  const seenIds = new Set([
    ...page1.trades.map((t) => t.id),
    ...page2.trades.map((t) => t.id),
    ...page3.trades.map((t) => t.id),
  ]);
  assert.equal(seenIds.size, 120);

  // Verify tradeSummary is attached and accurate
  assert.ok(page1.tradeSummary);
  assert.equal(page1.tradeSummary.totalTrades, 120);
  assert.equal(page1.tradeSummary.winCount, 80);
  assert.equal(page1.tradeSummary.lossCount, 40);
  assert.equal(page1.tradeSummary.netPnlUsdt, 80 * 150 - 40 * 75);

  db.close();
});



