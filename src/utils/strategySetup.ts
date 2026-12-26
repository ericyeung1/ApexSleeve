import type {
  StrategyRankBy,
  StrategySpec,
  StrategySymbolMode,
} from '../../shared/schemas/strategySpec';
import {
  DEFAULT_TRADING_SYMBOLS,
  SUPPORTED_TRADING_SYMBOLS,
  SymbolSchema,
  type BotConfig,
  type LabDatasetCoverage,
  type LabShortCompoundingMode,
  type LabUniverseMode,
  type OrderMode,
  type PostOnlyFallback,
  type PresetName,
  type Timeframe,
  type TradingSymbol,
  type UpdateBotConfigInput,
} from '../../shared/schemas/trading';

export type SetupSourceMode = 'PRESET' | 'SAVED_SPEC' | 'CUSTOM_JSON';

export interface StrategySetupDraft {
  // 1. Strategy Source
  sourceMode: SetupSourceMode;
  preset: PresetName;
  strategyId: string;
  inlineSpecJson: string;
  runName: string;

  // 2. Universe & Scanner
  symbolMode: StrategySymbolMode;
  universeMode: LabUniverseMode;
  symbols: TradingSymbol[];
  rankBy: StrategyRankBy;
  topN: number | null;
  minDailyQuoteVolumeUsdt: number | null;
  minListingAgeDays: number | null;
  maxSpreadBps: number | null;
  excludeTradFi: boolean;
  benchmarkSymbol: TradingSymbol;
  timeframe: Timeframe;
  maxConcurrentPositions: number;

  // 3. Sizing, Risk & Leverage
  sizingMode: 'RISK_PCT' | 'FIXED_NOTIONAL_PCT';
  slotNotionalPct: number | null;
  riskPerTradePct: number;
  marginMode: 'CROSS' | 'ISOLATED';
  isolatedMarginCapPct: number | null;
  maxLeverage: number;
  maxGrossLeverageCap: number;
  orderMode: OrderMode;
  postOnlyTimeoutSec: number;
  postOnlyFallback: PostOnlyFallback;
  chaseMaxAttempts: number;
  chaseIntervalSec: number;
  chaseMaxDriftBps: number;
  twapSlices: number;
  twapIntervalSec: number;

  // 4. Stops, Targets & Exits
  slMode: 'ATR_PCT' | 'FIXED_PCT';
  slFixedPct: number | null;
  slAtrMultiplier: number;
  slMinDistancePct: number;
  slMaxDistancePct: number;
  tpRMultiple: number | null;
  useTrailingAtrStop: boolean;
  trailingAtrMultiplier: number;
  maxHoldBars: number | null;
  minFunding24hSkipEntry: number | null;
  minFunding24hForceExit: number | null;
  funding1hBleedExitPct: number | null;
  cooldownBars: number;
  reentryLockoutAfterStop: boolean;

  // 5. Spot Collateral Overlay (UTA)
  spotOverlayEnabled: boolean;
  spotOverlaySymbol: TradingSymbol;
  spotOverlayTargetWeight: number;
  spotOverlayRebalanceFreq: 'MONTHLY' | 'QUARTERLY' | 'NONE';
  spotOverlayUsdtBorrowAprPct: number;
  spotOverlayBtcHaircutPct: number;
  spotOverlaySpotFeeBps: number;

  // 6. Simulation-Only Controls (Lab Footer)
  startDate: string;
  endDate: string;
  initialEquity: number;
  feeBpsMaker: number;
  feeBpsTaker: number;
  slippageBps: number;
  stopLossSlippageBps: number;
  includeFunding: boolean;
  exitFillTiming: 'SAME_BAR_CLOSE' | 'NEXT_BAR_OPEN';
  shortCompoundingMode: LabShortCompoundingMode;
}

export function isoDateDaysAgo(daysAgo: number): string {
  const d = new Date(Date.now() - daysAgo * 86_400_000);
  return d.toISOString().slice(0, 10);
}

export function dateInputToUtcMs(dateStr: string, endOfDay: boolean): number | null {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  const suffix = endOfDay ? 'T23:59:59.999Z' : 'T00:00:00.000Z';
  const parsed = Date.parse(`${dateStr}${suffix}`);
  return Number.isFinite(parsed) ? parsed : null;
}

