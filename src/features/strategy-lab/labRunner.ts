import crypto from 'node:crypto';
import type { StrategySpec } from '../../../shared/schemas/strategySpec';
import {
  STRATEGY_SPEC_SCHEMA_VERSION,
  buildD34St34Iso1PctExampleSpec,
  parseAndValidateStrategySpec,
} from '../../../shared/schemas/strategySpec';
import type {
  BacktestEquityPoint,
  Candle,
  EngineType,
  IndicatorSnapshot,
  InstrumentInfo,
  LabExitReason,
  LabRunConfig,
  LabRunMetrics,
  LabTradeRecord,
  OrderMode,
  PositionSide,
  PresetName,
  Timeframe,
  TradingSymbol,
} from '../../../shared/schemas/trading';
import { DEFAULT_BYBIT_INSTRUMENTS } from '../market-data/marketDataRepository';
import {
  calculatePositionSize,
  calculateStopsAndTargets,
  checkGrossLeverageCap,
  computeSpotCollateralRebalance,
  isSpotRebalanceDue,
  roundToTickSize,
  shouldTriggerLockout,
  updateTrailingAtrStop,
} from '../risk/riskMath';
import {
  computeSeriesIndicators,
  evaluateSleeveSignal,
  filterConfirmedClosedCandles,
} from '../strategy-engine/indicators';
import {
  type CausalSpecSeriesEvaluator,
  type CompiledStrategySpec,
  compileStrategySpec,
  createCausalSpecEvaluator,
} from '../strategy-engine/specEngine';
import { timeframeToMs } from './labDataService';
import type { LabFundingRate } from './labRepository';

const ISOLATED_MMR = 0.005;
const YIELD_EVERY_TIMESTAMPS = 250;
const MAX_EQUITY_CURVE_POINTS = 600;

export interface LabRunProgress {
  processedSteps: number;
  totalSteps: number;
  progressPct: number;
  stage: string;
}

export interface LabRunnerInput {
  runId: string;
  config: LabRunConfig;
  /** Candles per symbol (including optional warmup bars before config.startTs). */
  candlesBySymbol: Partial<Record<TradingSymbol, readonly Candle[]>>;
  /** Optional 8h funding history per symbol sorted ascending by fundingTime. */
  fundingBySymbol?: Partial<Record<TradingSymbol, readonly LabFundingRate[]>>;
  /** Required when config.sourceType === 'CUSTOM_SPEC'. */
  customSpec?: StrategySpec | null;
  /** Optional instrument metadata overrides. */
  instruments?: Partial<Record<TradingSymbol, InstrumentInfo>>;
  /** Optional listing timestamp (ms) per symbol from instrument metadata or bulk import. */
  listingTimeBySymbol?: Partial<Record<TradingSymbol, number>>;
  /** Cooperative cancellation signal. */
  abortSignal?: AbortSignal;
  /** Progress callback emitted periodically during simulation. */
  onProgress?: (progress: LabRunProgress) => void;
}

export interface LabRunnerOutput {
  status: 'COMPLETED' | 'CANCELLED';
  metrics: LabRunMetrics;
  equityCurve: BacktestEquityPoint[];
  trades: LabTradeRecord[];
  strategySpecJson: string;
  barsSimulated: number;
  startTime: number;
  endTime: number;
}

interface SleeveRunnerDef {
  sleeveId: string;
  symbol: TradingSymbol;
  engine: EngineType;
  timeframe: Timeframe;
  allocationWeight: number;
  isPortfolioSized: boolean;
}

interface PendingAction {
  sleeveId: string;
  action: 'OPEN_LONG' | 'OPEN_SHORT' | 'EXIT_TO_FLAT';
  exitReason?: LabExitReason;
  signalBarIndex: number;
  signalAtr14: number;
  signalSlPct: number | null;
  score: number;
}

interface SimPosition {
  sleeveId: string;
  symbol: TradingSymbol;
  engine: EngineType;
  side: PositionSide;
  qty: number;
  entryPrice: number;
  entryTime: number;
  entryBarIndex: number;
  entryEquity: number;
  stopLoss: number;
  takeProfit: number | null;
  trailingStopPrice: number | null;
  slDistance: number;
  isolatedMarginUsdt: number | null;
  isolatedLiqPrice: number | null;
  entryFeeUsdt: number;
  fundingUsdt: number;
  unitIndex: number;
}

function getExecutionFeeRate(orderMode: OrderMode, feeBpsMaker: number, feeBpsTaker: number): number {
  return (orderMode === 'POST_ONLY_LIMIT' ? feeBpsMaker : feeBpsTaker) / 10_000;
}

function buildSleeveDefs(
  config: LabRunConfig,
  compiledCustom: CompiledStrategySpec | null
): SleeveRunnerDef[] {
  const symbols = Array.from(new Set(config.symbols));
  if (config.sourceType === 'CUSTOM_SPEC' && compiledCustom) {
    return symbols.map((symbol) => ({
      sleeveId: `${symbol}_CUSTOM`,
      symbol,
      engine: 'CUSTOM_SPEC',
      timeframe: config.timeframe,
      allocationWeight: 1,
      isPortfolioSized: true,
    }));
  }

  const preset: PresetName = config.preset ?? 'D34_ST34_ISO1Pct';
  if (preset === 'D34_ST34_ISO1Pct') {
    return symbols.map((symbol) => ({
      sleeveId: `${symbol}_D34ST34`,
      symbol,
      engine: 'DONCHIAN_SUPERTREND',
      timeframe: config.timeframe,
      allocationWeight: 1,
      isPortfolioSized: true,
    }));
  }

  if (preset === '4Coin_Keltner') {
    const weight = 1 / Math.max(1, symbols.length);
    return symbols.map((symbol) => ({
      sleeveId: `${symbol}_KELTNER`,
      symbol,
      engine: 'KELTNER_BREAKOUT',
      timeframe: config.timeframe,
      allocationWeight: weight,
      isPortfolioSized: false,
    }));
  }

  // 8Sleeve_Dual
  const totalSleeves = Math.max(1, symbols.length * 2);
  const weight = 1 / totalSleeves;
  const defs: SleeveRunnerDef[] = [];
  for (const symbol of symbols) {
    defs.push({
      sleeveId: `${symbol}_KELTNER`,
      symbol,
      engine: 'KELTNER_BREAKOUT',
      timeframe: config.timeframe,
      allocationWeight: weight,
      isPortfolioSized: false,
    });
    defs.push({
      sleeveId: `${symbol}_SUPERTREND`,
      symbol,
      engine: 'SUPERTREND_EMA200',
      timeframe: config.timeframe,
      allocationWeight: weight,
      isPortfolioSized: false,
    });
  }
  return defs;
}

function downsampleEquityCurve(
  points: readonly BacktestEquityPoint[],
  maxPoints: number = MAX_EQUITY_CURVE_POINTS
): BacktestEquityPoint[] {
  if (points.length <= maxPoints) {
    return points.slice();
  }
  const result: BacktestEquityPoint[] = [points[0]];
  const innerCount = maxPoints - 2;
  const bucketCount = Math.max(1, Math.floor(innerCount / 2));
  const span = points.length - 2;

  for (let b = 0; b < bucketCount; b += 1) {
    const start = 1 + Math.floor((b * span) / bucketCount);
    const end = Math.min(points.length - 2, 1 + Math.floor(((b + 1) * span) / bucketCount) - 1);
    if (start > end) continue;

    let minIdx = start;
    let maxIdx = start;
    for (let i = start + 1; i <= end; i += 1) {
      if (points[i].equity < points[minIdx].equity) minIdx = i;
      if (points[i].equity > points[maxIdx].equity) maxIdx = i;
    }

    if (minIdx === maxIdx) {
      result.push(points[minIdx]);
    } else if (minIdx < maxIdx) {
      result.push(points[minIdx], points[maxIdx]);
    } else {
      result.push(points[maxIdx], points[minIdx]);
    }
  }

  result.push(points[points.length - 1]);
  return result;
}

function sanitizeSpecId(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned.length >= 2 ? cleaned : `lab-strategy-${Date.now()}`;
}

/**
 * Synthesizes a valid `apexsleeve.strategy.v1` StrategySpec for any Strategy Lab run
 * (either preserving a custom spec or materializing a preset) with `backtestRef` attached.
 */
