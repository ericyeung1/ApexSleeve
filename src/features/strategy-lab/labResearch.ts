import type { StrategySpec } from '../../../shared/schemas/strategySpec';
import type {
  BacktestEquityPoint,
  Candle,
  EquitySnapshot,
  ExecutionStats,
  FundingEvent,
  LabParameterSweepCell,
  LabParameterSweepResult,
  LabPortfolioCombineResult,
  LabRunConfig,
  LabRunDetail,
  LabStressScenario,
  LabStressTestResult,
  LabSweepParamKey,
  LabTradeRecord,
  LabWalkForwardFold,
  LabWalkForwardResult,
  LiveParityAttribution,
  TradeRecord,
  TradingMode,
  TradingSymbol,
  WalletSnapshot,
} from '../../../shared/schemas/trading';
import type { LabFundingRate } from './labRepository';
import { runIsolatedLabBacktest } from './labRunner';

const MS_PER_DAY = 86_400_000;

function round2(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 10000) / 10000;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function utcDayKey(ts: number): number {
  return Math.floor(ts / MS_PER_DAY) * MS_PER_DAY;
}

/** Deterministic PRNG (Mulberry32) so Monte Carlo percentiles are reproducible for a given run. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = clamp((sorted.length - 1) * p, 0, sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo] ?? 0;
  const weight = idx - lo;
  return (sorted[lo] ?? 0) * (1 - weight) + (sorted[hi] ?? 0) * weight;
}

function mean(arr: readonly number[]): number {
  if (arr.length === 0) return 0;
  let sum = 0;
  for (const v of arr) sum += v;
  return sum / arr.length;
}

function stdDev(arr: readonly number[]): number {
  if (arr.length < 2) return 0;
  const m = mean(arr);
  let sumSq = 0;
  for (const v of arr) {
    const d = v - m;
    sumSq += d * d;
  }
  return Math.sqrt(sumSq / (arr.length - 1));
}

function pearsonCorrelation(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 2) return 0;
  const ma = mean(a.slice(0, n));
  const mb = mean(b.slice(0, n));
  let cov = 0;
  let va = 0;
  let vb = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i]! - ma;
    const db = b[i]! - mb;
    cov += da * db;
    va += da * da;
    vb += db * db;
  }
  const denom = Math.sqrt(va * vb);
  if (denom <= 1e-12) return 0;
  return clamp(cov / denom, -1, 1);
}

// ============================================================================
// 1. Live vs. Strategy Lab Parity & Drift Attribution
// ============================================================================

export interface ComputeLiveParityInput {
  accountId: string;
  accountName: string;
  mode: TradingMode;
  wallet: WalletSnapshot;
  trades: readonly TradeRecord[];
  fundingEvents: readonly FundingEvent[];
  equityHistory: readonly EquitySnapshot[];
  executionStats: ExecutionStats;
  labRun: LabRunDetail;
  labTrades: readonly LabTradeRecord[];
}

export function computeLiveParityAttribution(
  input: ComputeLiveParityInput
): LiveParityAttribution {
  const {
    accountId,
    accountName,
    mode,
    wallet,
    trades,
    fundingEvents,
    equityHistory,
    executionStats,
    labRun,
    labTrades,
  } = input;

  // Determine live observation window from equityHistory / trades
  const liveTimes: number[] = [];
  for (const pt of equityHistory) liveTimes.push(pt.timestamp);
  for (const tr of trades) {
    liveTimes.push(tr.openedAt, tr.closedAt);
  }
  const now = Date.now();
  const liveStart = liveTimes.length > 0 ? Math.min(...liveTimes) : now - 30 * MS_PER_DAY;
  const liveEnd = liveTimes.length > 0 ? Math.max(...liveTimes) : now;

  // Determine lab window; if overlapping with live window, compare on overlap, else compare full run transparently
  const labStart = labRun.metrics?.startTime ?? labRun.equityCurve[0]?.timestamp ?? liveStart;
  const labEnd =
    labRun.metrics?.endTime ??
    labRun.equityCurve[labRun.equityCurve.length - 1]?.timestamp ??
    liveEnd;

  const overlapStart = Math.max(liveStart, labStart);
  const overlapEnd = Math.min(liveEnd, labEnd);
  const hasMeaningfulOverlap = overlapEnd - overlapStart >= MS_PER_DAY;

  const windowStartTs = hasMeaningfulOverlap ? overlapStart : liveStart;
  const windowEndTs = hasMeaningfulOverlap ? overlapEnd : liveEnd;

  // Live metrics in window
  const scopedLiveTrades = hasMeaningfulOverlap
    ? trades.filter((t) => t.closedAt >= windowStartTs && t.closedAt <= windowEndTs)
    : trades;
  const scopedLiveFunding = hasMeaningfulOverlap
    ? fundingEvents.filter((f) => f.timestamp >= windowStartTs && f.timestamp <= windowEndTs)
    : fundingEvents;

  const scopedLiveEq = hasMeaningfulOverlap
    ? equityHistory.filter((e) => e.timestamp >= windowStartTs && e.timestamp <= windowEndTs)
    : equityHistory;

  const liveStartEq =
    scopedLiveEq.length > 0
      ? scopedLiveEq[0]!.totalEquity
      : Math.max(1, wallet.totalEquityUsdt - scopedLiveTrades.reduce((acc, t) => acc + t.netPnl, 0));
  const liveEndEq =
    scopedLiveEq.length > 0
      ? scopedLiveEq[scopedLiveEq.length - 1]!.totalEquity
      : wallet.totalEquityUsdt;
  const liveReturnPct =
    liveStartEq > 0 ? ((liveEndEq - liveStartEq) / liveStartEq) * 100 : 0;

  const liveRealizedPnlUsdt = scopedLiveTrades.reduce((s, t) => s + t.netPnl, 0);
  const liveFeesUsdt = scopedLiveTrades.reduce((s, t) => s + Math.abs(t.fees), 0);
  const liveFundingUsdt = scopedLiveFunding.reduce((s, f) => s + f.feeUsdt, 0);

  // Lab metrics in matching window (or full run if no calendar overlap)
  const scopedLabTrades = hasMeaningfulOverlap
    ? labTrades.filter((t) => t.exitTime >= windowStartTs && t.exitTime <= windowEndTs)
    : labTrades;

  let labReturnPct = labRun.metrics?.retPct ?? 0;
  if (hasMeaningfulOverlap && labRun.equityCurve.length >= 2) {
    const scopedCurve = labRun.equityCurve.filter(
      (p) => p.timestamp >= windowStartTs && p.timestamp <= windowEndTs
    );
    if (scopedCurve.length >= 2 && scopedCurve[0]!.equity > 0) {
      labReturnPct =
        ((scopedCurve[scopedCurve.length - 1]!.equity - scopedCurve[0]!.equity) /
          scopedCurve[0]!.equity) *
        100;
    }
  }

  const labRealizedPnlUsdt = scopedLabTrades.reduce((s, t) => s + t.netPnl, 0);
  const labFeesUsdt = scopedLabTrades.reduce((s, t) => s + Math.abs(t.feesUsdt), 0);
  const labFundingUsdt = scopedLabTrades.reduce((s, t) => s + t.fundingUsdt, 0);
  const labExpectedSlippageBps = labRun.config.slippageBps;
  const labBorrowInterestUsdt = labRun.metrics?.usdtBorrowInterestUsdt ?? 0;

  // Drift calculations
  const returnDriftPct = liveReturnPct - labReturnPct;
  const tradeCountDiff = scopedLiveTrades.length - scopedLabTrades.length;
  const feeDiffUsdt = liveFeesUsdt - labFeesUsdt;
  const fundingDiffUsdt = liveFundingUsdt - labFundingUsdt;
  const slippageDiffBps = executionStats.avgSlippageBps - labExpectedSlippageBps;

  const btcSpotValueUsdt = wallet.btcSpotValueUsdt ?? 0;
  const usdtBorrowUsdt = wallet.usdtBorrowBalance ?? 0;

  const notes: string[] = [];
  if (!hasMeaningfulOverlap) {
    notes.push(
      'No multi-day calendar overlap between live equity history and the selected Strategy Lab run; comparing full live history against full Lab run.'
    );
  }
  if (Math.abs(slippageDiffBps) >= 3) {
    notes.push(
      `Realized slippage (${round2(executionStats.avgSlippageBps)} bps) differs from Lab assumption (${round2(labExpectedSlippageBps)} bps) by ${round2(slippageDiffBps)} bps.`
    );
  }
  if (usdtBorrowUsdt > 0) {
    notes.push(
      `Active UTA USDT borrow of $${round2(usdtBorrowUsdt)} accrues live borrow interest.`
    );
  }
  if (scopedLiveTrades.length === 0) {
    notes.push('No closed live trades recorded yet in the comparison window.');
  }
  if (notes.length === 0) {
    notes.push('Live execution fills, fees, and funding are tracking closely within Strategy Lab assumptions.');
  }

  const absRetDrift = Math.abs(returnDriftPct);
  const absSlipDrift = Math.abs(slippageDiffBps);
  const status: 'ALIGNED' | 'MODERATE_DRIFT' | 'HIGH_DRIFT' =
    absRetDrift >= 5 || absSlipDrift >= 8
      ? 'HIGH_DRIFT'
      : absRetDrift >= 2 || absSlipDrift >= 3
      ? 'MODERATE_DRIFT'
      : 'ALIGNED';

  return {
    accountId,
    accountName,
    mode,
    runId: labRun.id,
    runName: labRun.name,
    windowStartTs,
    windowEndTs,
    live: {
      returnPct: round2(liveReturnPct),
      tradeCount: scopedLiveTrades.length,
      realizedPnlUsdt: round2(liveRealizedPnlUsdt),
      feesUsdt: round2(liveFeesUsdt),
      fundingUsdt: round2(liveFundingUsdt),
      avgSlippageBps: round2(executionStats.avgSlippageBps),
      makerFillRatePct: round2(executionStats.makerFillRatePct),
      btcSpotValueUsdt: round2(btcSpotValueUsdt),
      usdtBorrowUsdt: round2(usdtBorrowUsdt),
    },
    lab: {
      returnPct: round2(labReturnPct),
      tradeCount: scopedLabTrades.length,
      realizedPnlUsdt: round2(labRealizedPnlUsdt),
      feesUsdt: round2(labFeesUsdt),
      fundingUsdt: round2(labFundingUsdt),
      expectedSlippageBps: round2(labExpectedSlippageBps),
      borrowInterestUsdt: round2(labBorrowInterestUsdt),
    },
    drift: {
      returnDriftPct: round2(returnDriftPct),
      tradeCountDiff,
      feeDiffUsdt: round2(feeDiffUsdt),
      fundingDiffUsdt: round2(fundingDiffUsdt),
      slippageDiffBps: round2(slippageDiffBps),
      status,
      notes,
    },
  };
}

// ============================================================================
// 2. Walk-Forward Validation
// ============================================================================

export interface LabResearchDataset {
  runId: string;
  runName: string;
  config: LabRunConfig;
  customSpec: StrategySpec | null;
  candlesBySymbol: Partial<Record<TradingSymbol, readonly Candle[]>>;
  fundingBySymbol?: Partial<Record<TradingSymbol, readonly LabFundingRate[]>>;
  listingTimeBySymbol?: Partial<Record<TradingSymbol, number>>;
}

function getTimelineBounds(
  config: LabRunConfig,
  candlesBySymbol: Partial<Record<TradingSymbol, readonly Candle[]>>
): { startTs: number; endTs: number } {
  let minTs = Number.POSITIVE_INFINITY;
  let maxTs = Number.NEGATIVE_INFINITY;
  for (const sym of config.symbols) {
    const arr = candlesBySymbol[sym];
    if (!arr || arr.length === 0) continue;
    if (arr[0]!.openTime < minTs) minTs = arr[0]!.openTime;
    const last = arr[arr.length - 1]!.openTime;
    if (last > maxTs) maxTs = last;
  }
  const effectiveStart =
    config.startTs !== null && Number.isFinite(config.startTs) ? config.startTs : minTs;
  const effectiveEnd =
    config.endTs !== null && Number.isFinite(config.endTs) ? config.endTs : maxTs;
  return {
    startTs: Number.isFinite(effectiveStart) ? effectiveStart : 0,
    endTs: Number.isFinite(effectiveEnd) ? effectiveEnd : 0,
  };
}

export async function runWalkForwardAnalysis(
  dataset: LabResearchDataset,
  options: { folds: number; inSampleRatio: number; abortSignal?: AbortSignal }
): Promise<LabWalkForwardResult> {
  const { startTs, endTs } = getTimelineBounds(dataset.config, dataset.candlesBySymbol);
  const totalSpan = endTs - startTs;
  if (totalSpan <= 0) {
    throw new Error('Insufficient candle history to run walk-forward analysis');
  }

  const foldCount = clamp(Math.round(options.folds), 2, 6);
  const isRatio = clamp(options.inSampleRatio, 0.5, 0.85);
  const foldSpan = Math.floor(totalSpan / foldCount);

  const folds: LabWalkForwardFold[] = [];

  for (let i = 0; i < foldCount; i++) {
    if (options.abortSignal?.aborted) {
      throw new Error('Walk-forward analysis cancelled');
    }

    const foldStart = startTs + i * foldSpan;
    const foldEnd = i === foldCount - 1 ? endTs : foldStart + foldSpan;
    const splitTs = foldStart + Math.floor((foldEnd - foldStart) * isRatio);

    const isConfig: LabRunConfig = {
      ...dataset.config,
      startTs: foldStart,
      endTs: splitTs,
    };
    const oosConfig: LabRunConfig = {
      ...dataset.config,
      startTs: splitTs,
      endTs: foldEnd,
    };

    const isResult = await runIsolatedLabBacktest({
      runId: `${dataset.runId}-wf-is-${i + 1}`,
      config: isConfig,
      candlesBySymbol: dataset.candlesBySymbol,
      fundingBySymbol: dataset.fundingBySymbol,
      customSpec: dataset.customSpec,
      listingTimeBySymbol: dataset.listingTimeBySymbol,
      abortSignal: options.abortSignal,
    });

    const oosResult = await runIsolatedLabBacktest({
      runId: `${dataset.runId}-wf-oos-${i + 1}`,
      config: oosConfig,
      candlesBySymbol: dataset.candlesBySymbol,
      fundingBySymbol: dataset.fundingBySymbol,
      customSpec: dataset.customSpec,
      listingTimeBySymbol: dataset.listingTimeBySymbol,
      abortSignal: options.abortSignal,
    });

    folds.push({
      fold: i + 1,
      inSampleStart: foldStart,
      inSampleEnd: splitTs,
      outOfSampleStart: splitTs,
      outOfSampleEnd: foldEnd,
      isReturnPct: round2(isResult.metrics.retPct),
      isSharpe: round2(isResult.metrics.sharpe),
      isMaxDdPct: round2(isResult.metrics.maxDdPct),
      isTrades: isResult.metrics.trades,
      oosReturnPct: round2(oosResult.metrics.retPct),
      oosSharpe: round2(oosResult.metrics.sharpe),
      oosMaxDdPct: round2(oosResult.metrics.maxDdPct),
      oosWinRatePct: round2(oosResult.metrics.winRate),
      oosTrades: oosResult.metrics.trades,
    });
  }

  const avgIsSharpe = mean(folds.map((f) => f.isSharpe));
  const avgOosSharpe = mean(folds.map((f) => f.oosSharpe));
  const oosSharpeRetentionPct =
    Math.abs(avgIsSharpe) > 0.05
      ? (avgOosSharpe / avgIsSharpe) * 100
      : avgOosSharpe >= 0
      ? 100
      : 0;
  const avgOosReturnPct = mean(folds.map((f) => f.oosReturnPct));
  const worstOosMaxDdPct = folds.reduce((m, f) => Math.max(m, f.oosMaxDdPct), 0);

  const positiveOosFolds = folds.filter((f) => f.oosReturnPct > 0).length;
  const verdict: 'ROBUST' | 'BORDERLINE' | 'OVERFIT_RISK' =
    avgOosSharpe >= 0.7 && oosSharpeRetentionPct >= 60 && positiveOosFolds >= Math.ceil(foldCount * 0.6)
      ? 'ROBUST'
      : avgOosSharpe >= 0.25 && oosSharpeRetentionPct >= 35
      ? 'BORDERLINE'
      : 'OVERFIT_RISK';

  return {
    runId: dataset.runId,
    runName: dataset.runName,
    folds,
    avgIsSharpe: round2(avgIsSharpe),
    avgOosSharpe: round2(avgOosSharpe),
    oosSharpeRetentionPct: round2(oosSharpeRetentionPct),
    avgOosReturnPct: round2(avgOosReturnPct),
    worstOosMaxDdPct: round2(worstOosMaxDdPct),
    verdict,
  };
}

// ============================================================================
// 3. 2D Parameter Sensitivity Sweep
// ============================================================================

function applySweepOverride(
  config: LabRunConfig,
  spec: StrategySpec | null,
  key: LabSweepParamKey,
  rawVal: number
): { config: LabRunConfig; spec: StrategySpec | null } {
  const nextConfig: LabRunConfig = { ...config };
  const nextSpec: StrategySpec | null = spec ? structuredClone(spec) : null;

  switch (key) {
    case 'slAtrMultiplier': {
      const v = clamp(rawVal, 0.25, 15);
      nextConfig.slAtrMultiplier = v;
      if (nextSpec) nextSpec.risk.slAtrMultiplier = v;
      break;
    }
    case 'tpRMultiple': {
      const v = clamp(rawVal, 0.5, 50);
      nextConfig.tpRMultiple = v;
      if (nextSpec) nextSpec.risk.tpRMultiple = v;
      break;
    }
    case 'maxConcurrentPositions': {
      const v = Math.round(clamp(rawVal, 1, 50));
      nextConfig.maxConcurrentPositions = v;
      if (nextSpec) nextSpec.universe.maxConcurrentPositions = v;
      break;
    }
    case 'riskPerTradePct': {
      const v = clamp(rawVal, 0.1, 25);
      nextConfig.riskPerTradePct = v;
      if (nextSpec) nextSpec.risk.riskPerTradePct = v;
      break;
    }
    case 'maxHoldBars': {
      const v = Math.round(clamp(rawVal, 1, 365));
      if (nextSpec) nextSpec.risk.maxHoldBars = v;
      break;
    }
    case 'slotNotionalPct': {
      const v = clamp(rawVal, 0.5, 100);
      if (nextSpec) {
        nextSpec.risk.sizingMode = 'FIXED_NOTIONAL_PCT';
        nextSpec.risk.slotNotionalPct = v;
      } else {
        nextConfig.riskPerTradePct = clamp(v / 5, 0.1, 25);
      }
      break;
    }
    case 'feeBpsTaker': {
      const v = clamp(rawVal, 0, 100);
      nextConfig.feeBpsTaker = v;
      if (nextSpec?.backtestDefaults) nextSpec.backtestDefaults.feeBpsTaker = v;
      break;
    }
    case 'slippageBps': {
      const v = clamp(rawVal, 0, 100);
      nextConfig.slippageBps = v;
      if (nextSpec?.backtestDefaults) nextSpec.backtestDefaults.slippageBps = v;
      break;
    }
  }

  return { config: nextConfig, spec: nextSpec };
}

export async function runParameterSweep2D(
  dataset: LabResearchDataset,
  options: {
    paramX: LabSweepParamKey;
    valuesX: readonly number[];
    paramY: LabSweepParamKey;
    valuesY: readonly number[];
    abortSignal?: AbortSignal;
  }
): Promise<LabParameterSweepResult> {
  const cells: LabParameterSweepCell[] = [];
  let bestCell: LabParameterSweepCell | null = null;

  for (const x of options.valuesX) {
    for (const y of options.valuesY) {
      if (options.abortSignal?.aborted) {
        throw new Error('Parameter sweep cancelled');
      }

      const step1 = applySweepOverride(dataset.config, dataset.customSpec, options.paramX, x);
      const step2 = applySweepOverride(step1.config, step1.spec, options.paramY, y);

      const res = await runIsolatedLabBacktest({
        runId: `${dataset.runId}-sw-${x}-${y}`,
        config: step2.config,
        candlesBySymbol: dataset.candlesBySymbol,
        fundingBySymbol: dataset.fundingBySymbol,
        customSpec: step2.spec,
        listingTimeBySymbol: dataset.listingTimeBySymbol,
        abortSignal: options.abortSignal,
      });

      const cell: LabParameterSweepCell = {
        x,
        y,
        totalReturnPct: round2(res.metrics.retPct),
        sharpeRatio: round2(res.metrics.sharpe),
        maxDrawdownPct: round2(res.metrics.maxDdPct),
        profitFactor: round2(res.metrics.profitFactor),
        totalTrades: res.metrics.trades,
      };
      cells.push(cell);

      if (
        cell.totalTrades > 0 &&
        (!bestCell ||
          cell.sharpeRatio > bestCell.sharpeRatio ||
          (cell.sharpeRatio === bestCell.sharpeRatio &&
            cell.totalReturnPct > bestCell.totalReturnPct))
      ) {
        bestCell = cell;
      }
    }
  }

  if (!bestCell && cells.length > 0) {
    bestCell = [...cells].sort((a, b) => b.totalReturnPct - a.totalReturnPct)[0] ?? null;
  }

  return {
    runId: dataset.runId,
    runName: dataset.runName,
    paramX: options.paramX,
    valuesX: [...options.valuesX],
    paramY: options.paramY,
    valuesY: [...options.valuesY],
    cells,
    bestCell,
  };
}

// ============================================================================
// 4. Monte Carlo Bootstrap & Deterministic Stress Scenarios
// ============================================================================

function injectBtcCrash(
  candlesBySymbol: Partial<Record<TradingSymbol, readonly Candle[]>>,
  benchmarkSymbol: TradingSymbol,
  crashPct: number
): Partial<Record<TradingSymbol, readonly Candle[]>> {
  const btc = candlesBySymbol[benchmarkSymbol];
  if (!btc || btc.length < 10) return candlesBySymbol;

  const shockIndex = Math.floor(btc.length * 0.55);
  const multiplier = clamp(1 - crashPct / 100, 0.2, 0.95);
  const shockedBtc: Candle[] = btc.map((c, idx) => {
    if (idx < shockIndex) return c;
    if (idx === shockIndex) {
      const shockedClose = c.open * multiplier;
      return {
        ...c,
        low: Math.min(c.low * multiplier, shockedClose),
        close: shockedClose,
      };
    }
    return {
      ...c,
      open: c.open * multiplier,
      high: c.high * multiplier,
      low: c.low * multiplier,
      close: c.close * multiplier,
    };
  });

  return {
    ...candlesBySymbol,
    [benchmarkSymbol]: shockedBtc,
  };
}

function amplifyAdverseFunding(
  fundingBySymbol: Partial<Record<TradingSymbol, readonly LabFundingRate[]>> | undefined,
  multiplier: number
): Partial<Record<TradingSymbol, readonly LabFundingRate[]>> | undefined {
  if (!fundingBySymbol) return undefined;
  const out: Partial<Record<TradingSymbol, readonly LabFundingRate[]>> = {};
  for (const [sym, rates] of Object.entries(fundingBySymbol)) {
    if (!rates) continue;
    out[sym as TradingSymbol] = rates.map((r) => ({
      ...r,
      // Double magnitude of funding stress (especially negative short-bleed rates)
      fundingRate: r.fundingRate < 0 ? r.fundingRate * multiplier : r.fundingRate * 0.5,
    }));
  }
  return out;
}

export async function runStressTestSuite(
  dataset: LabResearchDataset,
  baseline: {
    metrics: { retPct: number; maxDdPct: number; sharpe: number };
    trades: readonly LabTradeRecord[];
  },
  options: { iterations: number; btcCrashPct: number; abortSignal?: AbortSignal }
): Promise<LabStressTestResult> {
  const iterations = clamp(Math.round(options.iterations), 100, 1000);
  const btcCrashPct = clamp(options.btcCrashPct, 10, 60);

  // 1) Seeded Monte Carlo trade-return bootstrap
  const tradeReturns = baseline.trades.map((t) => clamp(t.pnlPctEquity / 100, -0.95, 5));
  const rng = mulberry32(hashSeed(`${dataset.runId}:${tradeReturns.length}:${iterations}`));
  const terminalReturns: number[] = [];
  const maxDrawdowns: number[] = [];
  let profitablePaths = 0;

  if (tradeReturns.length > 0) {
    for (let iter = 0; iter < iterations; iter++) {
      let equity = 1.0;
      let peak = 1.0;
      let maxDd = 0;
      for (let step = 0; step < tradeReturns.length; step++) {
        const pick = Math.floor(rng() * tradeReturns.length);
        const r = tradeReturns[pick] ?? 0;
        equity = Math.max(0.01, equity * (1 + r));
        if (equity > peak) peak = equity;
        const dd = ((peak - equity) / peak) * 100;
        if (dd > maxDd) maxDd = dd;
      }
      const totalRetPct = (equity - 1) * 100;
      terminalReturns.push(totalRetPct);
      maxDrawdowns.push(maxDd);
      if (totalRetPct > 0) profitablePaths += 1;
    }
  } else {
    for (let iter = 0; iter < iterations; iter++) {
      terminalReturns.push(baseline.metrics.retPct);
      maxDrawdowns.push(baseline.metrics.maxDdPct);
      if (baseline.metrics.retPct > 0) profitablePaths += 1;
    }
  }

  terminalReturns.sort((a, b) => a - b);
  maxDrawdowns.sort((a, b) => a - b);

  // 2) Deterministic stress scenarios
  const scenarios: LabStressScenario[] = [];

  // Scenario A: 2x Fees & Slippage
  const highCostConfig: LabRunConfig = {
    ...dataset.config,
    feeBpsTaker: clamp(dataset.config.feeBpsTaker * 2, 0, 100),
    feeBpsMaker: clamp(dataset.config.feeBpsMaker * 2, 0, 100),
    slippageBps: clamp(Math.max(dataset.config.slippageBps * 2, 4), 0, 100),
  };
  const highCostSpec = dataset.customSpec ? structuredClone(dataset.customSpec) : null;
  if (highCostSpec?.backtestDefaults) {
    highCostSpec.backtestDefaults.feeBpsTaker = highCostConfig.feeBpsTaker;
    highCostSpec.backtestDefaults.feeBpsMaker = highCostConfig.feeBpsMaker;
    highCostSpec.backtestDefaults.slippageBps = highCostConfig.slippageBps;
  }
  const costRes = await runIsolatedLabBacktest({
    runId: `${dataset.runId}-stress-cost`,
    config: highCostConfig,
    candlesBySymbol: dataset.candlesBySymbol,
    fundingBySymbol: dataset.fundingBySymbol,
    customSpec: highCostSpec,
    listingTimeBySymbol: dataset.listingTimeBySymbol,
    abortSignal: options.abortSignal,
  });
  scenarios.push({
    name: '2x Fees & Slippage',
    description: `Doubles taker/maker fees (${round2(highCostConfig.feeBpsTaker)} / ${round2(highCostConfig.feeBpsMaker)} bps) and slippage (${round2(highCostConfig.slippageBps)} bps).`,
    totalReturnPct: round2(costRes.metrics.retPct),
    maxDrawdownPct: round2(costRes.metrics.maxDdPct),
    sharpeRatio: round2(costRes.metrics.sharpe),
    deltaReturnPct: round2(costRes.metrics.retPct - baseline.metrics.retPct),
  });

  // Scenario B: 2x Adverse Funding
  const fundingRes = await runIsolatedLabBacktest({
    runId: `${dataset.runId}-stress-funding`,
    config: { ...dataset.config, includeFunding: true },
    candlesBySymbol: dataset.candlesBySymbol,
    fundingBySymbol: amplifyAdverseFunding(dataset.fundingBySymbol, 2.0),
    customSpec: dataset.customSpec,
    listingTimeBySymbol: dataset.listingTimeBySymbol,
    abortSignal: options.abortSignal,
  });
  scenarios.push({
    name: '2x Adverse Funding',
    description: 'Doubles negative funding bleed and halves favorable funding carry across all symbols.',
    totalReturnPct: round2(fundingRes.metrics.retPct),
    maxDrawdownPct: round2(fundingRes.metrics.maxDdPct),
    sharpeRatio: round2(fundingRes.metrics.sharpe),
    deltaReturnPct: round2(fundingRes.metrics.retPct - baseline.metrics.retPct),
  });

  // Scenario C: BTC Overnight Flash Crash
  const crashedCandles = injectBtcCrash(
    dataset.candlesBySymbol,
    dataset.config.benchmarkSymbol,
    btcCrashPct
  );
  const crashRes = await runIsolatedLabBacktest({
    runId: `${dataset.runId}-stress-btc-crash`,
    config: dataset.config,
    candlesBySymbol: crashedCandles,
    fundingBySymbol: dataset.fundingBySymbol,
    customSpec: dataset.customSpec,
    listingTimeBySymbol: dataset.listingTimeBySymbol,
    abortSignal: options.abortSignal,
  });
  scenarios.push({
    name: `${dataset.config.benchmarkSymbol} -${round2(btcCrashPct)}% Flash Crash`,
    description: `Injects a single-bar -${round2(btcCrashPct)}% drop on ${dataset.config.benchmarkSymbol} mid-window to stress Spot BTC collateral and benchmark filters.`,
    totalReturnPct: round2(crashRes.metrics.retPct),
    maxDrawdownPct: round2(crashRes.metrics.maxDdPct),
    sharpeRatio: round2(crashRes.metrics.sharpe),
    deltaReturnPct: round2(crashRes.metrics.retPct - baseline.metrics.retPct),
  });

  return {
    runId: dataset.runId,
    runName: dataset.runName,
    baselineReturnPct: round2(baseline.metrics.retPct),
    baselineMaxDdPct: round2(baseline.metrics.maxDdPct),
    baselineSharpe: round2(baseline.metrics.sharpe),
    monteCarlo: {
      iterations,
      p5ReturnPct: round2(percentile(terminalReturns, 0.05)),
      p50ReturnPct: round2(percentile(terminalReturns, 0.5)),
      p95ReturnPct: round2(percentile(terminalReturns, 0.95)),
      p50MaxDdPct: round2(percentile(maxDrawdowns, 0.5)),
      p95MaxDdPct: round2(percentile(maxDrawdowns, 0.95)),
      probProfitablePct: round2((profitablePaths / iterations) * 100),
    },
    scenarios,
  };
}

// ============================================================================
// 5. Multi-Strategy Portfolio Combiner
// ============================================================================

export interface CombineRunComponentInput {
  run: LabRunDetail;
  weight: number;
}

function buildDailyEquityMap(curve: readonly BacktestEquityPoint[]): Map<number, number> {
  const map = new Map<number, number>();
  for (const pt of curve) {
    if (!Number.isFinite(pt.equity) || pt.equity <= 0) continue;
    map.set(utcDayKey(pt.timestamp), pt.equity);
  }
  return map;
}

export function combineLabPortfolios(
  items: readonly CombineRunComponentInput[],
  initialEquity: number,
  btcDailyCandles?: readonly Candle[]
): LabPortfolioCombineResult {
  if (items.length < 2) {
    throw new Error('Select at least 2 completed Strategy Lab runs to combine');
  }

  const totalWeight = items.reduce((s, item) => s + item.weight, 0);
  if (totalWeight <= 0) {
    throw new Error('Portfolio weights must sum to a positive number');
  }
  const weights = items.map((item) => item.weight / totalWeight);

  // Build daily equity maps and find overlapping calendar day bounds
  const maps = items.map((item) => buildDailyEquityMap(item.run.equityCurve));
  let overlapStart = Number.NEGATIVE_INFINITY;
  let overlapEnd = Number.POSITIVE_INFINITY;

  for (const m of maps) {
    if (m.size < 2) {
      throw new Error('Every selected run must have at least 2 equity curve days');
    }
    const keys = Array.from(m.keys()).sort((a, b) => a - b);
    overlapStart = Math.max(overlapStart, keys[0]!);
    overlapEnd = Math.min(overlapEnd, keys[keys.length - 1]!);
  }

  if (overlapEnd <= overlapStart) {
    throw new Error('Selected Strategy Lab runs do not share an overlapping date range');
  }

  // Union of all day keys within [overlapStart, overlapEnd], forward-filled per component
  const daySet = new Set<number>();
  for (const m of maps) {
    for (const k of m.keys()) {
      if (k >= overlapStart && k <= overlapEnd) daySet.add(k);
    }
  }
  const alignedDays = Array.from(daySet).sort((a, b) => a - b);
  if (alignedDays.length < 2) {
    throw new Error('Not enough overlapping days across selected Strategy Lab runs');
  }

  // Build forward-filled equity series & daily returns per component
  const compDailyReturns: number[][] = items.map(() => []);
  const compSeries: number[][] = items.map(() => []);

  for (let i = 0; i < items.length; i++) {
    const m = maps[i]!;
    // Find initial value at or before overlapStart
    const sortedKeys = Array.from(m.keys()).sort((a, b) => a - b);
    let lastVal = m.get(sortedKeys[0]!)!;
    for (const k of sortedKeys) {
      if (k <= overlapStart) lastVal = m.get(k)!;
      else break;
    }

    for (let dIdx = 0; dIdx < alignedDays.length; dIdx++) {
      const day = alignedDays[dIdx]!;
      const observed = m.get(day);
      if (observed !== undefined) lastVal = observed;
      compSeries[i]!.push(lastVal);
      if (dIdx > 0) {
        const prev = compSeries[i]![dIdx - 1]!;
        compDailyReturns[i]!.push(prev > 0 ? (lastVal - prev) / prev : 0);
      }
    }
  }

  // Blended weighted daily returns and equity curve
  const blendedDailyReturns: number[] = [];
  const equityCurve: BacktestEquityPoint[] = [];
  let equity = initialEquity;
  let peak = initialEquity;
  let maxDdPct = 0;

  equityCurve.push({
    timestamp: alignedDays[0]!,
    equity: round2(equity),
    drawdownPct: 0,
  });

  const numReturnDays = alignedDays.length - 1;
  for (let d = 0; d < numReturnDays; d++) {
    let r = 0;
    for (let i = 0; i < items.length; i++) {
      r += weights[i]! * (compDailyReturns[i]![d] ?? 0);
    }
    blendedDailyReturns.push(r);
    equity = Math.max(1, equity * (1 + r));
    if (equity > peak) peak = equity;
    const ddPct = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
    if (ddPct > maxDdPct) maxDdPct = ddPct;
    equityCurve.push({
      timestamp: alignedDays[d + 1]!,
      equity: round2(equity),
      drawdownPct: round2(ddPct),
    });
  }

  // Blended KPIs
  const totalReturnPct = initialEquity > 0 ? ((equity - initialEquity) / initialEquity) * 100 : 0;
  const elapsedYears = Math.max((overlapEnd - overlapStart) / (365.25 * MS_PER_DAY), 1 / 365.25);
  const cagrPct =
    equity > 0 && initialEquity > 0
      ? (Math.pow(equity / initialEquity, 1 / elapsedYears) - 1) * 100
      : 0;

  const avgDailyR = mean(blendedDailyReturns);
  const dailyVol = stdDev(blendedDailyReturns);
  const sharpeRatio = dailyVol > 1e-10 ? (avgDailyR / dailyVol) * Math.sqrt(365) : 0;

  // Diversification ratio: weighted avg standalone vol / portfolio vol
  const weightedVolSum = items.reduce(
    (s, _item, idx) => s + weights[idx]! * stdDev(compDailyReturns[idx]!),
    0
  );
  const diversificationRatio = dailyVol > 1e-10 ? weightedVolSum / dailyVol : 1;

  // Pairwise correlation matrix
  const correlationMatrix: number[][] = items.map((_, i) =>
    items.map((__, j) =>
      i === j ? 1 : round4(pearsonCorrelation(compDailyReturns[i]!, compDailyReturns[j]!))
    )
  );

  // Net BTC beta if BTC candles available over the aligned window
  let netBtcBeta: number | null = null;
  if (btcDailyCandles && btcDailyCandles.length >= 2) {
    const btcMap = new Map<number, number>();
    for (const c of btcDailyCandles) {
      if (c.close > 0) btcMap.set(utcDayKey(c.openTime), c.close);
    }
    const btcReturns: number[] = [];
    const pairedPortfolioReturns: number[] = [];
    for (let d = 1; d < alignedDays.length; d++) {
      const prevPx = btcMap.get(alignedDays[d - 1]!);
      const currPx = btcMap.get(alignedDays[d]!);
      if (prevPx && currPx && prevPx > 0) {
        btcReturns.push((currPx - prevPx) / prevPx);
        pairedPortfolioReturns.push(blendedDailyReturns[d - 1]!);
      }
    }
    if (btcReturns.length >= 5) {
      const mBtc = mean(btcReturns);
      const mPort = mean(pairedPortfolioReturns);
      let cov = 0;
      let varBtc = 0;
      for (let k = 0; k < btcReturns.length; k++) {
        const db = btcReturns[k]! - mBtc;
        cov += db * (pairedPortfolioReturns[k]! - mPort);
        varBtc += db * db;
      }
      if (varBtc > 1e-12) {
        netBtcBeta = round4(cov / varBtc);
      }
    }
  }

  return {
    components: items.map((item, idx) => ({
      runId: item.run.id,
      name: item.run.name,
      normalizedWeightPct: round2(weights[idx]! * 100),
      standaloneReturnPct: round2(item.run.metrics?.retPct ?? 0),
      standaloneMaxDdPct: round2(item.run.metrics?.maxDdPct ?? 0),
      standaloneSharpe: round2(item.run.metrics?.sharpe ?? 0),
    })),
    overlapStartTs: overlapStart,
    overlapEndTs: overlapEnd,
    daysAligned: alignedDays.length,
    blended: {
      initialEquity: round2(initialEquity),
      finalEquity: round2(equity),
      totalReturnPct: round2(totalReturnPct),
      cagrPct: round2(cagrPct),
      maxDrawdownPct: round2(maxDdPct),
      sharpeRatio: round2(sharpeRatio),
      netBtcBeta,
      diversificationRatio: round2(diversificationRatio),
    },
    correlationMatrix,
    equityCurve,
  };
}