export function createDefaultSetupDraft(config?: Partial<BotConfig>): StrategySetupDraft {
  const preset: PresetName =
    config?.preset && config.preset !== 'CUSTOM_STRATEGY'
      ? config.preset
      : 'D34_ST34_ISO1Pct';
  const isCustom = config?.preset === 'CUSTOM_STRATEGY' && Boolean(config?.activeCustomStrategyId);
  const symbols: TradingSymbol[] =
    config?.tradingSymbols && config.tradingSymbols.length > 0
      ? [...config.tradingSymbols]
      : [...DEFAULT_TRADING_SYMBOLS];

  return {
    sourceMode: isCustom ? 'SAVED_SPEC' : 'PRESET',
    preset,
    strategyId: config?.activeCustomStrategyId ?? '',
    inlineSpecJson: '',
    runName: `${preset} Lab Run`,

    symbolMode: 'FIXED',
    universeMode: 'SELECTED',
    symbols,
    rankBy: 'QV_LOW_ATR',
    topN: null,
    minDailyQuoteVolumeUsdt: null,
    minListingAgeDays: null,
    maxSpreadBps: null,
    excludeTradFi: true,
    benchmarkSymbol: 'BTCUSDT',
    timeframe: config?.btcTimeframeOverride ?? '4H',
    maxConcurrentPositions: Math.max(1, Math.min(50, symbols.length || 4)),

    sizingMode: 'RISK_PCT',
    slotNotionalPct: null,
    riskPerTradePct: config?.riskPerTradePct ?? 1.0,
    marginMode: preset === 'D34_ST34_ISO1Pct' ? 'ISOLATED' : 'CROSS',
    isolatedMarginCapPct: preset === 'D34_ST34_ISO1Pct' ? 1.0 : null,
    maxLeverage: config?.maxLeverage ?? 5,
    maxGrossLeverageCap: config?.maxGrossLeverageCap ?? 5,
    orderMode: config?.orderMode ?? 'POST_ONLY_LIMIT',
    postOnlyTimeoutSec: config?.postOnlyTimeoutSec ?? 25,
    postOnlyFallback: config?.postOnlyFallback ?? 'MARKET',
    chaseMaxAttempts: config?.chaseMaxAttempts ?? 4,
    chaseIntervalSec: config?.chaseIntervalSec ?? 5,
    chaseMaxDriftBps: config?.chaseMaxDriftBps ?? 25,
    twapSlices: config?.twapSlices ?? 4,
    twapIntervalSec: config?.twapIntervalSec ?? 15,

    slMode: 'ATR_PCT',
    slFixedPct: null,
    slAtrMultiplier: config?.slAtrMultiplier ?? 2.5,
    slMinDistancePct: config?.slMinDistancePct ?? 1.5,
    slMaxDistancePct: config?.slMaxDistancePct ?? 10.0,
    tpRMultiple: config?.tpRMultiple ?? null,
    useTrailingAtrStop: config?.useTrailingAtrStop ?? false,
    trailingAtrMultiplier: config?.trailingAtrMultiplier ?? 2.5,
    maxHoldBars: null,
    minFunding24hSkipEntry: null,
    minFunding24hForceExit: null,
    funding1hBleedExitPct: null,
    cooldownBars: 6,
    reentryLockoutAfterStop: true,

    spotOverlayEnabled: false,
    spotOverlaySymbol: 'BTCUSDT',
    spotOverlayTargetWeight: 1.0,
    spotOverlayRebalanceFreq: 'QUARTERLY',
    spotOverlayUsdtBorrowAprPct: 12,
    spotOverlayBtcHaircutPct: 5,
    spotOverlaySpotFeeBps: 10,

    startDate: isoDateDaysAgo(365),
    endDate: isoDateDaysAgo(0),
    initialEquity: 25000,
    feeBpsMaker: 2.0,
    feeBpsTaker: 5.5,
    slippageBps: 2.0,
    stopLossSlippageBps: 2.0,
    includeFunding: true,
    exitFillTiming: 'NEXT_BAR_OPEN',
    shortCompoundingMode: 'MTM_EQUITY',
  };
}

/**
 * Hydrates every shared Live + Lab field 1:1 from a validated `apexsleeve.strategy.v1` StrategySpec.
 * Never truncates `FIXED` universe lists to the 12 default majors.
 */