export function buildFrozenRunStrategySpec(params: {
  runId: string;
  config: LabRunConfig;
  customSpec?: StrategySpec | null;
  metrics: LabRunMetrics;
}): StrategySpec {
  const { runId, config, customSpec, metrics } = params;

  const backtestRef = {
    runId,
    cagr: Number(metrics.cagrPct.toFixed(2)),
    sharpe: Number(metrics.sharpe.toFixed(2)),
    maxDrawdownPct: Number(metrics.maxDdPct.toFixed(2)),
    winRatePct: Number(metrics.winRate.toFixed(2)),
    profitFactor: Number(metrics.profitFactor.toFixed(2)),
    worstTradePct: Number(metrics.worstTradePct.toFixed(2)),
  };

  let candidate: unknown;

  if (config.sourceType === 'CUSTOM_SPEC' && customSpec) {
    candidate = {
      ...customSpec,
      schemaVersion: STRATEGY_SPEC_SCHEMA_VERSION,
      rules: {
        ...customSpec.rules,
        filters: {
          ...customSpec.rules.filters,
          ...(config.reentryLockoutAfterStop !== undefined
            ? { reentryLockoutAfterStop: config.reentryLockoutAfterStop }
            : {}),
        },
      },
      backtestDefaults: {
        ...(customSpec.backtestDefaults ?? {}),
        initialEquityUsdt: config.initialEquity,
        feeBpsMaker: config.feeBpsMaker,
        feeBpsTaker: config.feeBpsTaker,
        slippageBps: config.slippageBps,
        includeFunding: config.includeFunding,
        ...(config.stopLossSlippageBps !== undefined
          ? { stopLossSlippageBps: config.stopLossSlippageBps }
          : {}),
        ...(config.exitFillTiming !== undefined ? { exitFillTiming: config.exitFillTiming } : {}),
        ...(config.startTs !== null
          ? { startDate: new Date(config.startTs).toISOString().slice(0, 10) }
          : {}),
        ...(config.endTs !== null
          ? { endDate: new Date(config.endTs).toISOString().slice(0, 10) }
          : {}),
      },
      backtestRef,
    };
  } else {
    const preset: PresetName = config.preset ?? 'D34_ST34_ISO1Pct';
    const nowIso = new Date().toISOString();

    if (preset === 'D34_ST34_ISO1Pct') {
      const base = buildD34St34Iso1PctExampleSpec();
      candidate = {
        ...base,
        id: sanitizeSpecId(`lab-${preset}-${runId.slice(0, 8)}`),
        name: config.name || `${preset} (Lab)`,
        createdAt: nowIso,
        tags: Array.from(new Set([...base.tags, 'strategy-lab'])),
        backtestRef,
        universe: {
          ...base.universe,
          timeframe: config.timeframe,
          symbols: config.symbols,
          benchmarkSymbol: config.benchmarkSymbol,
          maxConcurrentPositions: config.maxConcurrentPositions,
        },
        rules: {
          ...base.rules,
          filters: {
            ...base.rules.filters,
            cooldownBarsAfterStop: config.cooldownBars,
          },
        },
        risk: {
          ...base.risk,
          riskPerTradePct: config.riskPerTradePct,
          maxLeverage: config.maxLeverage,
          maxGrossLeverageCap: config.maxGrossLeverageCap,
          slAtrMultiplier: config.slAtrMultiplier,
          slMinPct: config.slMinDistancePct,
          slMaxPct: config.slMaxDistancePct,
          tpRMultiple: config.tpRMultiple,
          trailingStop: config.useTrailingAtrStop ? 'ATR' : 'SUPERTREND',
          marginMode: config.isolatedMarginCapPct !== null ? 'ISOLATED' : 'CROSS',
          isolatedMarginCapPct: config.isolatedMarginCapPct,
          orderMode: config.orderMode,
        },
      };
    } else if (preset === '4Coin_Keltner') {
      candidate = {
        schemaVersion: STRATEGY_SPEC_SCHEMA_VERSION,
        id: sanitizeSpecId(`lab-${preset}-${runId.slice(0, 8)}`),
        name: config.name || '4-Coin Keltner Breakout (Lab)',
        description:
          'Keltner Channel(20, 14, 2.0) breakout with EMA(20) mean-reversion signal exit exported from Strategy Lab.',
        author: 'ApexSleeve Strategy Lab',
        createdAt: nowIso,
        tags: ['keltner', 'breakout', 'strategy-lab'],
        backtestRef,
        universe: {
          timeframe: config.timeframe,
          symbolMode: 'FIXED',
          symbols: config.symbols,
          benchmarkSymbol: config.benchmarkSymbol,
          topN: config.symbols.length,
          minDailyQuoteVolumeUsdt: 0,
          minHistoryBars: 40,
          maxConcurrentPositions: config.maxConcurrentPositions,
          rankBy: 'QUOTE_VOL',
        },
        indicators: {
          ema20: { type: 'EMA', source: 'self', period: 20, field: 'close' },
          keltUpper: { type: 'KELTNER_UPPER', source: 'self', period: 20, atrPeriod: 14, multiplier: 2.0 },
          keltLower: { type: 'KELTNER_LOWER', source: 'self', period: 20, atrPeriod: 14, multiplier: 2.0 },
          atr14: { type: 'ATR', source: 'self', period: 14 },
        },
        rules: {
          regimeGate: { long: null, short: null },
          entry: {
            long: {
              op: 'gt',
              left: { kind: 'price', source: 'self', field: 'close', offset: 0 },
              right: { kind: 'indicator', name: 'keltUpper', offset: 0 },
            },
            short: {
              op: 'lt',
              left: { kind: 'price', source: 'self', field: 'close', offset: 0 },
              right: { kind: 'indicator', name: 'keltLower', offset: 0 },
            },
          },
          exit: {
            long: {
              op: 'lt',
              left: { kind: 'price', source: 'self', field: 'close', offset: 0 },
              right: { kind: 'indicator', name: 'ema20', offset: 0 },
            },
            short: {
              op: 'gt',
              left: { kind: 'price', source: 'self', field: 'close', offset: 0 },
              right: { kind: 'indicator', name: 'ema20', offset: 0 },
            },
          },
          filters: {
            maxAtrPct: null,
            fundingCap8h: null,
            cooldownBarsAfterStop: config.cooldownBars,
          },
        },
        risk: {
          riskPerTradePct: config.riskPerTradePct,
          maxLeverage: config.maxLeverage,
          maxGrossLeverageCap: config.maxGrossLeverageCap,
          slMode: 'ATR_PCT',
          slFixedPct: null,
          slAtrMultiplier: config.slAtrMultiplier,
          slMinPct: config.slMinDistancePct,
          slMaxPct: config.slMaxDistancePct,
          tpRMultiple: config.tpRMultiple,
          trailingStop: config.useTrailingAtrStop ? 'ATR' : 'NONE',
          pyramiding: {
            enabled: false,
            maxUnits: 1,
            stepR: 1.0,
            unitRiskSchedulePct: [config.riskPerTradePct],
            ratchetToPrevUnitEntry: false,
            combinedPlannedSlCapPct: null,
          },
          marginMode: config.isolatedMarginCapPct !== null ? 'ISOLATED' : 'CROSS',
          isolatedMarginCapPct: config.isolatedMarginCapPct,
          orderMode: config.orderMode,
        },
      };
    } else {
      // 8Sleeve_Dual materialized as declarative Dual Breakout + Supertrend/EMA200 spec
      candidate = {
        schemaVersion: STRATEGY_SPEC_SCHEMA_VERSION,
        id: sanitizeSpecId(`lab-${preset}-${runId.slice(0, 8)}`),
        name: config.name || '8-Sleeve Dual Trend/Breakout (Lab)',
        description:
          'Dual-engine Keltner(20,14,2.0) breakout and Supertrend(14,4.0)+EMA(200) trend strategy exported from Strategy Lab.',
        author: 'ApexSleeve Strategy Lab',
        createdAt: nowIso,
        tags: ['dual-engine', 'keltner', 'supertrend', 'strategy-lab'],
        backtestRef,
        universe: {
          timeframe: config.timeframe,
          symbolMode: 'FIXED',
          symbols: config.symbols,
          benchmarkSymbol: config.benchmarkSymbol,
          topN: config.symbols.length,
          minDailyQuoteVolumeUsdt: 0,
          minHistoryBars: 210,
          maxConcurrentPositions: config.maxConcurrentPositions,
          rankBy: 'QUOTE_VOL',
        },
        indicators: {
          ema20: { type: 'EMA', source: 'self', period: 20, field: 'close' },
          ema200: { type: 'EMA', source: 'self', period: 200, field: 'close' },
          keltUpper: { type: 'KELTNER_UPPER', source: 'self', period: 20, atrPeriod: 14, multiplier: 2.0 },
          keltLower: { type: 'KELTNER_LOWER', source: 'self', period: 20, atrPeriod: 14, multiplier: 2.0 },
          stDir: { type: 'SUPERTREND_DIR', source: 'self', period: 14, multiplier: 4.0 },
          atr14: { type: 'ATR', source: 'self', period: 14 },
        },
        rules: {
          regimeGate: { long: null, short: null },
          entry: {
            long: {
              op: 'any',
              conditions: [
                {
                  op: 'gt',
                  left: { kind: 'price', source: 'self', field: 'close', offset: 0 },
                  right: { kind: 'indicator', name: 'keltUpper', offset: 0 },
                },
                {
                  op: 'all',
                  conditions: [
                    {
                      op: 'eq',
                      left: { kind: 'indicator', name: 'stDir', offset: 0 },
                      right: { kind: 'const', value: 1 },
                    },
                    {
                      op: 'gt',
                      left: { kind: 'price', source: 'self', field: 'close', offset: 0 },
                      right: { kind: 'indicator', name: 'ema200', offset: 0 },
                    },
                  ],
                },
              ],
            },
            short: {
              op: 'any',
              conditions: [
                {
                  op: 'lt',
                  left: { kind: 'price', source: 'self', field: 'close', offset: 0 },
                  right: { kind: 'indicator', name: 'keltLower', offset: 0 },
                },
                {
                  op: 'all',
                  conditions: [
                    {
                      op: 'eq',
                      left: { kind: 'indicator', name: 'stDir', offset: 0 },
                      right: { kind: 'const', value: -1 },
                    },
                    {
                      op: 'lt',
                      left: { kind: 'price', source: 'self', field: 'close', offset: 0 },
                      right: { kind: 'indicator', name: 'ema200', offset: 0 },
                    },
                  ],
                },
              ],
            },
          },
          exit: {
            long: {
              op: 'all',
              conditions: [
                {
                  op: 'lt',
                  left: { kind: 'price', source: 'self', field: 'close', offset: 0 },
                  right: { kind: 'indicator', name: 'ema20', offset: 0 },
                },
                {
                  op: 'lt',
                  left: { kind: 'indicator', name: 'stDir', offset: 0 },
                  right: { kind: 'const', value: 1 },
                },
              ],
            },
            short: {
              op: 'all',
              conditions: [
                {
                  op: 'gt',
                  left: { kind: 'price', source: 'self', field: 'close', offset: 0 },
                  right: { kind: 'indicator', name: 'ema20', offset: 0 },
                },
                {
                  op: 'gt',
                  left: { kind: 'indicator', name: 'stDir', offset: 0 },
                  right: { kind: 'const', value: -1 },
                },
              ],
            },
          },
          filters: {
            maxAtrPct: null,
            fundingCap8h: null,
            cooldownBarsAfterStop: config.cooldownBars,
          },
        },
        risk: {
          riskPerTradePct: config.riskPerTradePct,
          maxLeverage: config.maxLeverage,
          maxGrossLeverageCap: config.maxGrossLeverageCap,
          slMode: 'ATR_PCT',
          slFixedPct: null,
          slAtrMultiplier: config.slAtrMultiplier,
          slMinPct: config.slMinDistancePct,
          slMaxPct: config.slMaxDistancePct,
          tpRMultiple: config.tpRMultiple,
          trailingStop: config.useTrailingAtrStop ? 'ATR' : 'NONE',
          pyramiding: {
            enabled: false,
            maxUnits: 1,
            stepR: 1.0,
            unitRiskSchedulePct: [config.riskPerTradePct],
            ratchetToPrevUnitEntry: false,
            combinedPlannedSlCapPct: null,
          },
          marginMode: config.isolatedMarginCapPct !== null ? 'ISOLATED' : 'CROSS',
          isolatedMarginCapPct: config.isolatedMarginCapPct,
          orderMode: config.orderMode,
        },
      };
    }
  }

  const validated = parseAndValidateStrategySpec(candidate);
  if (!validated.valid || !validated.spec) {
    throw new Error(
      `Failed to synthesize valid strategy spec: ${validated.errors
        .map((e) => `${e.path}: ${e.message}`)
        .join('; ')}`
    );
  }
  return validated.spec;
}

