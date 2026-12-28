import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  BacktestEquityPoint,
  Candle,
  LabRunConfig,
  LabRunDetail,
  LabTradeRecord,
  TradingSymbol,
} from '../../../shared/schemas/trading';
import {
  combineLabPortfolios,
  computeLiveParityAttribution,
  runParameterSweep2D,
  runStressTestSuite,
  runWalkForwardAnalysis,
  type LabResearchDataset,
} from './labResearch';

const DAY_MS = 86_400_000;

function makeSyntheticCandles(
  symbol: TradingSymbol,
  days: number,
  startTs: number,
  basePrice: number,
  driftPerDay: number,
  waveAmp = 0.03
): Candle[] {
  const out: Candle[] = [];
  let px = basePrice;
  for (let i = 0; i < days; i++) {
    const openTime = startTs + i * DAY_MS;
    const wave = Math.sin(i * 0.25) * waveAmp;
    const open = px;
    const close = Math.max(0.01, open * (1 + driftPerDay + wave));
    const high = Math.max(open, close) * 1.02;
    const low = Math.min(open, close) * 0.98;
    out.push({
      symbol,
      timeframe: '1D',
      openTime,
      closeTime: openTime + DAY_MS - 1,
      open,
      high,
      low,
      close,
      volume: 1_000_000,
      confirmed: true,
    });
    px = close;
  }
  return out;
}

function makeBaseLabConfig(startTs: number, endTs: number): LabRunConfig {
  return {
    name: 'Test Lab Run',
    sourceType: 'PRESET',
    preset: 'D34_ST34_ISO1Pct',
    strategyId: null,
    inlineSpecJson: null,
    universeMode: 'SELECTED',
    symbols: ['BTCUSDT', 'ETHUSDT'],
    benchmarkSymbol: 'BTCUSDT',
    timeframe: '1D',
    startTs,
    endTs,
    initialEquity: 25_000,
    feeBpsTaker: 5.5,
    feeBpsMaker: 2.0,
    slippageBps: 2.0,
    includeFunding: true,
    isolatedMarginCapPct: 1.0,
    maxConcurrentPositions: 2,
    cooldownBars: 2,
    riskPerTradePct: 1.0,
    maxLeverage: 5,
    maxGrossLeverageCap: 5,
    slAtrMultiplier: 2.0,
    slMinDistancePct: 1.5,
    slMaxDistancePct: 10.0,
    tpRMultiple: 3.0,
    useTrailingAtrStop: false,
    trailingAtrMultiplier: 2.5,
    orderMode: 'POST_ONLY_LIMIT',
    enablePyramiding: false,
  };
}

function makeStubLabRun(
  id: string,
  name: string,
  curve: BacktestEquityPoint[],
  retPct: number,
  sharpe: number,
  maxDdPct: number
): LabRunDetail {
  const startTs = curve[0]?.timestamp ?? 1_700_000_000_000;
  const endTs = curve[curve.length - 1]?.timestamp ?? startTs + 30 * DAY_MS;
  return {
    id,
    name,
    strategyId: null,
    sourceType: 'PRESET',
    preset: 'D34_ST34_ISO1Pct',
    timeframe: '1D',
    status: 'COMPLETED',
    config: makeBaseLabConfig(startTs, endTs),
    metrics: {
      finalEquity: curve[curve.length - 1]?.equity ?? 25_000,
      retPct,
      cagrPct: retPct,
      sharpe,
      sortino: sharpe,
      maxDdPct,
      calmar: maxDdPct > 0 ? retPct / maxDdPct : 0,
      profitFactor: 1.8,
      trades: 12,
      winRate: 58,
      avgWinPct: 1.5,
      avgLossPct: -0.9,
      worstTradePct: -1.4,
      tradesOver1PctLoss: 1,
      isoLiqCount: 0,
      feesPaidPct: 0.4,
      fundingPaidPct: 0.1,
      yearlyRetPct: { '2024': retPct },
      startTime: startTs,
      endTime: endTs,
    },
    errorText: null,
    promotedStrategyId: null,
    deployedAccountId: null,
    deployedAt: null,
    createdAt: startTs,
    completedAt: endTs,
    strategySpecJson: null,
    equityCurve: curve,
    trades: [],
    totalTradesCount: 0,
    tradesPage: 1,
    tradesPageSize: 50,
  };
}