export function applySpecToSetupDraft(
  prev: StrategySetupDraft,
  spec: StrategySpec,
  opts?: {
    sourceMode?: 'SAVED_SPEC' | 'CUSTOM_JSON';
    rawJson?: string;
    syncedSymbols?: readonly TradingSymbol[];
  }
): StrategySetupDraft {
  const isDynamic = spec.universe.symbolMode === 'DYNAMIC_TOP_N';
  const validSpecSymbols = spec.universe.symbols.filter(
    (s): s is TradingSymbol => SymbolSchema.safeParse(s).success
  );

  let nextSymbols: TradingSymbol[];
  let nextUniverseMode: LabUniverseMode;
  if (isDynamic) {
    nextUniverseMode = 'ALL_SYNCED';
    if (opts?.syncedSymbols && opts.syncedSymbols.length > 0) {
      nextSymbols = [...opts.syncedSymbols];
    } else if (validSpecSymbols.length > 0) {
      nextSymbols = validSpecSymbols;
    } else if (prev.symbols.length > 0) {
      nextSymbols = [...prev.symbols];
    } else {
      nextSymbols = [...SUPPORTED_TRADING_SYMBOLS];
    }
  } else {
    nextUniverseMode = 'SELECTED';
    nextSymbols = validSpecSymbols.length > 0 ? validSpecSymbols : [...DEFAULT_TRADING_SYMBOLS];
  }

  const benchmark: TradingSymbol = SymbolSchema.safeParse(spec.universe.benchmarkSymbol).success
    ? (spec.universe.benchmarkSymbol as TradingSymbol)
    : 'BTCUSDT';

  const overlay = spec.spotCollateralOverlay;
  const overlaySym: TradingSymbol =
    overlay && SymbolSchema.safeParse(overlay.symbol).success
      ? (overlay.symbol as TradingSymbol)
      : 'BTCUSDT';

  const bd = spec.backtestDefaults;
  const fallbackSlip = bd?.slippageBps ?? prev.slippageBps;

  return {
    ...prev,
    sourceMode: opts?.sourceMode ?? prev.sourceMode,
    strategyId: spec.id,
    inlineSpecJson: opts?.rawJson ?? JSON.stringify(spec, null, 2),
    runName: `${spec.name} (Lab)`.slice(0, 120),

    // 2. Universe & Scanner
    symbolMode: spec.universe.symbolMode,
    universeMode: nextUniverseMode,
    symbols: nextSymbols,
    rankBy: spec.universe.rankBy,
    topN: spec.universe.topN ?? (isDynamic ? 10 : null),
    minDailyQuoteVolumeUsdt: spec.universe.minDailyQuoteVolumeUsdt ?? null,
    minListingAgeDays: spec.universe.minListingAgeDays ?? null,
    maxSpreadBps: spec.universe.maxSpreadBps ?? null,
    excludeTradFi: spec.universe.excludeTradFi ?? true,
    benchmarkSymbol: benchmark,
    timeframe: spec.universe.timeframe,
    maxConcurrentPositions: spec.universe.maxConcurrentPositions,

    // 3. Sizing, Risk & Leverage
    sizingMode: spec.risk.sizingMode ?? 'RISK_PCT',
    slotNotionalPct: spec.risk.slotNotionalPct ?? null,
    riskPerTradePct: spec.risk.riskPerTradePct,
    marginMode: spec.risk.marginMode,
    isolatedMarginCapPct:
      spec.risk.marginMode === 'ISOLATED' ? (spec.risk.isolatedMarginCapPct ?? 1.0) : null,
    maxLeverage: spec.risk.maxLeverage,
    maxGrossLeverageCap: spec.risk.maxGrossLeverageCap,
    orderMode: spec.risk.orderMode,

    // 4. Stops, Targets & Exits
    slMode: spec.risk.slMode,
    slFixedPct: spec.risk.slFixedPct ?? null,
    slAtrMultiplier: spec.risk.slAtrMultiplier,
    slMinDistancePct: spec.risk.slMinPct,
    slMaxDistancePct: spec.risk.slMaxPct,
    tpRMultiple: spec.risk.tpRMultiple,
    useTrailingAtrStop: spec.risk.trailingStop === 'ATR',
    maxHoldBars: spec.risk.maxHoldBars ?? null,
    minFunding24hSkipEntry: spec.rules.filters.minFunding24hSkipEntry ?? null,
    minFunding24hForceExit: spec.rules.filters.minFunding24hForceExit ?? null,
    funding1hBleedExitPct: spec.rules.filters.funding1hBleedExitPct ?? null,
    cooldownBars: spec.rules.filters.cooldownBarsAfterStop,
    reentryLockoutAfterStop: spec.rules.filters.reentryLockoutAfterStop ?? true,

    // 5. Spot Collateral Overlay (UTA)
    spotOverlayEnabled: Boolean(overlay?.enabled),
    spotOverlaySymbol: overlaySym,
    spotOverlayTargetWeight: overlay?.targetWeight ?? 1.0,
    spotOverlayRebalanceFreq: overlay?.rebalanceFreq ?? 'QUARTERLY',
    spotOverlayUsdtBorrowAprPct: overlay?.usdtBorrowAprPct ?? 12,
    spotOverlayBtcHaircutPct: overlay?.btcHaircutPct ?? 5,
    spotOverlaySpotFeeBps: overlay?.spotFeeBps ?? 10,

    // 6. Simulation-Only Controls
    startDate: bd?.startDate ?? prev.startDate,
    endDate: bd?.endDate ?? prev.endDate,
    initialEquity: bd?.initialEquityUsdt ?? prev.initialEquity,
    feeBpsMaker: bd?.feeBpsMaker ?? prev.feeBpsMaker,
    feeBpsTaker: bd?.feeBpsTaker ?? prev.feeBpsTaker,
    slippageBps: fallbackSlip,
    stopLossSlippageBps: bd?.stopLossSlippageBps ?? fallbackSlip,
    includeFunding: bd?.includeFunding ?? prev.includeFunding,
    exitFillTiming: bd?.exitFillTiming ?? 'NEXT_BAR_OPEN',
  };
}