function buildEmptyMetrics(initialEquity: number): LabRunMetrics {
  return {
    finalEquity: Number(initialEquity.toFixed(2)),
    retPct: 0,
    cagrPct: 0,
    sharpe: 0,
    sortino: 0,
    maxDdPct: 0,
    calmar: 0,
    profitFactor: 0,
    trades: 0,
    winRate: 0,
    avgWinPct: 0,
    avgLossPct: 0,
    worstTradePct: 0,
    tradesOver1PctLoss: 0,
    isoLiqCount: 0,
    feesPaidPct: 0,
    fundingPaidPct: 0,
    yearlyRetPct: {},
  };
}

/**
 * Pure, deterministic, strictly causal isolated backtest simulator.
 * Reuses ApexSleeve's exact indicator, spec evaluator, and risk sizing functions.
 * Yields cooperatively every 250 timestamps and respects AbortSignal.
 */
export async function runIsolatedLabBacktest(input: LabRunnerInput): Promise<LabRunnerOutput> {
  const { runId, config, abortSignal, onProgress } = input;
  const tfMs = timeframeToMs(config.timeframe);

  let compiledCustom: CompiledStrategySpec | null = null;
  if (config.sourceType === 'CUSTOM_SPEC') {
    if (!input.customSpec) {
      throw new Error('customSpec is required when sourceType is CUSTOM_SPEC');
    }
    compiledCustom = compileStrategySpec(input.customSpec);
  }

  // Resolve effective risk/filter parameters (honoring spec when CUSTOM_SPEC, config overrides when provided)
  const effectiveRiskPct =
    compiledCustom ? compiledCustom.spec.risk.riskPerTradePct : config.riskPerTradePct;
  const effectiveMaxLeverage =
    compiledCustom ? compiledCustom.spec.risk.maxLeverage : config.maxLeverage;
  const effectiveMaxGrossLev =
    compiledCustom ? compiledCustom.spec.risk.maxGrossLeverageCap : config.maxGrossLeverageCap;
  const effectiveSlAtrMult =
    compiledCustom ? compiledCustom.spec.risk.slAtrMultiplier : config.slAtrMultiplier;
  const effectiveSlMinPct =
    compiledCustom ? compiledCustom.spec.risk.slMinPct : config.slMinDistancePct;
  const effectiveSlMaxPct =
    compiledCustom ? compiledCustom.spec.risk.slMaxPct : config.slMaxDistancePct;
  const effectiveTpRMultiple =
    compiledCustom ? compiledCustom.spec.risk.tpRMultiple : config.tpRMultiple;
  const effectiveUseTrailingAtr = compiledCustom
    ? compiledCustom.spec.risk.trailingStop === 'ATR'
    : config.useTrailingAtrStop;
  const effectiveTrailingAtrMult = config.trailingAtrMultiplier;
  const effectiveOrderMode =
    compiledCustom ? compiledCustom.spec.risk.orderMode : config.orderMode;
  const effectiveIsolatedCapPct = compiledCustom
    ? compiledCustom.spec.risk.marginMode === 'ISOLATED'
      ? (compiledCustom.spec.risk.isolatedMarginCapPct ?? config.isolatedMarginCapPct)
      : null
    : config.isolatedMarginCapPct;
  const effectiveSizingMode = compiledCustom ? compiledCustom.spec.risk.sizingMode : 'RISK_PCT';
  const effectiveSlotNotionalPct = compiledCustom
    ? (compiledCustom.spec.risk.slotNotionalPct ?? null)
    : null;
  const effectiveCombinedSlCapPct = compiledCustom
    ? compiledCustom.spec.risk.pyramiding.combinedPlannedSlCapPct
    : null;
  const effectiveMaxConcurrent = Math.max(
    1,
    compiledCustom
      ? compiledCustom.spec.universe.maxConcurrentPositions
      : config.maxConcurrentPositions
  );
  const effectiveCooldownBars = compiledCustom
    ? Math.max(config.cooldownBars, compiledCustom.spec.rules.filters.cooldownBarsAfterStop)
    : config.cooldownBars;
  const effectiveReentryLockout =
    config.reentryLockoutAfterStop !== undefined
      ? config.reentryLockoutAfterStop
      : compiledCustom
        ? (compiledCustom.spec.rules.filters.reentryLockoutAfterStop ?? true)
        : true;
  const effectiveStopLossSlippageBps =
    config.stopLossSlippageBps !== undefined
      ? config.stopLossSlippageBps
      : compiledCustom?.spec.backtestDefaults?.stopLossSlippageBps !== undefined
        ? compiledCustom.spec.backtestDefaults.stopLossSlippageBps
        : config.slippageBps;
  const effectiveSlSlipFrac = effectiveStopLossSlippageBps / 10_000;
  const effectiveExitFillTiming =
    config.exitFillTiming ??
    compiledCustom?.spec.backtestDefaults?.exitFillTiming ??
    'NEXT_BAR_OPEN';
  const effectiveShortCompoundingMode = config.shortCompoundingMode ?? 'MTM_EQUITY';
  const spotOverlay =
    compiledCustom?.spec.spotCollateralOverlay?.enabled
      ? compiledCustom.spec.spotCollateralOverlay
      : null;

  const sleeveDefs = buildSleeveDefs(config, compiledCustom);

  // Filter confirmed closed candles chronologically per symbol
  const closedBySymbol = new Map<TradingSymbol, Candle[]>();
  const openTimeToIdxBySymbol = new Map<TradingSymbol, Map<number, number>>();
  const indicatorsBySymbol = new Map<TradingSymbol, IndicatorSnapshot[]>();
  const specEvaluatorBySymbol = new Map<TradingSymbol, CausalSpecSeriesEvaluator>();

  const benchmarkSymbol = config.benchmarkSymbol;
  const benchmarkCandles = filterConfirmedClosedCandles(
    input.candlesBySymbol[benchmarkSymbol] ?? []
  );
  const benchmarkIndicators =
    benchmarkCandles.length > 0 ? computeSeriesIndicators(benchmarkCandles) : [];

  const allSymbols = Array.from(new Set(sleeveDefs.map((s) => s.symbol)));

  for (const symbol of allSymbols) {
    const closed = filterConfirmedClosedCandles(input.candlesBySymbol[symbol] ?? []);
    closedBySymbol.set(symbol, closed);

    const idxMap = new Map<number, number>();
    for (let i = 0; i < closed.length; i += 1) {
      idxMap.set(closed[i].openTime, i);
    }
    openTimeToIdxBySymbol.set(symbol, idxMap);

    indicatorsBySymbol.set(symbol, computeSeriesIndicators(closed));

    if (compiledCustom) {
      const fundingList = input.fundingBySymbol?.[symbol];
      const fundingSeries8h =
        fundingList && fundingList.length > 0
          ? buildCausalFundingPerBar(closed, fundingList)
          : undefined;

      specEvaluatorBySymbol.set(
        symbol,
        createCausalSpecEvaluator({
          spec: compiledCustom,
          candles: closed,
          benchmarkCandles: benchmarkCandles.length > 0 ? benchmarkCandles : undefined,
          fundingSeries8h,
        })
      );
    }
  }

  // Build sorted union of timestamps strictly within [startTs, endTs]
  const timestampSet = new Set<number>();
  for (const symbol of allSymbols) {
    const series = closedBySymbol.get(symbol) ?? [];
    for (const c of series) {
      if (config.startTs !== null && c.openTime < config.startTs) continue;
      if (config.endTs !== null && c.openTime > config.endTs) continue;
      timestampSet.add(c.openTime);
    }
  }

  const timeline = Array.from(timestampSet).sort((a, b) => a - b);
  if (timeline.length === 0) {
    const emptyMetrics = buildEmptyMetrics(config.initialEquity);
    const frozenSpec = buildFrozenRunStrategySpec({
      runId,
      config,
      customSpec: input.customSpec,
      metrics: emptyMetrics,
    });
    return {
      status: 'COMPLETED',
      metrics: emptyMetrics,
      equityCurve: [],
      trades: [],
      strategySpecJson: JSON.stringify(frozenSpec, null, 2),
      barsSimulated: 0,
      startTime: config.startTs ?? Date.now(),
      endTime: config.endTs ?? Date.now(),
    };
  }

  // Funding lookup cursors per symbol (sorted ascending)
  const fundingSortedBySymbol = new Map<TradingSymbol, LabFundingRate[]>();
  const fundingCursorBySymbol = new Map<TradingSymbol, number>();
  const latestFundingRateBySymbol = new Map<TradingSymbol, number | null>();

  for (const symbol of allSymbols) {
    const list = (input.fundingBySymbol?.[symbol] ?? [])
      .slice()
      .sort((a, b) => a.fundingTime - b.fundingTime);
    fundingSortedBySymbol.set(symbol, list);
    // Advance cursor past any funding events strictly <= first bar openTime
    let cursor = 0;
    let lastRate: number | null = null;
    while (cursor < list.length && list[cursor].fundingTime <= timeline[0]) {
      lastRate = list[cursor].fundingRate;
      cursor += 1;
    }
    fundingCursorBySymbol.set(symbol, cursor);
    latestFundingRateBySymbol.set(symbol, lastRate);
  }

  // Benchmark cursor for causal lookup (latest benchmark bar with closeTime <= barCloseTime)
  let benchmarkCursor = -1;

  // Portfolio state (with optional 1xL Spot BTC Collateral Overlay)
  const spotOverlaySymbol: TradingSymbol = (spotOverlay?.symbol ?? 'BTCUSDT') as TradingSymbol;
  const spotOverlayCandles = spotOverlay
    ? filterConfirmedClosedCandles(input.candlesBySymbol[spotOverlaySymbol] ?? benchmarkCandles)
    : [];
  const spotOverlayOpenMap = new Map<number, Candle>();
  for (const c of spotOverlayCandles) {
    spotOverlayOpenMap.set(c.openTime, c);
  }
  const getSpotOverlayPrice = (ts: number, field: 'open' | 'close'): number => {
    const direct = spotOverlayOpenMap.get(ts);
    if (direct) return direct[field];
    const cached = lastKnownPrice.get(spotOverlaySymbol);
    if (cached && cached > 0) return cached;
    if (spotOverlayCandles.length > 0) {
      let latest = spotOverlayCandles[0];
      for (const c of spotOverlayCandles) {
        if (c.openTime <= ts) latest = c;
        else break;
      }
      return latest[field];
    }
    return 0;
  };

  let realizedEquity = config.initialEquity;
  let spotBtcQty = 0;
  let usdtCashBalance = config.initialEquity;
  let spotCollateralRebalances = 0;
  let usdtBorrowInterestUsdt = 0;
  let lastSpotRebalanceTs: number | null = timeline[0];
  let rebalanceFrozenBaseEquity = config.initialEquity;
  let perpPnlSinceRebalance = 0;
  let minEffectiveCollateralRatio = Infinity;
  let collateralBlockedEntries = 0;
  const SPOT_BORROW_APR =
    spotOverlay?.usdtBorrowAprPct !== undefined
      ? spotOverlay.usdtBorrowAprPct / 100
      : 0.08; // Conservative 8% APR default on negative USDT borrow balance
  const effectiveBtcHaircutPct = spotOverlay ? (spotOverlay.btcHaircutPct ?? 5) : 0;
  const effectiveBtcHaircutFrac = Math.max(0, Math.min(0.95, effectiveBtcHaircutPct / 100));
  const effectiveSpotFeeBps = spotOverlay?.spotFeeBps ?? config.feeBpsTaker;

  if (spotOverlay) {
    const initBtcPrice = getSpotOverlayPrice(timeline[0], 'open');
    if (initBtcPrice > 0) {
      const targetUsd = config.initialEquity * spotOverlay.targetWeight;
      spotBtcQty = Number((targetUsd / initBtcPrice).toFixed(8));
      usdtCashBalance = config.initialEquity - spotBtcQty * initBtcPrice;
    }
  }

  let peakEquity = config.initialEquity;
  let maxDdPct = 0;
  let totalFeesUsdt = 0;
  let totalFundingCashflowUsdt = 0;

  const openPositions = new Map<string, SimPosition>();
  const lockoutBySleeve = new Map<string, PositionSide | null>();
  const lastStopBarIdxBySleeve = new Map<string, number>();
  const pendingActions = new Map<string, PendingAction>();
  const lastKnownPrice = new Map<TradingSymbol, number>();

  const trades: LabTradeRecord[] = [];
  const rawEquityCurve: BacktestEquityPoint[] = [];
  const barReturns: number[] = [];
  let prevMtmEquity = config.initialEquity;

  // Track yearly start/end equity by UTC year
  const yearlyBounds = new Map<string, { startEq: number; endEq: number }>();

  const slipFrac = config.slippageBps / 10_000;
  const entryFeeRate = getExecutionFeeRate(
    effectiveOrderMode,
    config.feeBpsMaker,
    config.feeBpsTaker
  );
  const makerFeeRate = config.feeBpsMaker / 10_000;
  const takerFeeRate = config.feeBpsTaker / 10_000;

  const getInstrument = (symbol: TradingSymbol): InstrumentInfo =>
    input.instruments?.[symbol] ??
    DEFAULT_BYBIT_INSTRUMENTS[symbol] ?? {
      symbol,
      qtyStep: 0.1,
      minOrderQty: 0.1,
      tickSize: 0.0001,
      maxLeverage: 20,
    };

  const applyRealizedDelta = (delta: number): void => {
    perpPnlSinceRebalance += delta;
    if (spotOverlay) {
      usdtCashBalance += delta;
    } else {
      realizedEquity += delta;
    }
  };

  const getCurrentMtmEquity = (
    barTs: number,
    priceField: 'open' | 'close',
    overridePrice?: (symbol: TradingSymbol) => number | null
  ): number => {
    const baseEq = spotOverlay
      ? spotBtcQty * getSpotOverlayPrice(barTs, priceField) + usdtCashBalance
      : realizedEquity;
    return computeMarkToMarketEquity(baseEq, openPositions, lastKnownPrice, overridePrice);
  };

  const getEffectiveCollateralEquity = (
    barTs: number,
    priceField: 'open' | 'close',
    overridePrice?: (symbol: TradingSymbol) => number | null
  ): number => {
    if (!spotOverlay) {
      return getCurrentMtmEquity(barTs, priceField, overridePrice);
    }
    const btcValHaircut =
      spotBtcQty * getSpotOverlayPrice(barTs, priceField) * (1 - effectiveBtcHaircutFrac);
    return computeMarkToMarketEquity(
      btcValHaircut + usdtCashBalance,
      openPositions,
      lastKnownPrice,
      overridePrice
    );
  };

  const closePosition = (
    pos: SimPosition,
    rawExitPrice: number,
    exitTime: number,
    exitReason: LabExitReason,
    useTakerFee: boolean,
    barIndexForSymbol: number | null
  ) => {
    const feeRate =
      exitReason === 'TAKE_PROFIT'
        ? makerFeeRate
        : useTakerFee
          ? takerFeeRate
          : entryFeeRate;
    const exitNotional = pos.qty * rawExitPrice;
    const exitFeeUsdt = exitNotional * feeRate;
    const totalTradeFees = pos.entryFeeUsdt + exitFeeUsdt;

    const grossPnl =
      pos.side === 'LONG'
        ? (rawExitPrice - pos.entryPrice) * pos.qty
        : (pos.entryPrice - rawExitPrice) * pos.qty;

    // Net trade PnL including funding already settled during hold
    let netPnl = grossPnl - totalTradeFees + pos.fundingUsdt;
    let finalReason = exitReason;
    let capAdjustment = 0;

    // Strict isolated margin hard-cap enforcement:
    // If isolatedMarginCapPct is active, realized loss cannot exceed -isolatedMarginCapPct% of entryEquity
    if (
      effectiveIsolatedCapPct !== null &&
      effectiveIsolatedCapPct > 0 &&
      pos.entryEquity > 0
    ) {
      const maxLossUsdt = -(pos.entryEquity * (effectiveIsolatedCapPct / 100));
      if (netPnl < maxLossUsdt - 1e-6) {
        capAdjustment = maxLossUsdt - netPnl;
        netPnl = maxLossUsdt;
        if (finalReason === 'STOP_LOSS' || finalReason === 'TRAILING_STOP') {
          finalReason = 'ISO_LIQ';
        }
      }
    }

    // Update realized equity / USDT cash ledger (entryFeeUsdt and pos.fundingUsdt were already applied)
    applyRealizedDelta(grossPnl - exitFeeUsdt + capAdjustment);
    totalFeesUsdt += exitFeeUsdt;

    const riskDollars = Math.max(1e-6, pos.entryPrice * pos.slDistance * pos.qty);
    const rMultiple = netPnl / riskDollars;
    const pnlPctEquity = pos.entryEquity > 0 ? (netPnl / pos.entryEquity) * 100 : 0;

    trades.push({
      id: crypto.randomUUID(),
      runId,
      symbol: pos.symbol,
      engine: pos.engine,
      side: pos.side,
      qty: pos.qty,
      entryPrice: Number(pos.entryPrice.toFixed(6)),
      exitPrice: Number(rawExitPrice.toFixed(6)),
      entryTime: pos.entryTime,
      exitTime,
      stopLoss: pos.stopLoss,
      exitReason: finalReason,
      unitIndex: pos.unitIndex,
      grossPnl: Number(grossPnl.toFixed(4)),
      feesUsdt: Number(totalTradeFees.toFixed(4)),
      fundingUsdt: Number(pos.fundingUsdt.toFixed(4)),
      netPnl: Number(netPnl.toFixed(4)),
      pnlPctEquity: Number(pnlPctEquity.toFixed(4)),
      rMultiple: Number(rMultiple.toFixed(4)),
    });

    openPositions.delete(pos.sleeveId);

    if (
      finalReason === 'STOP_LOSS' ||
      finalReason === 'ISO_LIQ' ||
      finalReason === 'TRAILING_STOP'
    ) {
      if (barIndexForSymbol !== null) {
        lastStopBarIdxBySleeve.set(pos.sleeveId, barIndexForSymbol);
      }
    }

    const mappedLockoutReason = finalReason === 'ISO_LIQ' ? 'STOP_LOSS' : finalReason;
    if (
      effectiveReentryLockout &&
      (mappedLockoutReason === 'STOP_LOSS' ||
        mappedLockoutReason === 'TAKE_PROFIT' ||
        mappedLockoutReason === 'TRAILING_STOP')
    ) {
      if (shouldTriggerLockout(mappedLockoutReason)) {
        lockoutBySleeve.set(pos.sleeveId, pos.side);
      }
    }
  };

  let prevTimestamp: number | null = null;
  let lastTimestamp = timeline[0];

  for (let step = 0; step < timeline.length; step += 1) {
    if (step > 0 && step % YIELD_EVERY_TIMESTAMPS === 0) {
      if (abortSignal?.aborted) {
        const cancelledMetrics = buildEmptyMetrics(config.initialEquity);
        const frozenSpec = buildFrozenRunStrategySpec({
          runId,
          config,
          customSpec: input.customSpec,
          metrics: cancelledMetrics,
        });
        return {
          status: 'CANCELLED',
          metrics: cancelledMetrics,
          equityCurve: downsampleEquityCurve(rawEquityCurve),
          trades,
          strategySpecJson: JSON.stringify(frozenSpec, null, 2),
          barsSimulated: step,
          startTime: timeline[0],
          endTime: lastTimestamp,
        };
      }
      onProgress?.({
        processedSteps: step,
        totalSteps: timeline.length,
        progressPct: Math.min(99, Math.round((step / timeline.length) * 100)),
        stage: `Simulating bar ${step} / ${timeline.length}`,
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    const barOpenTime = timeline[step];
    const barCloseTime = barOpenTime + tfMs - 1;
    lastTimestamp = barOpenTime;

    // Advance causal benchmark pointer
    while (
      benchmarkCursor + 1 < benchmarkCandles.length &&
      benchmarkCandles[benchmarkCursor + 1].closeTime <= barCloseTime
    ) {
      benchmarkCursor += 1;
    }
    const btcSnap = benchmarkCursor >= 0 ? benchmarkIndicators[benchmarkCursor] : null;

    // ------------------------------------------------------------------
    // Step A: Execute pending actions queued on previous bar's close at bar[t].open
    // ------------------------------------------------------------------
    const pendingExits: PendingAction[] = [];
    const pendingEntries: PendingAction[] = [];

    for (const sleeve of sleeveDefs) {
      const pending = pendingActions.get(sleeve.sleeveId);
      if (!pending) continue;
      const idx = openTimeToIdxBySymbol.get(sleeve.symbol)?.get(barOpenTime);
      if (idx === undefined) continue;
      pendingActions.delete(sleeve.sleeveId);

      if (pending.action === 'EXIT_TO_FLAT') {
        pendingExits.push(pending);
      } else {
        pendingEntries.push(pending);
      }
    }

    // 0) Spot BTC Collateral Overlay monthly/quarterly rebalance at bar[t].open before sizing new slots
    if (
      spotOverlay &&
      isSpotRebalanceDue(lastSpotRebalanceTs, barOpenTime, spotOverlay.rebalanceFreq)
    ) {
      const btcOpen = getSpotOverlayPrice(barOpenTime, 'open');
      if (btcOpen > 0) {
        const plan = computeSpotCollateralRebalance({
          spotBtcQty,
          btcPrice: btcOpen,
          usdtCashBalance,
          targetWeight: spotOverlay.targetWeight,
          spotFeeBps: effectiveSpotFeeBps,
        });
        if (plan.action !== 'HOLD') {
          spotBtcQty = plan.newSpotBtcQty;
          usdtCashBalance = plan.newUsdtCashBalance;
          totalFeesUsdt += plan.feeUsdt;
          spotCollateralRebalances += 1;
        }
        rebalanceFrozenBaseEquity = getCurrentMtmEquity(barOpenTime, 'open');
        perpPnlSinceRebalance = 0;
        lastSpotRebalanceTs = barOpenTime;
      }
    }

    // 1) Process exits first to free slots & leverage
    for (const exitAct of pendingExits) {
      const pos = openPositions.get(exitAct.sleeveId);
      if (!pos) continue;
      const idx = openTimeToIdxBySymbol.get(pos.symbol)?.get(barOpenTime);
      if (idx === undefined) continue;
      const candle = closedBySymbol.get(pos.symbol)![idx];
      const exitPrice =
        pos.side === 'LONG' ? candle.open * (1 - slipFrac) : candle.open * (1 + slipFrac);
      closePosition(
        pos,
        exitPrice,
        candle.openTime,
        exitAct.exitReason ?? 'SIGNAL_EXIT',
        false,
        idx
      );
    }

    // 2) Sort entries by ranking score descending (honors rankBy)
    pendingEntries.sort((a, b) => b.score - a.score);

    for (const entryAct of pendingEntries) {
      if (openPositions.size >= effectiveMaxConcurrent) break;
      if (openPositions.has(entryAct.sleeveId)) continue;

      const sleeve = sleeveDefs.find((s) => s.sleeveId === entryAct.sleeveId);
      if (!sleeve) continue;
      const idx = openTimeToIdxBySymbol.get(sleeve.symbol)?.get(barOpenTime);
      if (idx === undefined) continue;
      const candle = closedBySymbol.get(sleeve.symbol)![idx];
      const instrument = getInstrument(sleeve.symbol);

      const side: PositionSide = entryAct.action === 'OPEN_LONG' ? 'LONG' : 'SHORT';
      const fillPrice =
        side === 'LONG' ? candle.open * (1 + slipFrac) : candle.open * (1 - slipFrac);
      if (!Number.isFinite(fillPrice) || fillPrice <= 0) continue;

      const stops = calculateStopsAndTargets({
        side,
        entryPrice: fillPrice,
        atr14: entryAct.signalAtr14,
        slAtrMultiplier: effectiveSlAtrMult,
        slMinDistancePct: effectiveSlMinPct,
        slMaxDistancePct: effectiveSlMaxPct,
        slDistanceOverride:
          entryAct.signalSlPct !== null ? entryAct.signalSlPct / 100 : null,
        tpRMultiple: effectiveTpRMultiple,
        useTrailingAtrStop: effectiveUseTrailingAtr,
        trailingAtrMultiplier: effectiveTrailingAtrMult,
        tickSize: instrument.tickSize,
      });

      const openOverride = (sym: TradingSymbol) => {
        const sIdx = openTimeToIdxBySymbol.get(sym)?.get(barOpenTime);
        return sIdx !== undefined ? closedBySymbol.get(sym)![sIdx].open : null;
      };
      const currentMtmEq = getCurrentMtmEquity(barOpenTime, 'open', openOverride);
      if (currentMtmEq <= 0) continue;

      const effectiveCollateralEq = getEffectiveCollateralEquity(barOpenTime, 'open', openOverride);
      if (spotOverlay && effectiveCollateralEq <= 0) {
        collateralBlockedEntries += 1;
        continue;
      }

      const sizingEquityBasis =
        effectiveShortCompoundingMode === 'SLEEVE_REBALANCE_FROZEN' && spotOverlay
          ? Math.max(1, rebalanceFrozenBaseEquity + perpPnlSinceRebalance)
          : currentMtmEq;

      const sleeveEquity = sleeve.isPortfolioSized
        ? sizingEquityBasis
        : sizingEquityBasis * sleeve.allocationWeight;

      const sizing = calculatePositionSize({
        sleeveEquity,
        entryPrice: fillPrice,
        slDistance: stops.slDistance,
        riskPerTradePct: effectiveRiskPct,
        maxLeverage: effectiveMaxLeverage,
        instrument,
        isolatedMarginCapPct: effectiveIsolatedCapPct,
        combinedPlannedSlCapPct: effectiveCombinedSlCapPct,
        totalAccountEquity: sizingEquityBasis,
        sizingMode: effectiveSizingMode,
        slotNotionalPct: effectiveSlotNotionalPct,
      });

      if (sizing.rejectedReason || sizing.qty <= 0) continue;

      let currentGrossNotional = 0;
      for (const p of openPositions.values()) {
        const refPrice = lastKnownPrice.get(p.symbol) ?? p.entryPrice;
        currentGrossNotional += p.qty * refPrice;
      }

      // When Spot BTC collateral overlay is active, enforce UTA gross leverage against haircut-adjusted collateral
      const grossCapEquityBasis = spotOverlay ? effectiveCollateralEq : currentMtmEq;
      const grossCheck = checkGrossLeverageCap(
        grossCapEquityBasis,
        currentGrossNotional,
        sizing.notionalUsdt,
        effectiveMaxGrossLev
      );
      if (!grossCheck.allowed) {
        if (spotOverlay) collateralBlockedEntries += 1;
        continue;
      }

      const entryFeeUsdt = sizing.notionalUsdt * entryFeeRate;
      applyRealizedDelta(-entryFeeUsdt);
      totalFeesUsdt += entryFeeUsdt;

      let isolatedMarginUsdt: number | null = null;
      let isolatedLiqPrice: number | null = null;
      if (effectiveIsolatedCapPct !== null && effectiveIsolatedCapPct > 0) {
        const capMarginUsdt = currentMtmEq * (effectiveIsolatedCapPct / 100);
        isolatedMarginUsdt = Math.min(sizing.marginUsdt, capMarginUsdt);
        const marginFraction = Math.min(0.95, isolatedMarginUsdt / Math.max(1e-6, sizing.notionalUsdt));
        const liqDist = Math.max(0.001, marginFraction - ISOLATED_MMR);
        isolatedLiqPrice =
          side === 'LONG'
            ? roundToTickSize(fillPrice * (1 - liqDist), instrument.tickSize)
            : roundToTickSize(fillPrice * (1 + liqDist), instrument.tickSize);
      }

      openPositions.set(sleeve.sleeveId, {
        sleeveId: sleeve.sleeveId,
        symbol: sleeve.symbol,
        engine: sleeve.engine,
        side,
        qty: sizing.qty,
        entryPrice: fillPrice,
        entryTime: candle.openTime,
        entryBarIndex: idx,
        entryEquity: currentMtmEq,
        stopLoss: stops.stopLoss,
        takeProfit: stops.takeProfit,
        trailingStopPrice: stops.trailingStopPrice,
        slDistance: stops.slDistance,
        isolatedMarginUsdt,
        isolatedLiqPrice,
        entryFeeUsdt,
        fundingUsdt: 0,
        unitIndex: 1,
      });
    }

    // ------------------------------------------------------------------
    // Step B: Intrabar stop-first checks on bar[t].open / high / low
    // ------------------------------------------------------------------
    for (const sleeve of sleeveDefs) {
      const pos = openPositions.get(sleeve.sleeveId);
      if (!pos) continue;
      const idx = openTimeToIdxBySymbol.get(sleeve.symbol)?.get(barOpenTime);
      if (idx === undefined) continue;
      const candle = closedBySymbol.get(sleeve.symbol)![idx];
      const instrument = getInstrument(sleeve.symbol);

      // Determine active stop (trailing stop if tighter than static stopLoss)
      let effectiveStop = pos.stopLoss;
      let isTrailing = false;
      if (pos.trailingStopPrice !== null) {
        if (pos.side === 'LONG' && pos.trailingStopPrice > effectiveStop) {
          effectiveStop = pos.trailingStopPrice;
          isTrailing = true;
        } else if (pos.side === 'SHORT' && pos.trailingStopPrice < effectiveStop) {
          effectiveStop = pos.trailingStopPrice;
          isTrailing = true;
        }
      }

      // 1) Check isolated liquidation first if flash-crash wick / gap blows past isolated liq price
      if (pos.isolatedLiqPrice !== null) {
        const hitIsoLiq =
          pos.side === 'LONG'
            ? candle.open <= pos.isolatedLiqPrice || candle.low <= pos.isolatedLiqPrice
            : candle.open >= pos.isolatedLiqPrice || candle.high >= pos.isolatedLiqPrice;

        // Also check whether gap-through open blew past SL and into liquidation zone
        const gappedPastSl =
          pos.side === 'LONG' ? candle.open < effectiveStop : candle.open > effectiveStop;

        if (hitIsoLiq && (gappedPastSl || (pos.side === 'LONG' ? pos.isolatedLiqPrice >= effectiveStop : pos.isolatedLiqPrice <= effectiveStop) || (pos.side === 'LONG' ? candle.low <= pos.isolatedLiqPrice : candle.high >= pos.isolatedLiqPrice))) {
          // Determine whether SL would have triggered cleanly BEFORE liquidation (normal wick without gap-through)
          const slBeforeLiq =
            !gappedPastSl &&
            (pos.side === 'LONG'
              ? effectiveStop > pos.isolatedLiqPrice
              : effectiveStop < pos.isolatedLiqPrice);

          // Simulate realistic extreme wick / flash-crash liquidation when wick blows > 15% past SL
          const extremeFlashWick =
            pos.side === 'LONG'
              ? candle.low <= pos.entryPrice * 0.75
              : candle.high >= pos.entryPrice * 1.25;

          if (!slBeforeLiq || extremeFlashWick) {
            const liqFill =
              pos.side === 'LONG'
                ? Math.min(candle.open, pos.isolatedLiqPrice)
                : Math.max(candle.open, pos.isolatedLiqPrice);
            closePosition(pos, liqFill, candle.closeTime, 'ISO_LIQ', true, idx);
            continue;
          }
        }
      }

      // 2) Stop-loss / Trailing Stop check (strictly stop-first before TP!)
      const hitStop =
        pos.side === 'LONG' ? candle.low <= effectiveStop : candle.high >= effectiveStop;

      if (hitStop) {
        const baseFill =
          pos.side === 'LONG'
            ? candle.open < effectiveStop
              ? candle.open
              : effectiveStop
            : candle.open > effectiveStop
              ? candle.open
              : effectiveStop;
        const slippedFill =
          pos.side === 'LONG'
            ? baseFill * (1 - effectiveSlSlipFrac)
            : baseFill * (1 + effectiveSlSlipFrac);
        closePosition(
          pos,
          slippedFill,
          candle.closeTime,
          isTrailing ? 'TRAILING_STOP' : 'STOP_LOSS',
          true,
          idx
        );
        continue;
      }

      // 3) Take-profit check (only if not stopped out on this bar)
      if (pos.takeProfit !== null) {
        const hitTp =
          pos.side === 'LONG' ? candle.high >= pos.takeProfit : candle.low <= pos.takeProfit;
        if (hitTp) {
          const tpFill =
            pos.side === 'LONG'
              ? candle.open > pos.takeProfit
                ? candle.open
                : pos.takeProfit
              : candle.open < pos.takeProfit
                ? candle.open
                : pos.takeProfit;
          closePosition(pos, tpFill, candle.closeTime, 'TAKE_PROFIT', false, idx);
          continue;
        }
      }

      // 4) Update trailing ATR stop monotonically at bar close if still open
      if (effectiveUseTrailingAtr && pos.trailingStopPrice !== null) {
        const snap = indicatorsBySymbol.get(sleeve.symbol)?.[idx];
        if (snap && snap.atr14 !== null && snap.atr14 > 0) {
          pos.trailingStopPrice = updateTrailingAtrStop(
            pos.side,
            candle.close,
            snap.atr14,
            effectiveTrailingAtrMult,
            pos.trailingStopPrice,
            instrument.tickSize
          );
        }
      }
    }

    // ------------------------------------------------------------------
    // Step C: Settle 8h funding strictly in (prevTimestamp, barCloseTime]
    // ------------------------------------------------------------------
    for (const symbol of allSymbols) {
      const fundingList = fundingSortedBySymbol.get(symbol) ?? [];
      let cursor = fundingCursorBySymbol.get(symbol) ?? 0;
      const idx = openTimeToIdxBySymbol.get(symbol)?.get(barOpenTime);
      const candle = idx !== undefined ? closedBySymbol.get(symbol)![idx] : null;
      if (candle) {
        lastKnownPrice.set(symbol, candle.close);
      }

      while (cursor < fundingList.length && fundingList[cursor].fundingTime <= barCloseTime) {
        const evt = fundingList[cursor];
        latestFundingRateBySymbol.set(symbol, evt.fundingRate);
        if (
          config.includeFunding &&
          (prevTimestamp === null || evt.fundingTime > prevTimestamp)
        ) {
          const refPrice = candle?.close ?? lastKnownPrice.get(symbol) ?? 0;
          if (refPrice > 0) {
            for (const pos of openPositions.values()) {
              if (pos.symbol !== symbol) continue;
              // Only settle funding if position was open at or before funding timestamp
              if (pos.entryTime > evt.fundingTime) continue;
              const notional = pos.qty * refPrice;
              // Positive funding: LONG pays, SHORT receives
              const cashflow =
                pos.side === 'LONG' ? -notional * evt.fundingRate : notional * evt.fundingRate;
              pos.fundingUsdt += cashflow;
              applyRealizedDelta(cashflow);
              totalFundingCashflowUsdt += cashflow;
            }
          }
        }
        cursor += 1;
      }
      fundingCursorBySymbol.set(symbol, cursor);
    }

    // Accrue negative USDT borrow interest when Spot BTC collateral overlay is active
    if (spotOverlay && usdtCashBalance < 0) {
      const barDays = tfMs / (24 * 60 * 60 * 1000);
      const interest = Math.abs(usdtCashBalance) * (SPOT_BORROW_APR / 365) * barDays;
      usdtCashBalance -= interest;
      usdtBorrowInterestUsdt += interest;
    }

    // ------------------------------------------------------------------
    // Step D: Evaluate signals on confirmed closed bar[t] -> queue for bar[t+1].open
    // (For DYNAMIC_TOP_N + LOSER_RET_24H, restrict entries to the topN worst 24h losers
    //  among symbols passing minDailyQuoteVolumeUsdt and minListingAgeDays on bar[t].)
    // ------------------------------------------------------------------
    let allowedTopLoserSymbols: Set<TradingSymbol> | null = null;
    if (
      compiledCustom &&
      compiledCustom.spec.universe.symbolMode === 'DYNAMIC_TOP_N' &&
      compiledCustom.spec.universe.rankBy === 'LOSER_RET_24H' &&
      compiledCustom.spec.universe.topN !== null &&
      compiledCustom.spec.universe.topN !== undefined &&
      compiledCustom.spec.universe.topN > 0
    ) {
      const minQv = compiledCustom.spec.universe.minDailyQuoteVolumeUsdt ?? 0;
      const minAgeMs = (compiledCustom.spec.universe.minListingAgeDays ?? 0) * 24 * 60 * 60 * 1000;
      const minHistoryBars = compiledCustom.spec.universe.minHistoryBars ?? 0;
      const barsPer24h =
        config.timeframe === '1D'
          ? 1
          : config.timeframe === '12H'
            ? 2
            : config.timeframe === '4H'
              ? 6
              : config.timeframe === '2H'
                ? 12
                : 24;
      const ranked: Array<{ symbol: TradingSymbol; ret24h: number }> = [];
      const timelineStartTs = timeline[0];
      for (const sleeve of sleeveDefs) {
        const sIdx = openTimeToIdxBySymbol.get(sleeve.symbol)?.get(barOpenTime);
        if (sIdx === undefined || sIdx < barsPer24h) continue;
        if (minHistoryBars > 0 && sIdx + 1 < minHistoryBars) continue;
        const series = closedBySymbol.get(sleeve.symbol)!;
        const curBar = series[sIdx];
        const prevBar = series[sIdx - barsPer24h];
        if (!prevBar || prevBar.close <= 0 || curBar.close <= 0) continue;
        if (minAgeMs > 0) {
          const explicitListingTime = input.listingTimeBySymbol?.[sleeve.symbol];
          if (explicitListingTime !== undefined && explicitListingTime > 0) {
            if (curBar.openTime - explicitListingTime < minAgeMs) continue;
          } else if (series[0].openTime > timelineStartTs + 2 * tfMs) {
            // Only fall back to first-bar age when the coin appeared mid-window (avoid false skips on sliced windows)
            if (curBar.openTime - series[0].openTime < minAgeMs) continue;
          }
        }
        if (minQv > 0 && curBar.volume * curBar.close < minQv) continue;
        const ret24h = (curBar.close - prevBar.close) / prevBar.close;
        if (Number.isFinite(ret24h)) {
          ranked.push({ symbol: sleeve.symbol, ret24h });
        }
      }
      ranked.sort((a, b) => a.ret24h - b.ret24h);
      allowedTopLoserSymbols = new Set(
        ranked.slice(0, compiledCustom.spec.universe.topN).map((r) => r.symbol)
      );
    }

    for (const sleeve of sleeveDefs) {
      const idx = openTimeToIdxBySymbol.get(sleeve.symbol)?.get(barOpenTime);
      if (idx === undefined) continue;

      const currentPos = openPositions.get(sleeve.sleeveId) ?? null;
      const lockout = lockoutBySleeve.get(sleeve.sleeveId) ?? null;
      const lastStopIdx = lastStopBarIdxBySleeve.get(sleeve.sleeveId);
      const barsSinceStop = lastStopIdx !== undefined ? idx - lastStopIdx : null;
      const latestFundingRate = latestFundingRateBySymbol.get(sleeve.symbol) ?? null;

      if (sleeve.engine === 'CUSTOM_SPEC') {
        const evaluator = specEvaluatorBySymbol.get(sleeve.symbol);
        if (!evaluator) continue;

        // Compute causal trailing-24h funding sum and inferred funding interval hour strictly <= barCloseTime
        const fList = fundingSortedBySymbol.get(sleeve.symbol) ?? [];
        const fCursor = fundingCursorBySymbol.get(sleeve.symbol) ?? 0;
        let sumFunding24h: number | null = null;
        let fundingIntervalHour = 8;
        if (fCursor > 0) {
          const cutoff24h = barCloseTime - 24 * 60 * 60 * 1000;
          let sum = 0;
          let count24h = 0;
          for (let fi = fCursor - 1; fi >= 0; fi -= 1) {
            if (fList[fi].fundingTime > cutoff24h) {
              sum += fList[fi].fundingRate;
              count24h += 1;
            } else {
              break;
            }
          }
          if (count24h > 0) {
            sumFunding24h = sum;
          }
          if (fCursor >= 2) {
            const gapHours =
              (fList[fCursor - 1].fundingTime - fList[fCursor - 2].fundingTime) / (60 * 60 * 1000);
            if (gapHours > 0 && gapHours <= 1.5) fundingIntervalHour = 1;
            else if (gapHours > 1.5 && gapHours <= 4.5) fundingIntervalHour = 4;
            else fundingIntervalHour = 8;
          }
        }

        const barsHeld = currentPos ? idx - currentPos.entryBarIndex + 1 : 0;
        const entryNotional = currentPos ? currentPos.qty * currentPos.entryPrice : 0;
        const cumPositionFundingPct =
          currentPos && entryNotional > 0 ? (currentPos.fundingUsdt / entryNotional) * 100 : 0;

        const evalRes = evaluator.evaluateBar(idx, {
          currentSide: currentPos?.side ?? null,
          lockoutDirection: lockout,
          barsSinceStop,
          fundingRate8h: latestFundingRate !== null ? latestFundingRate * 100 : null,
          sumFunding24h,
          fundingIntervalHour,
          cumPositionFundingPct,
          barsHeld,
        });
        lockoutBySleeve.set(sleeve.sleeveId, evalRes.nextLockoutDirection);

        if (evalRes.action !== 'HOLD') {
          if (
            evalRes.action === 'EXIT_TO_FLAT' &&
            effectiveExitFillTiming === 'SAME_BAR_CLOSE' &&
            currentPos
          ) {
            const closeBar = closedBySymbol.get(sleeve.symbol)![idx];
            const exitPrice =
              currentPos.side === 'LONG'
                ? closeBar.close * (1 - slipFrac)
                : closeBar.close * (1 + slipFrac);
            closePosition(
              currentPos,
              exitPrice,
              closeBar.closeTime,
              evalRes.exitReason ?? 'SIGNAL_EXIT',
              false,
              idx
            );
            continue;
          }
          if (
            evalRes.action !== 'EXIT_TO_FLAT' &&
            allowedTopLoserSymbols !== null &&
            !allowedTopLoserSymbols.has(sleeve.symbol)
          ) {
            continue;
          }
          const snap = indicatorsBySymbol.get(sleeve.symbol)?.[idx];
          const atr14 =
            snap?.atr14 ??
            (evalRes.diagnostics.atrPct !== null && evalRes.diagnostics.close !== null
              ? (evalRes.diagnostics.atrPct / 100) * evalRes.diagnostics.close
              : 0);
          if (evalRes.action === 'EXIT_TO_FLAT' || atr14 > 0 || evalRes.slPct !== null) {
            pendingActions.set(sleeve.sleeveId, {
              sleeveId: sleeve.sleeveId,
              action: evalRes.action,
              exitReason:
                evalRes.action === 'EXIT_TO_FLAT'
                  ? (evalRes.exitReason ?? 'SIGNAL_EXIT')
                  : undefined,
              signalBarIndex: idx,
              signalAtr14: atr14 > 0 ? atr14 : (closedBySymbol.get(sleeve.symbol)![idx].close * 0.02),
              signalSlPct: evalRes.slPct,
              score: evalRes.score,
            });
          }
        }
      } else {
        const snap = indicatorsBySymbol.get(sleeve.symbol)?.[idx];
        if (!snap) continue;

        const decision = evaluateSleeveSignal(
          sleeve.engine,
          snap,
          currentPos?.side ?? null,
          lockout,
          sleeve.engine === 'DONCHIAN_SUPERTREND'
            ? {
                benchmarkClose: btcSnap?.close ?? null,
                benchmarkEma200: btcSnap?.ema200 ?? null,
                maxAtrPct: 8.5,
                fundingRate8h: latestFundingRate !== null ? latestFundingRate * 100 : null,
                fundingCap8h: 0.15,
                barsSinceStop,
                cooldownBarsAfterStop: effectiveCooldownBars,
              }
            : undefined
        );
        lockoutBySleeve.set(sleeve.sleeveId, decision.nextLockoutDirection);

        if (decision.action !== 'HOLD') {
          if (decision.action === 'EXIT_TO_FLAT' || (snap.atr14 !== null && snap.atr14 > 0)) {
            const c = closedBySymbol.get(sleeve.symbol)![idx];
            const atrPct = snap.atr14 && c.close > 0 ? (snap.atr14 / c.close) * 100 : 2.0;
            const qv = Math.max(0, c.volume * c.close);
            const score =
              sleeve.engine === 'DONCHIAN_SUPERTREND'
                ? Math.log1p(qv) / Math.max(0.05, atrPct)
                : qv;

            pendingActions.set(sleeve.sleeveId, {
              sleeveId: sleeve.sleeveId,
              action: decision.action,
              signalBarIndex: idx,
              signalAtr14: snap.atr14 ?? c.close * 0.02,
              signalSlPct: null,
              score,
            });
          }
        }
      }
    }

    // ------------------------------------------------------------------
    // Step E: Mark-to-market equity, collateral ratio, drawdown, returns, yearly bucket
    // ------------------------------------------------------------------
    const mtmEquity = getCurrentMtmEquity(barOpenTime, 'close');
    if (spotOverlay && mtmEquity > 0) {
      const effColl = getEffectiveCollateralEquity(barOpenTime, 'close');
      const collRatio = effColl / mtmEquity;
      if (Number.isFinite(collRatio) && collRatio < minEffectiveCollateralRatio) {
        minEffectiveCollateralRatio = collRatio;
      }
    }
    if (mtmEquity > peakEquity) {
      peakEquity = mtmEquity;
    }
    const ddPct = peakEquity > 0 ? ((peakEquity - mtmEquity) / peakEquity) * 100 : 0;
    if (ddPct > maxDdPct) {
      maxDdPct = ddPct;
    }

    if (prevMtmEquity > 0) {
      barReturns.push((mtmEquity - prevMtmEquity) / prevMtmEquity);
    }
    prevMtmEquity = mtmEquity;

    rawEquityCurve.push({
      timestamp: barCloseTime,
      equity: Number(mtmEquity.toFixed(2)),
      drawdownPct: Number(ddPct.toFixed(2)),
    });

    const yearKey = String(new Date(barCloseTime).getUTCFullYear());
    const existingYear = yearlyBounds.get(yearKey);
    if (!existingYear) {
      yearlyBounds.set(yearKey, { startEq: mtmEquity, endEq: mtmEquity });
    } else {
      existingYear.endEq = mtmEquity;
    }

    prevTimestamp = barCloseTime;
  }

  // Close any remaining open positions cleanly at END_OF_TEST
  const finalCloseTime = lastTimestamp + tfMs - 1;
  for (const pos of Array.from(openPositions.values())) {
    const lastPrice = lastKnownPrice.get(pos.symbol) ?? pos.entryPrice;
    const exitPrice =
      pos.side === 'LONG' ? lastPrice * (1 - slipFrac) : lastPrice * (1 + slipFrac);
    closePosition(pos, exitPrice, finalCloseTime, 'END_OF_TEST', false, null);
  }

  const finalEquity = spotOverlay
    ? spotBtcQty * getSpotOverlayPrice(lastTimestamp, 'close') + usdtCashBalance
    : realizedEquity;
  if (rawEquityCurve.length > 0) {
    if (finalEquity > peakEquity) peakEquity = finalEquity;
    const finalDd = peakEquity > 0 ? ((peakEquity - finalEquity) / peakEquity) * 100 : 0;
    if (finalDd > maxDdPct) maxDdPct = finalDd;
    rawEquityCurve[rawEquityCurve.length - 1] = {
      timestamp: finalCloseTime,
      equity: Number(finalEquity.toFixed(2)),
      drawdownPct: Number(finalDd.toFixed(2)),
    };
    const finalYearKey = String(new Date(finalCloseTime).getUTCFullYear());
    const finalYear = yearlyBounds.get(finalYearKey);
    if (finalYear) {
      finalYear.endEq = finalEquity;
    }
  }

  // Compute institutional summary metrics
  const retPct = ((finalEquity - config.initialEquity) / config.initialEquity) * 100;
  const spanMs = Math.max(tfMs, finalCloseTime - timeline[0]);
  const spanYears = spanMs / (365.25 * 24 * 60 * 60 * 1000);
  const cagrPct =
    spanYears >= 1 / 365 && finalEquity > 0
      ? (Math.pow(finalEquity / config.initialEquity, 1 / spanYears) - 1) * 100
      : retPct;

  const barsPerYear = (365.25 * 24 * 60 * 60 * 1000) / tfMs;
  let sharpe = 0;
  let sortino = 0;
  if (barReturns.length > 2) {
    const mean = barReturns.reduce((acc, r) => acc + r, 0) / barReturns.length;
    const variance =
      barReturns.reduce((acc, r) => acc + (r - mean) ** 2, 0) / (barReturns.length - 1);
    const std = Math.sqrt(Math.max(0, variance));
    if (std > 1e-10) {
      sharpe = (mean / std) * Math.sqrt(barsPerYear);
    }

    const downsideSqSum = barReturns.reduce((acc, r) => (r < 0 ? acc + r * r : acc), 0);
    const downsideDev = Math.sqrt(downsideSqSum / barReturns.length);
    if (downsideDev > 1e-10) {
      sortino = (mean / downsideDev) * Math.sqrt(barsPerYear);
    }
  }

  const calmar = maxDdPct > 0.01 ? cagrPct / maxDdPct : 0;

  let grossWins = 0;
  let grossLosses = 0;
  let winCount = 0;
  let winPctSum = 0;
  let lossCount = 0;
  let lossPctSum = 0;
  let worstTradePct = 0;
  let tradesOver1PctLoss = 0;
  let isoLiqCount = 0;

  for (const t of trades) {
    if (t.netPnl > 0) {
      grossWins += t.netPnl;
      winCount += 1;
      winPctSum += t.pnlPctEquity;
    } else if (t.netPnl < 0) {
      grossLosses += Math.abs(t.netPnl);
      lossCount += 1;
      lossPctSum += t.pnlPctEquity;
    }
    if (t.pnlPctEquity < worstTradePct) {
      worstTradePct = t.pnlPctEquity;
    }
    if (t.pnlPctEquity < -1.0001) {
      tradesOver1PctLoss += 1;
    }
    if (t.exitReason === 'ISO_LIQ') {
      isoLiqCount += 1;
    }
  }

  const profitFactor =
    grossLosses > 0 ? grossWins / grossLosses : grossWins > 0 ? 99 : 0;
  const winRate = trades.length > 0 ? (winCount / trades.length) * 100 : 0;
  const avgWinPct = winCount > 0 ? winPctSum / winCount : 0;
  const avgLossPct = lossCount > 0 ? lossPctSum / lossCount : 0;
  const feesPaidPct = (totalFeesUsdt / config.initialEquity) * 100;
  const fundingPaidPct = (-totalFundingCashflowUsdt / config.initialEquity) * 100;

  const yearlyRetPct: Record<string, number> = {};
  let prevYearEnd = config.initialEquity;
  for (const [year, bounds] of Array.from(yearlyBounds.entries()).sort((a, b) =>
    a[0].localeCompare(b[0])
  )) {
    const denom = prevYearEnd > 0 ? prevYearEnd : bounds.startEq;
    yearlyRetPct[year] =
      denom > 0 ? Number((((bounds.endEq - denom) / denom) * 100).toFixed(2)) : 0;
    prevYearEnd = bounds.endEq;
  }

  // Optional benchmark telemetry over the exact simulated timeline [timeline[0], lastTimestamp]
  const simBenchmarkCandles = benchmarkCandles.filter(
    (c) => c.openTime >= timeline[0] && c.openTime <= lastTimestamp
  );
  let benchmarkRetPct: number | undefined;
  let yearlyBenchmarkRetPct: Record<string, number> | undefined;

  if (simBenchmarkCandles.length > 0) {
    const firstBench = simBenchmarkCandles[0];
    const lastBench = simBenchmarkCandles[simBenchmarkCandles.length - 1];
    const startPx = firstBench.open > 0 ? firstBench.open : firstBench.close;
    const endPx = lastBench.close;
    if (startPx > 0 && Number.isFinite(endPx)) {
      benchmarkRetPct = Number((((endPx - startPx) / startPx) * 100).toFixed(2));
    }

    const benchYearlyBounds = new Map<string, { startPx: number; endPx: number }>();
    for (const c of simBenchmarkCandles) {
      const yKey = String(new Date(c.closeTime).getUTCFullYear());
      const existing = benchYearlyBounds.get(yKey);
      const pxOpen = c.open > 0 ? c.open : c.close;
      if (!existing) {
        benchYearlyBounds.set(yKey, { startPx: pxOpen, endPx: c.close });
      } else {
        existing.endPx = c.close;
      }
    }

    const yrBench: Record<string, number> = {};
    let prevBenchEnd = startPx;
    for (const [year, bounds] of Array.from(benchYearlyBounds.entries()).sort((a, b) =>
      a[0].localeCompare(b[0])
    )) {
      const denom = prevBenchEnd > 0 ? prevBenchEnd : bounds.startPx;
      yrBench[year] =
        denom > 0 ? Number((((bounds.endPx - denom) / denom) * 100).toFixed(2)) : 0;
      prevBenchEnd = bounds.endPx;
    }
    if (Object.keys(yrBench).length > 0) {
      yearlyBenchmarkRetPct = yrBench;
    }
  }

  const clampFinite = (val: number, fallback: number = 0): number =>
    Number.isFinite(val) ? Number(val.toFixed(2)) : fallback;

  const parityNotes: string[] = [];
  if (spotOverlay) {
    parityNotes.push(
      `UTA BTC collateral haircut ${effectiveBtcHaircutPct.toFixed(1)}% applied to margin capacity${
        collateralBlockedEntries > 0 ? ` (${collateralBlockedEntries} entries gated by collateral cap)` : ''
      }.`
    );
    parityNotes.push(
      effectiveShortCompoundingMode === 'SLEEVE_REBALANCE_FROZEN'
        ? 'Short-leg sizing compounds from rebalance-frozen sleeve equity + short PnL between rebalance dates.'
        : 'Short-leg sizing scales from live mark-to-market total equity (BTC spot + USDT cash + unrealized PnL).'
    );
  }
  if (effectiveExitFillTiming === 'SAME_BAR_CLOSE') {
    parityNotes.push('Time/funding/signal exits fill at bar close (SAME_BAR_CLOSE) with configured slippage.');
  }
  if (
    compiledCustom?.spec.universe.symbolMode === 'DYNAMIC_TOP_N' &&
    sleeveDefs.length < 50
  ) {
    parityNotes.push(
      `Mechanics test only: DYNAMIC_TOP_N ran across ${sleeveDefs.length} synced symbol(s) (< 50). Sync full exchange or bulk-import delisted history for full-universe parity.`
    );
  }

  const metrics: LabRunMetrics = {
    finalEquity: clampFinite(finalEquity, config.initialEquity),
    retPct: clampFinite(retPct),
    cagrPct: clampFinite(Math.max(-99.99, Math.min(9999.99, cagrPct))),
    sharpe: clampFinite(Math.max(-99, Math.min(99, sharpe))),
    sortino: clampFinite(Math.max(-99, Math.min(99, sortino))),
    maxDdPct: clampFinite(maxDdPct),
    calmar: clampFinite(Math.max(-99, Math.min(99, calmar))),
    profitFactor: clampFinite(Math.min(99, profitFactor)),
    trades: trades.length,
    winRate: clampFinite(winRate),
    avgWinPct: clampFinite(avgWinPct),
    avgLossPct: clampFinite(avgLossPct),
    worstTradePct: clampFinite(worstTradePct),
    tradesOver1PctLoss,
    isoLiqCount,
    feesPaidPct: clampFinite(feesPaidPct),
    fundingPaidPct: clampFinite(fundingPaidPct),
    ...(spotOverlay
      ? {
          spotCollateralRebalances,
          spotBtcQtyFinal: Number(spotBtcQty.toFixed(6)),
          usdtBorrowInterestUsdt: clampFinite(usdtBorrowInterestUsdt),
          minEffectiveCollateralRatio: Number.isFinite(minEffectiveCollateralRatio)
            ? Number(minEffectiveCollateralRatio.toFixed(4))
            : null,
          effectiveBtcHaircutPct: Number(effectiveBtcHaircutPct.toFixed(2)),
        }
      : {}),
    shortCompoundingMode: effectiveShortCompoundingMode,
    ...(parityNotes.length > 0 ? { parityNotes } : {}),
    yearlyRetPct,
    ...(benchmarkRetPct !== undefined ? { benchmarkRetPct } : {}),
    ...(yearlyBenchmarkRetPct ? { yearlyBenchmarkRetPct } : {}),
    barsSimulated: timeline.length,
    startTime: timeline[0],
    endTime: finalCloseTime,
    symbolsEvaluated: allSymbols.length,
  };

  const frozenSpec = buildFrozenRunStrategySpec({
    runId,
    config,
    customSpec: input.customSpec,
    metrics,
  });

  onProgress?.({
    processedSteps: timeline.length,
    totalSteps: timeline.length,
    progressPct: 100,
    stage: 'Completed',
  });

  return {
    status: 'COMPLETED',
    metrics,
    equityCurve: downsampleEquityCurve(rawEquityCurve),
    trades,
    strategySpecJson: JSON.stringify(frozenSpec, null, 2),
    barsSimulated: timeline.length,
    startTime: timeline[0],
    endTime: finalCloseTime,
  };
}

function computeMarkToMarketEquity(
  realizedEquity: number,
  openPositions: ReadonlyMap<string, SimPosition>,
  lastKnownPrice: ReadonlyMap<TradingSymbol, number>,
  overridePrice?: (symbol: TradingSymbol) => number | null
): number {
  let unrealized = 0;
  for (const pos of openPositions.values()) {
    const price = overridePrice?.(pos.symbol) ?? lastKnownPrice.get(pos.symbol) ?? pos.entryPrice;
    const pnl =
      pos.side === 'LONG'
        ? (price - pos.entryPrice) * pos.qty
        : (pos.entryPrice - price) * pos.qty;
    unrealized += pnl;
  }
  return realizedEquity + unrealized;
}

/**
 * Aligns 8h funding rates causally to each closed candle bar so FUNDING_AVG indicators
 * inside custom StrategySpecs see only funding events with fundingTime <= candle.closeTime.
 */
function buildCausalFundingPerBar(
  candles: readonly Candle[],
  fundingList: readonly LabFundingRate[]
): number[] {
  const sorted = fundingList.slice().sort((a, b) => a.fundingTime - b.fundingTime);
  const out = new Array<number>(candles.length).fill(0);
  let cursor = -1;
  for (let i = 0; i < candles.length; i += 1) {
    const closeTime = candles[i].closeTime;
    while (cursor + 1 < sorted.length && sorted[cursor + 1].fundingTime <= closeTime) {
      cursor += 1;
    }
    out[i] = cursor >= 0 ? sorted[cursor].fundingRate * 100 : 0;
  }
  return out;
}