describe('Strategy Lab Research & Parity Engine', () => {
  const startTs = Date.UTC(2024, 0, 1);

  it('computes live-vs-Lab parity attribution and flags slippage & return drift', () => {
    const curve: BacktestEquityPoint[] = Array.from({ length: 15 }, (_, i) => ({
      timestamp: startTs + i * DAY_MS,
      equity: 25_000 + i * 250,
      drawdownPct: 0,
    }));
    const labRun = makeStubLabRun('lab-1', 'Quarterly Baseline', curve, 14.0, 2.1, 3.5);
    const labTrades: LabTradeRecord[] = [
      {
        id: 'lt-1',
        runId: 'lab-1',
        symbol: 'ETHUSDT',
        engine: 'KELTNER_BREAKOUT',
        side: 'SHORT',
        qty: 1,
        entryPrice: 3000,
        exitPrice: 2800,
        entryTime: startTs + 2 * DAY_MS,
        exitTime: startTs + 5 * DAY_MS,
        stopLoss: 3200,
        exitReason: 'TAKE_PROFIT',
        unitIndex: 1,
        grossPnl: 200,
        feesUsdt: 4,
        fundingUsdt: 2,
        netPnl: 198,
        pnlPctEquity: 0.79,
        rMultiple: 1.0,
      },
    ];

    const res = computeLiveParityAttribution({
      accountId: 'acct-demo',
      accountName: 'Bybit Demo',
      mode: 'DEMO',
      wallet: {
        source: 'BYBIT_UNIFIED',
        totalEquityUsdt: 25_500,
        availableBalanceUsdt: 20_000,
        totalMarginBalanceUsdt: 25_500,
        cumulativeFundingUsdt: -12,
        btcSpotQty: 0.25,
        btcSpotValueUsdt: 24_000,
        usdtBorrowBalance: 350,
        updatedAt: startTs + 14 * DAY_MS,
      },
      trades: [
        {
          id: 'tr-1',
          sleeveId: 's1',
          symbol: 'ETHUSDT',
          engine: 'KELTNER_BREAKOUT',
          side: 'SHORT',
          qty: 1,
          entryPrice: 3000,
          exitPrice: 2900,
          stopLoss: 3200,
          takeProfit: null,
          rMultiple: 0.5,
          grossPnl: 100,
          fees: 8,
          netPnl: 92,
          exitReason: 'TIME_STOP',
          orderType: 'POST_ONLY_LIMIT',
          openedAt: startTs + 2 * DAY_MS,
          closedAt: startTs + 5 * DAY_MS,
        },
      ],
      fundingEvents: [
        {
          id: 'fe-1',
          execId: 'exec-fe-1',
          symbol: 'ETHUSDT',
          side: 'SHORT',
          positionQty: 1,
          fundingRate: -0.001,
          feeUsdt: -12,
          allocatedSleeves: [{ sleeveId: 's1', feeUsdt: -12 }],
          timestamp: startTs + 4 * DAY_MS,
        },
      ],
      equityHistory: [
        {
          timestamp: startTs,
          totalEquity: 25_000,
          unrealizedPnl: 0,
          realizedPnl: 0,
          grossLeverage: 0,
          drawdownPct: 0,
        },
        {
          timestamp: startTs + 14 * DAY_MS,
          totalEquity: 25_500,
          unrealizedPnl: 0,
          realizedPnl: 500,
          grossLeverage: 0.5,
          drawdownPct: 0,
        },
      ],
      executionStats: {
        totalFills: 4,
        makerFills: 3,
        takerFills: 1,
        makerFillRatePct: 75,
        avgSlippageBps: 6.5,
        totalSlippageUsdt: 15,
        estimatedFeeSavingsUsdt: 8,
        avgChaseAttempts: 1,
        activeAlgoOrders: 0,
        bySymbol: [],
      },
      labRun,
      labTrades,
    });

    assert.ok(Math.abs(res.live.returnPct - 2.0) < 0.05);
    assert.ok(Math.abs(res.lab.returnPct - 14.0) < 0.05);
    assert.ok(Math.abs(res.drift.returnDriftPct - -12.0) < 0.05);
    assert.ok(Math.abs(res.drift.slippageDiffBps - 4.5) < 0.05);
    assert.equal(res.drift.status, 'HIGH_DRIFT');
    assert.equal(res.drift.notes.some((n) => n.includes('UTA USDT borrow')), true);
  });

  it('runs walk-forward validation, 2D parameter sweep, and Monte Carlo + shock stress tests', async () => {
    const totalDays = 260;
    const endTs = startTs + (totalDays - 1) * DAY_MS;
    const dataset: LabResearchDataset = {
      runId: 'lab-research-test',
      runName: 'Research Test',
      config: makeBaseLabConfig(startTs + 60 * DAY_MS, endTs),
      customSpec: null,
      candlesBySymbol: {
        BTCUSDT: makeSyntheticCandles('BTCUSDT', totalDays, startTs, 40_000, 0.0012, 0.025),
        ETHUSDT: makeSyntheticCandles('ETHUSDT', totalDays, startTs, 2_200, 0.0018, 0.035),
      },
      fundingBySymbol: {
        BTCUSDT: [],
        ETHUSDT: [],
      },
    };

    const wf = await runWalkForwardAnalysis(dataset, { folds: 3, inSampleRatio: 0.7 });
    assert.equal(wf.folds.length, 3);
    assert.ok(['ROBUST', 'BORDERLINE', 'OVERFIT_RISK'].includes(wf.verdict));
    assert.equal(wf.folds[0]!.inSampleEnd, wf.folds[0]!.outOfSampleStart);

    const sweep = await runParameterSweep2D(dataset, {
      paramX: 'slAtrMultiplier',
      valuesX: [1.5, 2.5],
      paramY: 'slippageBps',
      valuesY: [1, 5],
    });
    assert.equal(sweep.cells.length, 4);
    assert.notEqual(sweep.bestCell, null);

    const stress = await runStressTestSuite(
      dataset,
      {
        metrics: { retPct: 12, maxDdPct: 5, sharpe: 1.5 },
        trades: [
          {
            id: 't1',
            runId: 'lab-research-test',
            symbol: 'ETHUSDT',
            engine: 'KELTNER_BREAKOUT',
            side: 'LONG',
            qty: 1,
            entryPrice: 2000,
            exitPrice: 2200,
            entryTime: startTs + 70 * DAY_MS,
            exitTime: startTs + 75 * DAY_MS,
            stopLoss: 1900,
            exitReason: 'TAKE_PROFIT',
            unitIndex: 1,
            grossPnl: 200,
            feesUsdt: 4,
            fundingUsdt: 0,
            netPnl: 196,
            pnlPctEquity: 1.8,
            rMultiple: 1.5,
          },
          {
            id: 't2',
            runId: 'lab-research-test',
            symbol: 'BTCUSDT',
            engine: 'KELTNER_BREAKOUT',
            side: 'LONG',
            qty: 0.1,
            entryPrice: 40000,
            exitPrice: 39200,
            entryTime: startTs + 80 * DAY_MS,
            exitTime: startTs + 82 * DAY_MS,
            stopLoss: 39200,
            exitReason: 'STOP_LOSS',
            unitIndex: 1,
            grossPnl: -80,
            feesUsdt: 4,
            fundingUsdt: 0,
            netPnl: -84,
            pnlPctEquity: -0.75,
            rMultiple: -1.0,
          },
        ],
      },
      { iterations: 200, btcCrashPct: 30 }
    );

    assert.equal(stress.monteCarlo.iterations, 200);
    assert.ok(stress.monteCarlo.p5ReturnPct <= stress.monteCarlo.p50ReturnPct);
    assert.ok(stress.monteCarlo.p50ReturnPct <= stress.monteCarlo.p95ReturnPct);
    assert.equal(stress.scenarios.length, 3);
    assert.ok(stress.scenarios.some((s) => s.name === '2x Fees & Slippage'));
    assert.ok(stress.scenarios.some((s) => s.name === '2x Adverse Funding'));
    assert.ok(stress.scenarios[2]!.name.includes('-30% Flash Crash'));
  });

  it('combines multi-strategy portfolios with correlation matrix, diversification ratio, and BTC beta', () => {
    const days = 40;
    const curveA: BacktestEquityPoint[] = [];
    const curveB: BacktestEquityPoint[] = [];
    const btcCandles: Candle[] = [];

    let eqA = 25_000;
    let eqB = 25_000;
    let btcPx = 50_000;

    for (let i = 0; i < days; i++) {
      const ts = startTs + i * DAY_MS;
      const rBtc = Math.sin(i * 0.6) * 0.02 + 0.002;
      const rA = rBtc * 0.9 + 0.001;
      const rB = -rBtc * 0.5 + 0.003;
      if (i > 0) {
        eqA *= 1 + rA;
        eqB *= 1 + rB;
        btcPx *= 1 + rBtc;
      }
      curveA.push({ timestamp: ts, equity: eqA, drawdownPct: 0 });
      curveB.push({ timestamp: ts, equity: eqB, drawdownPct: 0 });
      btcCandles.push({
        symbol: 'BTCUSDT',
        timeframe: '1D',
        openTime: ts,
        closeTime: ts + DAY_MS - 1,
        open: btcPx,
        high: btcPx * 1.01,
        low: btcPx * 0.99,
        close: btcPx,
        volume: 1000,
        confirmed: true,
      });
    }

    const runA = makeStubLabRun('run-a', 'Trend Long', curveA, 15, 1.4, 8);
    const runB = makeStubLabRun('run-b', 'Alt Short Alpha', curveB, 12, 1.8, 5);

    const combined = combineLabPortfolios(
      [
        { run: runA, weight: 60 },
        { run: runB, weight: 40 },
      ],
      50_000,
      btcCandles
    );

    assert.equal(combined.daysAligned, days);
    assert.ok(Math.abs(combined.components[0]!.normalizedWeightPct - 60) < 0.1);
    assert.ok(Math.abs(combined.components[1]!.normalizedWeightPct - 40) < 0.1);
    assert.equal(combined.correlationMatrix[0]![0], 1);
    assert.equal(combined.correlationMatrix[1]![1], 1);
    assert.ok(combined.correlationMatrix[0]![1]! < 0);
    assert.ok(combined.blended.diversificationRatio > 1.2);
    assert.notEqual(combined.blended.netBtcBeta, null);
    assert.equal(combined.equityCurve.length, days);
  });
});