/**
 * Projects edits from the unified StrategySetupForm back onto a StrategySpec so
 * Live Sleeves saves and Strategy Lab runs/deploys stay 1:1 in sync.
 */
export function applyDraftToStrategySpec(
  baseSpec: StrategySpec,
  draft: StrategySetupDraft
): StrategySpec {
  const slMinPct = Math.max(0.1, Math.min(49, draft.slMinDistancePct));
  const slMaxPct = Math.max(slMinPct + 0.1, Math.min(60, draft.slMaxDistancePct));

  const nextSpec: StrategySpec = {
    ...baseSpec,
    universe: {
      ...baseSpec.universe,
      timeframe: draft.timeframe,
      symbolMode: draft.symbolMode,
      symbols: draft.symbolMode === 'FIXED' ? [...draft.symbols] : [...baseSpec.universe.symbols],
      benchmarkSymbol: draft.benchmarkSymbol,
      maxConcurrentPositions: draft.maxConcurrentPositions,
      rankBy: draft.rankBy,
      ...(draft.symbolMode === 'DYNAMIC_TOP_N'
        ? {
            topN: draft.topN ?? 10,
            minDailyQuoteVolumeUsdt: draft.minDailyQuoteVolumeUsdt,
            minListingAgeDays: draft.minListingAgeDays,
            maxSpreadBps: draft.maxSpreadBps,
            excludeTradFi: draft.excludeTradFi,
          }
        : {}),
    },
    rules: {
      ...baseSpec.rules,
      filters: {
        ...baseSpec.rules.filters,
        cooldownBarsAfterStop: draft.cooldownBars,
        reentryLockoutAfterStop: draft.reentryLockoutAfterStop,
        minFunding24hSkipEntry: draft.minFunding24hSkipEntry,
        minFunding24hForceExit: draft.minFunding24hForceExit,
        funding1hBleedExitPct: draft.funding1hBleedExitPct,
      },
    },
    risk: {
      ...baseSpec.risk,
      sizingMode: draft.sizingMode,
      slotNotionalPct: draft.sizingMode === 'FIXED_NOTIONAL_PCT' ? (draft.slotNotionalPct ?? 10) : null,
      riskPerTradePct: draft.riskPerTradePct,
      maxLeverage: draft.maxLeverage,
      maxGrossLeverageCap: draft.maxGrossLeverageCap,
      marginMode: draft.marginMode,
      isolatedMarginCapPct: draft.marginMode === 'ISOLATED' ? draft.isolatedMarginCapPct : null,
      slMode: draft.slMode,
      slFixedPct: draft.slMode === 'FIXED_PCT' ? (draft.slFixedPct ?? 20) : null,
      slAtrMultiplier: draft.slAtrMultiplier,
      slMinPct,
      slMaxPct,
      tpRMultiple: draft.tpRMultiple,
      trailingStop: draft.useTrailingAtrStop ? 'ATR' : 'NONE',
      maxHoldBars: draft.maxHoldBars,
      orderMode: draft.orderMode,
    },
    spotCollateralOverlay: draft.spotOverlayEnabled
      ? {
          enabled: true,
          symbol: draft.spotOverlaySymbol,
          targetWeight: draft.spotOverlayTargetWeight,
          rebalanceFreq: draft.spotOverlayRebalanceFreq,
          usdtBorrowAprPct: draft.spotOverlayUsdtBorrowAprPct,
          btcHaircutPct: draft.spotOverlayBtcHaircutPct,
          spotFeeBps: draft.spotOverlaySpotFeeBps,
        }
      : baseSpec.spotCollateralOverlay
        ? {
            ...baseSpec.spotCollateralOverlay,
            enabled: false,
          }
        : undefined,
    backtestDefaults: {
      ...(baseSpec.backtestDefaults ?? {}),
      startDate: draft.startDate || undefined,
      endDate: draft.endDate || undefined,
      initialEquityUsdt: draft.initialEquity,
      feeBpsMaker: draft.feeBpsMaker,
      feeBpsTaker: draft.feeBpsTaker,
      slippageBps: draft.slippageBps,
      stopLossSlippageBps: draft.stopLossSlippageBps,
      includeFunding: draft.includeFunding,
      exitFillTiming: draft.exitFillTiming,
    },
  };

  return nextSpec;
}

export function draftToLabRunPayload(
  draft: StrategySetupDraft,
  baseCustomSpec: StrategySpec | null
): Record<string, unknown> {
  const isCustom = draft.sourceMode !== 'PRESET';
  let inlineSpecJson: string | null = null;
  if (isCustom) {
    if (baseCustomSpec) {
      inlineSpecJson = JSON.stringify(applyDraftToStrategySpec(baseCustomSpec, draft), null, 2);
    } else if (draft.inlineSpecJson.trim().length > 0) {
      inlineSpecJson = draft.inlineSpecJson;
    }
  }

  return {
    name: draft.runName.trim() || (isCustom ? `${baseCustomSpec?.name ?? 'Custom'} Lab Run` : `${draft.preset} Lab Run`),
    sourceType: isCustom ? 'CUSTOM_SPEC' : 'PRESET',
    preset: isCustom ? null : draft.preset,
    strategyId: draft.sourceMode === 'SAVED_SPEC' ? draft.strategyId || null : baseCustomSpec?.id ?? null,
    inlineSpecJson,
    universeMode: draft.universeMode,
    symbols: draft.universeMode === 'SELECTED' ? draft.symbols : [],
    benchmarkSymbol: draft.benchmarkSymbol,
    timeframe: draft.timeframe,
    startTs: dateInputToUtcMs(draft.startDate, false),
    endTs: dateInputToUtcMs(draft.endDate, true),
    initialEquity: draft.initialEquity,
    feeBpsMaker: draft.feeBpsMaker,
    feeBpsTaker: draft.feeBpsTaker,
    slippageBps: draft.slippageBps,
    stopLossSlippageBps: draft.stopLossSlippageBps,
    exitFillTiming: draft.exitFillTiming,
    shortCompoundingMode: draft.shortCompoundingMode,
    reentryLockoutAfterStop: draft.reentryLockoutAfterStop,
    includeFunding: draft.includeFunding,
    isolatedMarginCapPct: draft.marginMode === 'ISOLATED' ? draft.isolatedMarginCapPct : null,
    maxConcurrentPositions: draft.maxConcurrentPositions,
    cooldownBars: draft.cooldownBars,
    riskPerTradePct: draft.riskPerTradePct,
    maxLeverage: draft.maxLeverage,
    maxGrossLeverageCap: draft.maxGrossLeverageCap,
    slAtrMultiplier: draft.slAtrMultiplier,
    slMinDistancePct: draft.slMinDistancePct,
    slMaxDistancePct: draft.slMaxDistancePct,
    tpRMultiple: draft.useTrailingAtrStop ? null : draft.tpRMultiple,
    useTrailingAtrStop: draft.useTrailingAtrStop,
    trailingAtrMultiplier: draft.trailingAtrMultiplier,
    orderMode: draft.orderMode,
  };
}

export function draftToLiveConfigPatch(draft: StrategySetupDraft): UpdateBotConfigInput {
  return {
    preset: draft.preset === 'CUSTOM_STRATEGY' ? '8Sleeve_Dual' : draft.preset,
    riskProfile: 'CUSTOM',
    tradingSymbols: draft.symbols.length > 0 ? draft.symbols : [...DEFAULT_TRADING_SYMBOLS],
    btcTimeframeOverride: draft.timeframe,
    riskPerTradePct: draft.riskPerTradePct,
    maxLeverage: draft.maxLeverage,
    maxGrossLeverageCap: draft.maxGrossLeverageCap,
    slAtrMultiplier: draft.slAtrMultiplier,
    slMinDistancePct: draft.slMinDistancePct,
    slMaxDistancePct: draft.slMaxDistancePct,
    tpRMultiple: draft.tpRMultiple ?? 3.0,
    useTrailingAtrStop: draft.useTrailingAtrStop,
    trailingAtrMultiplier: draft.trailingAtrMultiplier,
    orderMode: draft.orderMode,
    postOnlyTimeoutSec: draft.postOnlyTimeoutSec,
    postOnlyFallback: draft.postOnlyFallback,
    chaseMaxAttempts: draft.chaseMaxAttempts,
    chaseIntervalSec: draft.chaseIntervalSec,
    chaseMaxDriftBps: draft.chaseMaxDriftBps,
    twapSlices: draft.twapSlices,
    twapIntervalSec: draft.twapIntervalSec,
  };
}

/**
 * Collects and orders unique valid `*USDT` symbols across dynamic sources (config, sleeves,
 * positions, trades, synced datasets) without ever dropping non-major symbols.
 */
export function collectStrategyDrivenSymbols(
  ...groups: Array<readonly string[] | undefined | null>
): TradingSymbol[] {
  const seen = new Set<TradingSymbol>();
  for (const group of groups) {
    if (!group) continue;
    for (const raw of group) {
      const upper = raw.trim().toUpperCase();
      if (SymbolSchema.safeParse(upper).success) {
        seen.add(upper as TradingSymbol);
      }
    }
  }
  const majorOrder = new Map<string, number>(
    SUPPORTED_TRADING_SYMBOLS.map((s, idx) => [s, idx])
  );
  return Array.from(seen).sort((a, b) => {
    const oa = majorOrder.get(a) ?? 9999;
    const ob = majorOrder.get(b) ?? 9999;
    if (oa !== ob) return oa - ob;
    return a.localeCompare(b);
  });
}

export interface DatasetCoverageSummary {
  totalSymbols: number;
  activeSymbols: number;
  delistedOrImportedSymbols: number;
  fundingCoveragePct: number;
  minOpenTime: number | null;
  maxOpenTime: number | null;
  symbolsForTimeframe: TradingSymbol[];
}

export function summarizeCoverageForTimeframe(
  coverage: readonly LabDatasetCoverage[],
  timeframe: Timeframe
): DatasetCoverageSummary {
  const rows = coverage.filter((c) => c.timeframe === timeframe);
  let activeSymbols = 0;
  let delistedOrImportedSymbols = 0;
  let withFunding = 0;
  let minOpenTime: number | null = null;
  let maxOpenTime: number | null = null;
  const symbols: TradingSymbol[] = [];

  for (const row of rows) {
    symbols.push(row.symbol);
    if (row.status === 'DELISTED' || row.status === 'IMPORTED') {
      delistedOrImportedSymbols += 1;
    } else {
      activeSymbols += 1;
    }
    if (row.fundingCount > 0) {
      withFunding += 1;
    }
    if (row.minOpenTime !== null && (minOpenTime === null || row.minOpenTime < minOpenTime)) {
      minOpenTime = row.minOpenTime;
    }
    if (row.maxOpenTime !== null && (maxOpenTime === null || row.maxOpenTime > maxOpenTime)) {
      maxOpenTime = row.maxOpenTime;
    }
  }

  return {
    totalSymbols: rows.length,
    activeSymbols,
    delistedOrImportedSymbols,
    fundingCoveragePct: rows.length > 0 ? Math.round((withFunding / rows.length) * 100) : 0,
    minOpenTime,
    maxOpenTime,
    symbolsForTimeframe: collectStrategyDrivenSymbols(symbols),
  };
}
