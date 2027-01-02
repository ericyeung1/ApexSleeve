import crypto from 'crypto';
import type { StrategySpec } from '../../../shared/schemas/strategySpec';
import {
  MAX_TRADING_SYMBOLS_PER_ACCOUNT,
  SymbolSchema,
  type AccountProvisionResult,
  type AccountProvisionStep,
  type AgentRun,
  type BotConfig,
  type Candle,
  type ChartPayload,
  type DashboardState,
  type EngineType,
  type OrderMode,
  type PortfolioKpis,
  type PresetName,
  type RebalancePreviewCandidate,
  type RebalancePreviewExit,
  type RebalancePreviewResponse,
  type ScannedCoinItem,
  type SleeveState,
  type StrategyActionRecord,
  type SystemLog,
  type SystemLogLevel,
  type Timeframe,
  type TradingMode,
  type TradingSymbol,
  type UpdateBotConfigInput,
} from '../../../shared/schemas/trading';
import { getNextCandleCloseMs, timeframeToMs } from '../../../shared/utils/timeframes';
import { validateWebhookUrl } from '../alerts/alertService';
import type { ExecutionRepository } from '../execution/executionRepository';
import type { ExecutionService } from '../execution/executionService';
import { allocateFundingAcrossSleeves } from '../execution/liveExecutionMath';
import {
  TRACKED_SYMBOLS,
  type MarketDataService,
} from '../market-data/marketDataService';
import {
  checkDailyDrawdownBreaker,
  computeSpotCollateralRebalance,
  isSpotRebalanceDue,
} from '../risk/riskMath';
import {
  computeSeriesIndicators,
  evaluateSleeveSignal,
} from '../strategy-engine/indicators';
import {
  compileStrategySpec,
  evaluateCustomStrategySpec,
  type CompiledStrategySpec,
} from '../strategy-engine/specEngine';
import { collectPhase2Notices } from '../strategy-engine/strategyRoutes';
import {
  shouldSyncLiveEquityBaseline,
} from '../accounts/portfolioSyncMath';
import { isAccountBoundToUta } from '../uta-portfolio/utaPortfolioService';
import type { PortfolioRepository, RecordStrategyActionInput } from './portfolioRepository';

function getUtcDateString(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

export { getNextCandleCloseMs };

function extractBaseCoinFromSymbol(symbol: string): string {
  const upper = symbol.trim().toUpperCase();
  if (upper.endsWith('USDT') && upper.length > 4) {
    return upper.slice(0, -4);
  }
  return upper;
}

export function buildSleevesForPreset(
  preset: PresetName,
  totalEquity: number,
  btcTimeframe: Timeframe,
  symbols: readonly TradingSymbol[] = TRACKED_SYMBOLS
): SleeveState[] {
  const uniqueSymbols: TradingSymbol[] = [];
  for (const s of symbols) {
    if (!uniqueSymbols.includes(s)) uniqueSymbols.push(s);
  }
  const activeSymbols = uniqueSymbols.length > 0 ? uniqueSymbols : [...TRACKED_SYMBOLS];

  const specs: Array<{ symbol: TradingSymbol; engine: EngineType }> = [];
  for (const symbol of activeSymbols) {
    if (preset === 'D34_ST34_ISO1Pct') {
      specs.push({ symbol, engine: 'DONCHIAN_SUPERTREND' });
    } else {
      specs.push({ symbol, engine: 'KELTNER_BREAKOUT' });
      if (preset === '8Sleeve_Dual') {
        specs.push({ symbol, engine: 'SUPERTREND_EMA200' });
      }
    }
  }

  const perSleeve = Number((totalEquity / specs.length).toFixed(2));
  return specs.map(({ symbol, engine }) => {
    const shortEngine =
      engine === 'KELTNER_BREAKOUT'
        ? 'KELTNER'
        : engine === 'DONCHIAN_SUPERTREND'
          ? 'D34ST34'
          : 'SUPERTREND';
    return {
      id: `${symbol}_${shortEngine}`,
      symbol,
      engine,
      timeframe: symbol === 'BTCUSDT' ? btcTimeframe : '4H',
      enabled: true,
      allocatedEquity: perSleeve,
      realizedPnl: 0,
      unrealizedPnl: 0,
      currentSide: null,
      rawSignal: 0,
      lockoutDirection: null,
      lockoutReason: null,
      ema20: null,
      atr14: null,
      keltnerUpper: null,
      keltnerLower: null,
      supertrendValue: null,
      supertrendDir: 0,
      ema200: null,
      lastEvaluatedCloseTime: null,
      customStrategyId: null,
    };
  });
}

export function buildSleevesForCustomStrategy(
  spec: StrategySpec,
  totalEquity: number,
  symbols: readonly TradingSymbol[]
): SleeveState[] {
  const activeSymbols = symbols.length > 0 ? symbols : [...TRACKED_SYMBOLS];
  const perSleeve = Number((totalEquity / activeSymbols.length).toFixed(2));
  return activeSymbols.map((symbol) => ({
    id: `${symbol}_CUSTOM`,
    symbol,
    engine: 'CUSTOM_SPEC',
    timeframe: spec.universe.timeframe,
    enabled: true,
    allocatedEquity: perSleeve,
    realizedPnl: 0,
    unrealizedPnl: 0,
    currentSide: null,
    rawSignal: 0,
    lockoutDirection: null,
    lockoutReason: null,
    ema20: null,
    atr14: null,
    keltnerUpper: null,
    keltnerLower: null,
    supertrendValue: null,
    supertrendDir: 0,
    ema200: null,
    lastEvaluatedCloseTime: null,
    customStrategyId: spec.id,
  }));
}

export class PortfolioService {
  private config: BotConfig;
  private dayStartEquity: number;
  private dayStartDate: string;
  private startingEquity: number;
  private executionService!: ExecutionService;
  private onStateChanged?: () => void;
  private onLogAppended?: (log: SystemLog) => void;
  private onActionAppended?: (action: StrategyActionRecord) => void;
  private getAgentDeskSummary?: () => { agentRuns: AgentRun[]; pendingProposalCount: number };
  private rebalanceTimer: NodeJS.Timeout | null = null;
  private activeCompiledSpec: CompiledStrategySpec | null = null;
  private lastSpotRebalanceAt: number = 0;
  private dynamicTopCandidateOrder: TradingSymbol[] = [];
  private dynamicCandidateIntervalMap = new Map<TradingSymbol, number>();
  private lastDynamicBatchCloseTime: number = 0;
  private lastDailyDigestDateUtc: string = '';
  private lastDrawdownBypassWarnDateUtc: string = '';
  private fallbackActionId: number = 0;

  private accountName: string;
  private onModeSwitched?: (targetMode: TradingMode) => Promise<void>;

  constructor(
    private readonly portfolioRepo: PortfolioRepository,
    private readonly execRepo: ExecutionRepository,
    private readonly marketData: MarketDataService,
    private readonly initialEnv: {
      accountId?: string;
      accountName?: string;
      mode: TradingMode;
      initialPaperEquity: number;
      discordWebhookUrl: string;
      telegramEnabled: boolean;
      hasBybitCredentials: boolean | (() => boolean);
      initialPreset?: PresetName;
      initialRiskProfile?: 'BALANCED' | 'AGGRESSIVE' | 'CUSTOM';
      initialOrderMode?: OrderMode;
      onModeSwitched?: (targetMode: TradingMode) => Promise<void>;
    }
  ) {
    this.accountName = initialEnv.accountName ?? initialEnv.accountId ?? 'Primary Desk';
    this.onModeSwitched = initialEnv.onModeSwitched;
    const existing = this.portfolioRepo.getStoredConfig();
    if (existing) {
      const tradingSymbols =
        Array.isArray(existing.config.tradingSymbols) && existing.config.tradingSymbols.length > 0
          ? existing.config.tradingSymbols
          : [...TRACKED_SYMBOLS];
      this.config = {
        ...existing.config,
        disableDrawdownAutoFlatten: existing.config.disableDrawdownAutoFlatten ?? false,
        utaMaxMmRatePct: existing.config.utaMaxMmRatePct ?? 65,
        utaMaxBorrowUsdt: existing.config.utaMaxBorrowUsdt ?? 0,
        autoDeleverageEnabled: existing.config.autoDeleverageEnabled ?? true,
        delistingGuardHours: existing.config.delistingGuardHours ?? 48,
        maxEntrySpreadBps: existing.config.maxEntrySpreadBps ?? 50,
        dailyDigestEnabled: existing.config.dailyDigestEnabled ?? false,
        tradingSymbols,
        activeCustomStrategyId: existing.config.activeCustomStrategyId ?? null,
      };
      this.dayStartEquity = existing.dayStartEquity;
      this.dayStartDate = existing.dayStartDate;
      this.startingEquity = existing.startingEquity;
    } else {
      const now = Date.now();
      const riskProfile = initialEnv.initialRiskProfile ?? 'BALANCED';
      const riskPerTradePct = riskProfile === 'AGGRESSIVE' ? 10 : 6;
      const maxLeverage = riskProfile === 'AGGRESSIVE' ? 8 : 5;
      this.startingEquity = initialEnv.initialPaperEquity;
      this.dayStartEquity = initialEnv.initialPaperEquity;
      this.dayStartDate = getUtcDateString(now);
      this.config = {
        mode: initialEnv.mode,
        preset: initialEnv.initialPreset ?? '8Sleeve_Dual',
        riskProfile,
        riskPerTradePct,
        maxLeverage,
        slAtrMultiplier: 2.0,
        slMinDistancePct: 1.5,
        slMaxDistancePct: 12.0,
        tpRMultiple: 3.0,
        useTrailingAtrStop: false,
        trailingAtrMultiplier: 2.5,
        orderMode: initialEnv.initialOrderMode ?? 'POST_ONLY_LIMIT',
        postOnlyTimeoutSec: 20,
        postOnlyFallback: 'MARKET',
        chaseMaxAttempts: 4,
        chaseIntervalSec: 5,
        chaseMaxDriftBps: 25,
        twapSlices: 4,
        twapIntervalSec: 15,
        btcTimeframeOverride: '4H',
        maxDailyDrawdownPct: 10,
        disableDrawdownAutoFlatten: false,
        maxGrossLeverageCap: 6,
        utaMaxMmRatePct: 65,
        utaMaxBorrowUsdt: 0,
        autoDeleverageEnabled: true,
        delistingGuardHours: 48,
        maxEntrySpreadBps: 50,
        dailyDigestEnabled: false,
        botPaused: true,
        dailyDrawdownTripped: false,
        lastRebalanceAt: now,
        discordWebhookUrl: initialEnv.discordWebhookUrl,
        telegramEnabled: initialEnv.telegramEnabled,
        tradingSymbols: [...TRACKED_SYMBOLS],
        activeCustomStrategyId: null,
      };
      this.persistConfig();
    }
    this.marketData.ensureSymbolsLoaded(this.config.tradingSymbols);
  }

  public setActiveCustomStrategy(spec: StrategySpec | null): void {
    this.activeCompiledSpec = spec ? compileStrategySpec(spec) : null;
    if (spec?.spotCollateralOverlay?.enabled && this.executionService) {
      this.executionService.syncPaperSpotOverlayConfig(spec.spotCollateralOverlay);
      const persistedTs = this.executionService.getPersistedLastSpotRebalanceAt();
      if (persistedTs > 0 && this.lastSpotRebalanceAt === 0) {
        this.lastSpotRebalanceAt = persistedTs;
      }
    }
  }

  public getActiveCustomStrategy(): StrategySpec | null {
    return this.activeCompiledSpec?.spec ?? null;
  }

  public activateCustomStrategy(spec: StrategySpec): { notices: string[] } {
    const compiled = compileStrategySpec(spec);
    const { supportedSymbols, notices } = collectPhase2Notices(spec);
    if (supportedSymbols.length === 0) {
      throw new Error(
        `Strategy "${spec.name}" specifies no valid USDT perpetual symbols`
      );
    }

    const symbolsToLoad: TradingSymbol[] = [...supportedSymbols];
    if (
      spec.universe.benchmarkSymbol &&
      !symbolsToLoad.includes(spec.universe.benchmarkSymbol as TradingSymbol)
    ) {
      symbolsToLoad.push(spec.universe.benchmarkSymbol as TradingSymbol);
    }
    this.marketData.ensureSymbolsLoaded(symbolsToLoad, spec.universe.timeframe);

    const existingPositions = this.execRepo.getPositions((sym) => this.marketData.getPrice(sym));
    const isSameStrategyRefresh =
      this.config.preset === 'CUSTOM_STRATEGY' && this.config.activeCustomStrategyId === spec.id;
    if (this.config.mode !== 'PAPER' && existingPositions.length > 0 && !isSameStrategyRefresh) {
      throw new Error(
        `Close ${existingPositions.length} open ${this.config.mode} position(s) before switching to strategy "${spec.name}"`
      );
    }

    const preserveLivePositions =
      this.config.mode !== 'PAPER' && existingPositions.length > 0 && isSameStrategyRefresh;
    const effectiveSymbols = preserveLivePositions
      ? Array.from(new Set([...existingPositions.map((p) => p.symbol), ...supportedSymbols]))
      : supportedSymbols;

    const totalEq = this.getTotalEquity();
    const existingById = new Map(this.execRepo.getSleeves().map((s) => [s.id, s]));
    const customSleeves = buildSleevesForCustomStrategy(spec, totalEq, effectiveSymbols).map((tpl) => {
      if (!preserveLivePositions) return tpl;
      const prev = existingById.get(tpl.id);
      return prev ? { ...prev, timeframe: tpl.timeframe, customStrategyId: spec.id } : tpl;
    });

    // Keep exact spec risk parameters (1:1 parity with Strategy Lab; no silent clamping!)
    const effectiveSlMin = spec.risk.slMinPct;
    const effectiveSlMax = Math.max(effectiveSlMin + 0.1, spec.risk.slMaxPct);

    this.activeCompiledSpec = compiled;
    this.config = {
      ...this.config,
      preset: 'CUSTOM_STRATEGY',
      riskProfile: 'CUSTOM',
      activeCustomStrategyId: spec.id,
      tradingSymbols: effectiveSymbols,
      btcTimeframeOverride: spec.universe.timeframe,
      riskPerTradePct: spec.risk.riskPerTradePct,
      maxLeverage: spec.risk.maxLeverage,
      maxGrossLeverageCap: spec.risk.maxGrossLeverageCap,
      slAtrMultiplier: spec.risk.slAtrMultiplier,
      slMinDistancePct: effectiveSlMin,
      slMaxDistancePct: effectiveSlMax,
      tpRMultiple: spec.risk.tpRMultiple !== null ? spec.risk.tpRMultiple : 3.0,
      useTrailingAtrStop: spec.risk.trailingStop !== 'NONE',
      orderMode: spec.risk.orderMode,
      maxDailyDrawdownPct:
        spec.risk.maxDailyDrawdownPct ??
        (spec.spotCollateralOverlay?.enabled ? 40 : this.config.maxDailyDrawdownPct),
      disableDrawdownAutoFlatten:
        spec.risk.disableDrawdownAutoFlatten ?? Boolean(spec.spotCollateralOverlay?.enabled),
    };

    if (!preserveLivePositions) {
      this.execRepo.clearAllPositions();
    }
    this.execRepo.replaceSleeves(customSleeves);

    if (this.config.mode === 'PAPER' && spec.spotCollateralOverlay?.enabled && this.executionService) {
      this.executionService.initPaperSpotCollateral(totalEq, spec.spotCollateralOverlay);
      this.lastSpotRebalanceAt = Date.now();
    } else if (this.executionService) {
      this.executionService.clearPaperSpotCollateral();
    }

    this.refreshAllSleeveIndicators();
    this.persistConfig();

    if (spec.universe.symbolMode === 'DYNAMIC_TOP_N') {
      void this.refreshDynamicScannerUniverse(spec).catch((err) => {
        this.log(
          'WARN',
          'DynamicScanner',
          `Initial scanner refresh fallback: ${err instanceof Error ? err.message : 'unknown'}`
        );
      });
    }

    this.log(
      'INFO',
      'StrategyEngine',
      `Activated custom strategy "${spec.name}" (${spec.id}) on ${this.accountName}: ${customSleeves.length} sleeves @ ${spec.universe.timeframe}, sizing ${spec.risk.sizingMode}${
        spec.risk.sizingMode === 'FIXED_NOTIONAL_PCT' ? ` (${spec.risk.slotNotionalPct}%/slot)` : ` (${spec.risk.riskPerTradePct}% risk)`
      }, maxLev ${spec.risk.maxLeverage}x, margin ${spec.risk.marginMode}${
        spec.risk.maxHoldBars ? `, maxHold ${spec.risk.maxHoldBars} bars` : ''
      }${spec.spotCollateralOverlay?.enabled ? `, Spot BTC overlay (${spec.spotCollateralOverlay.rebalanceFreq})` : ''}`
    );
    for (const notice of notices) {
      this.log('WARN', 'StrategyEngine', notice);
    }
    this.recordStrategyAction({
      strategyId: spec.id,
      strategyName: spec.name,
      timeframe: spec.universe.timeframe,
      category: 'CONFIG',
      actionType: 'STRATEGY_ACTIVATED',
      outcome: 'EXECUTED',
      summary: `Activated "${spec.name}" (${spec.universe.symbolMode}, ${customSleeves.length} sleeves @ ${spec.universe.timeframe})`,
      scannedCount: supportedSymbols.length,
      passedCount: supportedSymbols.length,
      symbolsScanned: supportedSymbols,
      details: {
        symbolMode: spec.universe.symbolMode,
        sizingMode: spec.risk.sizingMode,
        maxLeverage: spec.risk.maxLeverage,
        marginMode: spec.risk.marginMode,
      },
    });

    this.onStateChanged?.();
    return { notices };
  }

  public getLastSpotRebalanceAt(): number {
    return this.lastSpotRebalanceAt;
  }

  public async provisionAccountForStrategy(
    spec: {
      id: string;
      name: string;
      risk: Pick<StrategySpec['risk'], 'marginMode'>;
      spotCollateralOverlay?: StrategySpec['spotCollateralOverlay'];
    },
    options?: { executeInitialSpotRebalance?: boolean }
  ): Promise<AccountProvisionResult> {
    const mode = this.config.mode;
    const accountId = this.getAccountId();
    const executedAt = Date.now();
    const steps: AccountProvisionStep[] = [];

    if (mode === 'PAPER') {
      if (spec.spotCollateralOverlay?.enabled && this.executionService) {
        if (!this.executionService.getPaperSpotOverlayState()) {
          this.executionService.initPaperSpotCollateral(
            this.getTotalEquity(),
            spec.spotCollateralOverlay
          );
          this.lastSpotRebalanceAt = Date.now();
        }
        steps.push({
          step: 'Paper Spot Collateral',
          status: 'SKIPPED',
          detail: `PAPER mode: kept virtual ${spec.spotCollateralOverlay.symbol} spot collateral simulation (${Math.round(spec.spotCollateralOverlay.targetWeight * 100)}% target); skipped Bybit API calls.`,
        });
      } else {
        steps.push({
          step: 'Bybit UTA Provisioning',
          status: 'SKIPPED',
          detail: 'PAPER mode active — skipped live exchange margin, position mode, and collateral API calls.',
        });
      }

      this.log(
        'INFO',
        'AccountProvision',
        `Provisioning skipped for "${spec.name}" on ${this.accountName} (PAPER mode)`,
        { accountId, mode, strategyId: spec.id, steps }
      );
      return {
        accountId,
        mode,
        strategyId: spec.id,
        strategyName: spec.name,
        executedAt,
        steps,
      };
    }

    const bybit = this.executionService?.getBybitClient();
    if (!bybit || !bybit.hasCredentials()) {
      steps.push({
        step: 'Bybit Credentials',
        status: 'ERROR',
        detail: `No Bybit API credentials configured on ${this.accountName} (${mode}).`,
      });
      this.log(
        'ERROR',
        'AccountProvision',
        `Cannot provision ${this.accountName} (${mode}) for "${spec.name}": missing Bybit API credentials`,
        { accountId, mode, strategyId: spec.id, steps }
      );
      return {
        accountId,
        mode,
        strategyId: spec.id,
        strategyName: spec.name,
        executedAt,
        steps,
      };
    }

    // 1. Set UTA margin mode
    const overlay = spec.spotCollateralOverlay;
    const targetMarginMode =
      overlay?.enabled || spec.risk.marginMode === 'CROSS'
        ? 'REGULAR_MARGIN'
        : 'ISOLATED_MARGIN';
    const marginRes = await bybit.setAccountMarginMode(targetMarginMode);
    steps.push({
      step: 'UTA Margin Mode',
      status: !marginRes.ok ? 'ERROR' : marginRes.skipped ? 'SKIPPED' : 'OK',
      detail: marginRes.message,
    });

    // 2. Set linear USDT position mode to One-Way (mode: 0)
    const posModeRes = await bybit.setPositionModeOneWay('USDT');
    steps.push({
      step: 'Position Mode (One-Way)',
      status: !posModeRes.ok ? 'ERROR' : posModeRes.skipped ? 'SKIPPED' : 'OK',
      detail: posModeRes.message,
    });

    // 3. Spot Collateral Overlay setup (collateral switch + balance check + optional immediate rebalance)
    if (overlay?.enabled) {
      const baseCoin = extractBaseCoinFromSymbol(overlay.symbol);
      const collatRes = await bybit.setCollateralSwitch(baseCoin, true);
      const btcCollateralRatio = Math.max(0.1, Math.min(1, 1 - (overlay.btcHaircutPct ?? 5.0) / 100));

      try {
        const wallet = await bybit.fetchWalletBalance(btcCollateralRatio);
        this.executionService.handlePrivateWallet(wallet);

        const coinEntry = wallet.coins?.find((c) => c.coin.toUpperCase() === baseCoin);
        // On Bybit Demo, if setCollateralSwitch returned an error but wallet reports collateralSwitch === true, treat as SKIPPED
        const effectiveCollatStatus: AccountProvisionStep['status'] =
          collatRes.ok
            ? collatRes.skipped
              ? 'SKIPPED'
              : 'OK'
            : coinEntry?.collateralSwitch === true
              ? 'SKIPPED'
              : 'ERROR';
        const effectiveCollatDetail =
          !collatRes.ok && coinEntry?.collateralSwitch === true
            ? `${baseCoin} collateral switch already ON in UTA wallet (${collatRes.message})`
            : collatRes.message;
        steps.push({
          step: `Collateral Switch (${baseCoin})`,
          status: effectiveCollatStatus,
          detail: effectiveCollatDetail,
        });

        const marketPrice = this.marketData.getPrice(overlay.symbol);
        const spotValueUsdt =
          coinEntry && coinEntry.usdValue > 0
            ? coinEntry.usdValue
            : baseCoin === 'BTC' && (wallet.btcSpotValueUsdt ?? 0) > 0
              ? (wallet.btcSpotValueUsdt ?? 0)
              : Math.max(0, coinEntry?.walletBalance ?? (baseCoin === 'BTC' ? (wallet.btcSpotQty ?? 0) : 0)) *
                (marketPrice > 0 ? marketPrice : 0);

        const totalEquity = wallet.totalEquityUsdt;
        const currentWeightPct =
          totalEquity > 0 ? Number(((spotValueUsdt / totalEquity) * 100).toFixed(1)) : 0;
        const targetWeightPct = Number((overlay.targetWeight * 100).toFixed(1));

        if (options?.executeInitialSpotRebalance === true) {
          const rebal = await this.executionService.rebalanceSpotCollateral(overlay);
          const nowTs = Date.now();
          this.lastSpotRebalanceAt = nowTs;
          if (typeof this.executionService.recordSpotRebalanceTimestamp === 'function') {
            this.executionService.recordSpotRebalanceTimestamp(nowTs, overlay);
          }
          steps.push({
            step: `Initial Spot ${baseCoin} Rebalance`,
            status: rebal.action === 'HOLD' ? 'SKIPPED' : 'OK',
            detail: `Current ${currentWeightPct}% vs target ${targetWeightPct}% (${overlay.symbol}) -> ${rebal.reason}`,
          });
        } else {
          const warnDetail = `Spot ${baseCoin} weight is ${currentWeightPct}% vs target ${targetWeightPct}% (${overlay.symbol}); initial rebalance skipped (not opted in).`;
          steps.push({
            step: `Initial Spot ${baseCoin} Rebalance`,
            status: 'WARN',
            detail: warnDetail,
          });
          this.log('WARN', 'AccountProvision', `[${this.accountName}] ${warnDetail}`);
        }
      } catch (err) {
        steps.push({
          step: `Collateral Switch (${baseCoin})`,
          status: !collatRes.ok ? 'ERROR' : collatRes.skipped ? 'SKIPPED' : 'OK',
          detail: collatRes.message,
        });
        const msg = err instanceof Error ? err.message : String(err);
        steps.push({
          step: `Initial Spot ${baseCoin} Rebalance`,
          status: 'ERROR',
          detail: `Failed to refresh wallet or rebalance ${overlay.symbol}: ${msg}`,
        });
      }
    }

    const hasError = steps.some((s) => s.status === 'ERROR');
    const hasWarn = steps.some((s) => s.status === 'WARN');
    const summaryLevel: SystemLogLevel = hasError ? 'ERROR' : hasWarn ? 'WARN' : 'INFO';
    const summaryCounts = steps.map((s) => `${s.step}=${s.status}`).join(' · ');

    this.log(
      summaryLevel,
      'AccountProvision',
      `Provisioned ${this.accountName} (${mode}) for "${spec.name}": ${summaryCounts}`,
      {
        accountId,
        mode,
        strategyId: spec.id,
        strategyName: spec.name,
        steps,
      }
    );
    this.onStateChanged?.();

    return {
      accountId,
      mode,
      strategyId: spec.id,
      strategyName: spec.name,
      executedAt,
      steps,
    };
  }

  public getDynamicTopCandidateOrder(): TradingSymbol[] {
    return [...this.dynamicTopCandidateOrder];
  }

  public async refreshDynamicScannerUniverse(spec: StrategySpec): Promise<TradingSymbol[]> {
    const topN = Math.max(1, Math.min(200, spec.universe.topN ?? 10));
    const candidates = await this.marketData.scanDynamicUniverse({
      topN,
      minDailyQuoteVolumeUsdt: spec.universe.minDailyQuoteVolumeUsdt ?? 10_000_000,
      minListingAgeDays: spec.universe.minListingAgeDays ?? 5,
      maxSpreadBps: spec.universe.maxSpreadBps ?? 10,
      excludeTradFi: spec.universe.excludeTradFi ?? true,
      rankBy: spec.universe.rankBy,
    });
    // Strictly cap eligible entry candidates to topN (e.g. Top 10 worst 24h losers)
    const topNCandidates = candidates.slice(0, topN);
    const topNSymbols = topNCandidates.map((c) => c.symbol);
    if (topNSymbols.length === 0) {
      this.log(
        'WARN',
        'DynamicScanner',
        `Scanned Bybit linear perps -> 0 eligible candidates passed filters (rankBy=${spec.universe.rankBy}); keeping ${this.config.tradingSymbols.length} existing tracked symbol(s)`
      );
      this.recordStrategyAction({
        strategyId: spec.id,
        strategyName: spec.name,
        timeframe: spec.universe.timeframe,
        category: 'SCAN',
        actionType: 'DYNAMIC_UNIVERSE_SCAN',
        outcome: 'SKIPPED',
        summary: `Scanned Bybit linear perps -> 0 passed filters (rankBy=${spec.universe.rankBy}); kept existing ${this.config.tradingSymbols.length} tracked symbol(s)`,
        scannedCount: candidates.length,
        passedCount: 0,
        symbolsScanned: [],
        details: {
          rankBy: spec.universe.rankBy,
          topN,
          minDailyQuoteVolumeUsdt: spec.universe.minDailyQuoteVolumeUsdt ?? 10_000_000,
          minListingAgeDays: spec.universe.minListingAgeDays ?? 5,
          maxSpreadBps: spec.universe.maxSpreadBps ?? 10,
        },
      });
      return this.config.tradingSymbols;
    }

    this.dynamicTopCandidateOrder = topNSymbols;
    this.dynamicCandidateIntervalMap.clear();
    for (const c of topNCandidates) {
      this.dynamicCandidateIntervalMap.set(c.symbol, c.fundingIntervalHour);
    }

    // Keep any currently open position symbols so active positions stay monitored until exit
    const openSymbols = this.execRepo
      .getPositions((sym) => this.marketData.getPrice(sym))
      .map((p) => p.symbol);
    const mergedSymbols = Array.from(new Set([...openSymbols, ...topNSymbols]));

    const benchmarkSym = (spec.universe.benchmarkSymbol || 'BTCUSDT') as TradingSymbol;
    const toHydrate = Array.from(new Set([...mergedSymbols, benchmarkSym]));
    const minBarsToFetch = Math.max(260, (spec.universe.minHistoryBars ?? 60) + 60);

    // Await genuine Bybit REST hydration for the strategy timeframe (e.g. '1D') & sync dynamic Public WS
    await this.marketData.hydrateSymbolsForTimeframe(toHydrate, spec.universe.timeframe, minBarsToFetch);
    this.marketData.syncPublicWsSubscriptions(toHydrate);

    const existingById = new Map(this.execRepo.getSleeves().map((s) => [s.id, s]));
    const totalEq = this.getTotalEquity();
    const fresh = buildSleevesForCustomStrategy(spec, totalEq, mergedSymbols).map((tpl) => {
      const prev = existingById.get(tpl.id);
      return prev ? { ...prev, timeframe: tpl.timeframe } : tpl;
    });
    this.execRepo.replaceSleeves(fresh);
    this.config = { ...this.config, tradingSymbols: mergedSymbols };
    this.persistConfig();
    this.log(
      'INFO',
      'DynamicScanner',
      `Scanned Bybit linear perps -> ${candidates.length} passed liquidity/age/spread -> capped to top ${topNSymbols.length} (rankBy=${spec.universe.rankBy}, tracking ${mergedSymbols.length} total incl. open positions)`
    );

    const topNSet = new Set(topNSymbols);
    const scannedCoins: ScannedCoinItem[] = candidates.slice(0, Math.max(topN, 30)).map((c, idx) => {
      const fSnap = this.marketData.getFundingSnapshot(c.symbol);
      return {
        symbol: c.symbol,
        rank: idx + 1,
        price: c.lastPrice,
        ret24hPct: Number(c.price24hPct.toFixed(2)),
        turnover24hUsdt: Math.round(c.turnover24h),
        spreadBps: Number(c.spreadBps.toFixed(2)),
        funding24hPct: fSnap ? Number((fSnap.sumFunding24h * 100).toFixed(4)) : null,
        fundingIntervalHour: c.fundingIntervalHour,
        listingAgeDays: c.listingAgeDays,
        decision: topNSet.has(c.symbol) ? 'SELECTED_TOP_N' : 'PASSED_BELOW_CUTOFF',
        reason: topNSet.has(c.symbol)
          ? `Ranked #${idx + 1} (${spec.universe.rankBy}) — selected into Top-${topN}`
          : `Passed liquidity/age/spread filters (rank #${idx + 1}, outside Top-${topN})`,
      };
    });
    this.recordStrategyAction({
      strategyId: spec.id,
      strategyName: spec.name,
      timeframe: spec.universe.timeframe,
      category: 'SCAN',
      actionType: 'DYNAMIC_UNIVERSE_SCAN',
      outcome: 'SCANNED',
      summary: `Scanned Bybit linear perps (${candidates.length} passed filters) -> selected Top-${topNSymbols.length} by ${spec.universe.rankBy}: ${topNSymbols.slice(0, 6).join(', ')}${topNSymbols.length > 6 ? ` +${topNSymbols.length - 6} more` : ''}`,
      scannedCount: candidates.length,
      passedCount: topNSymbols.length,
      symbolsScanned: candidates.slice(0, 80).map((c) => c.symbol),
      scannedCoins,
      details: {
        rankBy: spec.universe.rankBy,
        topN,
        minDailyQuoteVolumeUsdt: spec.universe.minDailyQuoteVolumeUsdt ?? 10_000_000,
        minListingAgeDays: spec.universe.minListingAgeDays ?? 5,
        maxSpreadBps: spec.universe.maxSpreadBps ?? 10,
        trackedWithOpenCount: mergedSymbols.length,
      },
    });
    this.onStateChanged?.();
    return mergedSymbols;
  }

  public deactivateCustomStrategy(fallbackPreset: PresetName = '8Sleeve_Dual'): void {
    const prevId = this.config.activeCustomStrategyId;
    if (this.config.preset === 'CUSTOM_STRATEGY' || prevId !== null) {
      if (this.config.mode !== 'PAPER') {
        const openPositions = this.execRepo.getPositions((sym) => this.marketData.getPrice(sym));
        if (openPositions.length > 0) {
          throw new Error(
            `Close ${openPositions.length} open ${this.config.mode} position(s) before deactivating strategy "${prevId ?? 'custom'}"`
          );
        }
      }
      this.activeCompiledSpec = null;
      this.executionService?.clearPaperSpotCollateral();
      const totalEq = this.getTotalEquity();
      const restoredPreset = fallbackPreset === 'CUSTOM_STRATEGY' ? '8Sleeve_Dual' : fallbackPreset;
      const validSymbols = this.config.tradingSymbols.filter(
        (s) => SymbolSchema.safeParse(s).success
      );
      const restoredSymbols =
        validSymbols.length > 0 ? validSymbols.slice(0, 12) : [...TRACKED_SYMBOLS];
      const newSleeves = buildSleevesForPreset(
        restoredPreset,
        totalEq,
        this.config.btcTimeframeOverride,
        restoredSymbols
      );
      this.config = {
        ...this.config,
        preset: restoredPreset,
        activeCustomStrategyId: null,
        tradingSymbols: restoredSymbols,
      };
      this.execRepo.clearAllPositions();
      this.execRepo.replaceSleeves(newSleeves);
      this.refreshAllSleeveIndicators();
      this.persistConfig();
      this.log(
        'INFO',
        'StrategyEngine',
        `Deactivated custom strategy "${prevId ?? 'unknown'}" and restored built-in preset ${restoredPreset}`
      );
      this.recordStrategyAction({
        strategyId: null,
        strategyName: restoredPreset,
        category: 'CONFIG',
        actionType: 'STRATEGY_DEACTIVATED',
        outcome: 'EXECUTED',
        summary: `Deactivated custom strategy "${prevId ?? 'unknown'}" and restored ${restoredPreset}`,
        symbolsScanned: restoredSymbols,
      });
      this.onStateChanged?.();
    }
  }

  public getAccountId(): string {
    return this.initialEnv.accountId ?? this.portfolioRepo.getAccountId();
  }

  public getAccountName(): string {
    return this.accountName;
  }

  public setAccountName(name: string): void {
    this.accountName = name;
    this.portfolioRepo.setAccountName(name);
    this.execRepo.setAccountName(name);
  }

  public getDayStartEquity(): number {
    return this.dayStartEquity;
  }

  public getStartingEquity(): number {
    return this.startingEquity;
  }

  public syncAccountMode(mode: TradingMode): void {
    if (this.config.mode !== mode) {
      this.config = { ...this.config, mode };
      this.persistConfig();
    }
  }

  private assertNotBoundToUtaForResume(): void {
    if (isAccountBoundToUta(this.getAccountId())) {
      throw new Error(
        `Account "${this.accountName}" is bound to the isolated UTA 7-Engine Portfolio. Unbind it before resuming the preset strategy (${this.config.preset}).`
      );
    }
  }

  public setPaused(paused: boolean): BotConfig {
    if (!paused) {
      this.assertNotBoundToUtaForResume();
    }
    this.config = { ...this.config, botPaused: paused };
    this.persistConfig();
    this.log(
      'RISK',
      'AccountControl',
      `${paused ? 'Paused' : 'Resumed'} automated strategy execution for ${this.accountName}`
    );
    this.recordStrategyAction({
      category: 'CONFIG',
      actionType: paused ? 'BOT_PAUSED' : 'BOT_RESUMED',
      outcome: 'EXECUTED',
      summary: `${paused ? 'Paused' : 'Resumed'} automated strategy execution`,
    });
    if (!paused && this.activeCompiledSpec?.spec.universe.symbolMode === 'DYNAMIC_TOP_N') {
      const dynamicSpec = this.activeCompiledSpec.spec;
      void this.refreshDynamicScannerUniverse(dynamicSpec).catch((err) => {
        const msg = err instanceof Error ? err.message : 'unknown';
        this.log('WARN', 'DynamicScanner', `Scanner refresh on resume failed: ${msg}`);
        this.recordStrategyAction({
          strategyId: dynamicSpec.id,
          strategyName: dynamicSpec.name,
          timeframe: dynamicSpec.universe.timeframe,
          category: 'SCAN',
          actionType: 'DYNAMIC_UNIVERSE_SCAN',
          outcome: 'FAILED',
          summary: `Dynamic scanner on resume failed: ${msg}`,
          details: { rankBy: dynamicSpec.universe.rankBy, topN: dynamicSpec.universe.topN ?? 10 },
        });
      });
    }
    this.onStateChanged?.();
    return this.getConfig();
  }

  public updateInitialPaperEquity(nextEquity: number): void {
    this.startingEquity = nextEquity;
    if (this.config.mode === 'PAPER' && this.execRepo.getTradeCount() === 0) {
      this.dayStartEquity = nextEquity;
      const sleeves = this.execRepo.getSleeves();
      if (sleeves.length > 0) {
        const perSleeve = Number((nextEquity / sleeves.length).toFixed(2));
        for (const s of sleeves) {
          this.execRepo.updateSleeve({ ...s, allocatedEquity: perSleeve });
        }
      }
    }
    this.persistConfig();
  }

  public syncLiveEquityBaseline(
    liveEquityUsdt: number,
    hadPriorLiveWalletSnapshot: boolean
  ): boolean {
    const decision = shouldSyncLiveEquityBaseline({
      mode: this.config.mode,
      liveEquityUsdt,
      initialPaperEquity: this.initialEnv.initialPaperEquity,
      startingEquity: this.startingEquity,
      dayStartEquity: this.dayStartEquity,
      tradeCount: this.execRepo.getTradeCount(),
      hadPriorLiveWalletSnapshot,
    });

    if (
      !decision.syncStartingEquity &&
      !decision.syncDayStartEquity &&
      !decision.syncSleeveAllocations
    ) {
      return false;
    }

    if (decision.syncStartingEquity) {
      this.startingEquity = Number(liveEquityUsdt.toFixed(2));
    }
    if (decision.syncDayStartEquity) {
      this.dayStartEquity = Number(liveEquityUsdt.toFixed(2));
      this.dayStartDate = getUtcDateString(Date.now());
    }
    if (decision.syncSleeveAllocations) {
      const sleeves = this.execRepo.getSleeves();
      if (sleeves.length > 0) {
        const perSleeve = Number((liveEquityUsdt / sleeves.length).toFixed(2));
        for (const s of sleeves) {
          this.execRepo.updateSleeve({ ...s, allocatedEquity: perSleeve });
        }
      }
    }
    this.persistConfig();
    return true;
  }

  private hasCredentialsConfigured(): boolean {
    return typeof this.initialEnv.hasBybitCredentials === 'function'
      ? this.initialEnv.hasBybitCredentials()
      : this.initialEnv.hasBybitCredentials;
  }

  public attachAgentDeskSummary(
    getter: () => { agentRuns: AgentRun[]; pendingProposalCount: number }
  ): void {
    this.getAgentDeskSummary = getter;
  }

  public attachExecutionService(
    executionService: ExecutionService,
    hooks: {
      onStateChanged: () => void;
      onLogAppended: (log: SystemLog) => void;
      onActionAppended?: (action: StrategyActionRecord) => void;
    }
  ): void {
    this.executionService = executionService;
    this.onStateChanged = hooks.onStateChanged;
    this.onLogAppended = hooks.onLogAppended;
    this.onActionAppended = hooks.onActionAppended;
    if (typeof executionService.setActionRecorder === 'function') {
      executionService.setActionRecorder((evt) => {
        this.recordStrategyAction(evt);
      });
    }
    const persistedTs =
      typeof executionService.getPersistedLastSpotRebalanceAt === 'function'
        ? executionService.getPersistedLastSpotRebalanceAt()
        : 0;
    if (persistedTs > 0) {
      this.lastSpotRebalanceAt = persistedTs;
    }
    if (typeof executionService.setReentryLockoutResolver === 'function') {
      executionService.setReentryLockoutResolver(
        () => this.activeCompiledSpec?.spec.rules.filters.reentryLockoutAfterStop !== false
      );
    }
    if (typeof executionService.setDefaultTpOrderTypeResolver === 'function') {
      executionService.setDefaultTpOrderTypeResolver(() => {
        const spec = this.activeCompiledSpec?.spec;
        if (
          spec &&
          spec.risk.tpRMultiple !== null &&
          (spec.risk.sizingMode === 'FIXED_NOTIONAL_PCT' || spec.risk.marginMode === 'CROSS')
        ) {
          return 'Limit';
        }
        return 'Market';
      });
    }
    if (typeof executionService.setDefaultMarginModeResolver === 'function') {
      executionService.setDefaultMarginModeResolver(
        () => this.activeCompiledSpec?.spec.risk.marginMode ?? 'ISOLATED'
      );
    }
  }

  public recordStrategyAction(
    input: Omit<RecordStrategyActionInput, 'strategyId' | 'strategyName' | 'timeframe'> & {
      strategyId?: string | null;
      strategyName?: string;
      timeframe?: string | null;
    }
  ): StrategyActionRecord {
    const activeSpec = this.activeCompiledSpec?.spec ?? null;
    const strategyId =
      input.strategyId !== undefined
        ? input.strategyId
        : (activeSpec?.id ?? this.config.activeCustomStrategyId ?? null);
    const strategyName = input.strategyName ?? activeSpec?.name ?? this.config.preset;
    const timeframe =
      input.timeframe !== undefined ? input.timeframe : this.getPrimaryTimeframe();
    try {
      const record = this.portfolioRepo.recordStrategyAction({
        ...input,
        strategyId,
        strategyName,
        timeframe,
      });
      this.onActionAppended?.(record);
      return record;
    } catch (err) {
      const now = Date.now();
      const fn = this.recordStrategyAction as unknown as { _lastWarnAt?: number };
      if (!fn._lastWarnAt || now - fn._lastWarnAt >= 30_000) {
        fn._lastWarnAt = now;
        console.warn(
          `[PortfolioService] recordStrategyAction failed (${input.actionType}): ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
      const scannedCoins = (input.scannedCoins ?? []).slice(0, 120);
      const symbolsScanned =
        input.symbolsScanned && input.symbolsScanned.length > 0
          ? Array.from(new Set(input.symbolsScanned)).slice(0, 200)
          : Array.from(new Set(scannedCoins.map((c) => c.symbol))).slice(0, 200);
      return {
        id: --this.fallbackActionId,
        accountId: this.initialEnv.accountId ?? 'default',
        accountName: this.accountName,
        timestamp: input.timestamp ?? now,
        strategyId,
        strategyName,
        timeframe,
        category: input.category,
        actionType: input.actionType,
        outcome: input.outcome,
        symbol: input.symbol ?? null,
        side: input.side ?? null,
        summary: input.summary,
        scannedCount: Math.max(0, Math.floor(input.scannedCount ?? symbolsScanned.length)),
        passedCount: Math.max(0, Math.floor(input.passedCount ?? 0)),
        symbolsScanned,
        scannedCoins,
        details: input.details ?? null,
        barCloseTime: input.barCloseTime ?? null,
      };
    }
  }

  public async runStrategyScanSnapshot(): Promise<StrategyActionRecord> {
    const preview = await this.previewNextRebalance();
    const scannedCoins: ScannedCoinItem[] = preview.candidates.map((c) => ({
      symbol: c.symbol,
      rank: c.rank,
      price: c.lastPrice,
      ret24hPct: c.ret24hPct,
      turnover24hUsdt: c.turnover24hUsdt,
      spreadBps: c.spreadBps,
      funding24hPct: c.sumFunding24hPct,
      fundingIntervalHour: c.fundingIntervalHour,
      decision: c.status,
      reason: c.detail,
    }));
    const wouldEnterCount = preview.candidates.filter((c) => c.status === 'WOULD_ENTER').length;
    const topPreviewSyms = preview.candidates.slice(0, 6).map((c) => c.symbol);
    const summary = `Scanned ${preview.candidates.length} coin(s) · ${wouldEnterCount} eligible entry · ${preview.exits.length} projected exit(s) · ${preview.benchmarkSymbol} gate ${preview.benchmarkGatePassed ? 'PASS' : 'BLOCKED'}${topPreviewSyms.length > 0 ? ` (${topPreviewSyms.join(', ')})` : ''}`;

    return this.recordStrategyAction({
      strategyId: this.activeCompiledSpec?.spec.id ?? this.config.activeCustomStrategyId ?? null,
      strategyName: preview.strategyName,
      timeframe: preview.timeframe,
      category: 'SCAN',
      actionType: 'LIVE_SCAN_SNAPSHOT',
      outcome: 'SCANNED',
      summary,
      scannedCount: preview.candidates.length,
      passedCount: wouldEnterCount,
      symbolsScanned: preview.candidates.map((c) => c.symbol),
      scannedCoins,
      details: {
        benchmarkSymbol: preview.benchmarkSymbol,
        benchmarkRet24hPct: preview.benchmarkRet24hPct,
        benchmarkGatePassed: preview.benchmarkGatePassed,
        openPositionsCount: preview.openPositionsCount,
        projectedExitsCount: preview.projectedExitsCount,
        maxConcurrentPositions: preview.maxConcurrentPositions,
        availableSlotsAfterExits: preview.availableSlotsAfterExits,
        nextCloseAt: preview.nextCloseAt,
      },
    });
  }

  public getConfig(): BotConfig {
    return { ...this.config };
  }

  public log(
    level: SystemLogLevel,
    component: string,
    message: string,
    meta?: Record<string, unknown>
  ): SystemLog {
    const entry = this.portfolioRepo.appendLog(level, component, message, meta);
    const structured = JSON.stringify({
      ts: new Date(entry.timestamp).toISOString(),
      level,
      component,
      msg: message,
      ...(meta ?? {}),
    });
    if (level === 'ERROR') {
      console.error(structured);
    } else {
      console.log(structured);
    }
    this.onLogAppended?.(entry);
    return entry;
  }

  private persistConfig(): void {
    this.portfolioRepo.saveConfig(
      this.config,
      this.dayStartEquity,
      this.dayStartDate,
      this.startingEquity
    );
  }

  public getTotalEquity(): number {
    if (this.config.mode !== 'PAPER') {
      const wallet = this.execRepo.getWalletSnapshot();
      if (wallet && wallet.source === 'BYBIT_UNIFIED' && wallet.totalEquityUsdt > 0) {
        return wallet.totalEquityUsdt;
      }
    } else {
      const paperOverlayEq =
        typeof this.executionService?.getPaperSpotOverlayEquityUsdt === 'function'
          ? this.executionService.getPaperSpotOverlayEquityUsdt()
          : null;
      if (paperOverlayEq !== null && paperOverlayEq !== undefined && paperOverlayEq > 0) {
        return paperOverlayEq;
      }
    }
    const sleeves = this.execRepo.getSleeves();
    const positions = this.execRepo.getPositions((sym) => this.marketData.getPrice(sym));
    const allocatedSum = sleeves.reduce((sum, s) => sum + s.allocatedEquity, 0);
    const unrealizedSum = positions.reduce((sum, p) => sum + p.unrealizedPnl, 0);
    if (allocatedSum === 0) {
      return this.startingEquity;
    }
    return Number((allocatedSum + unrealizedSum).toFixed(2));
  }

  /**
   * Initializes sleeves on first run and executes a strictly closed-candle historical warmup replay
   * in PAPER mode so the SQLite ledger immediately reflects authentic Engine A & Engine B trades,
   * equity snapshots, and live open positions without look-ahead bias.
   */
  public async initializePortfolio(): Promise<void> {
    this.marketData.ensureSymbolsLoaded(this.config.tradingSymbols);
    let sleeves = this.execRepo.getSleeves();
    if (sleeves.length === 0) {
      sleeves = buildSleevesForPreset(
        this.config.preset,
        this.startingEquity,
        this.config.btcTimeframeOverride,
        this.config.tradingSymbols
      );
      this.execRepo.replaceSleeves(sleeves);
    }

    // If no historical trades exist yet and we are in PAPER mode, replay closed candles bar-by-bar
    if (this.config.mode === 'PAPER' && this.execRepo.getTradeCount() === 0) {
      await this.runClosedCandleWarmupReplay();
    } else {
      this.refreshAllSleeveIndicators();
      // Backfill an authentic 8H funding checkpoint on upgraded PAPER DBs that predate migration v2
      if (this.config.mode === 'PAPER' && this.execRepo.getFundingEvents(1).length === 0) {
        this.recordSimulatedFundingSettlement(Date.now() - 4 * 3600 * 1000);
      }
    }

    await this.executionService.reconcileWithExchange();
    this.recordEquitySnapshot();
    this.startMonthlyRebalanceMonitor();

    // Only run startup scans / seed initial activity when this account's strategy bot is enabled.
    if (!this.config.botPaused) {
      try {
        let ranDynamicScan = false;
        if (this.activeCompiledSpec?.spec.universe.symbolMode === 'DYNAMIC_TOP_N') {
          const dynamicSpec = this.activeCompiledSpec.spec;
          try {
            await this.refreshDynamicScannerUniverse(dynamicSpec);
            ranDynamicScan = true;
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'unknown';
            this.log('WARN', 'DynamicScanner', `Startup scanner refresh failed: ${msg}`);
            this.recordStrategyAction({
              strategyId: dynamicSpec.id,
              strategyName: dynamicSpec.name,
              timeframe: dynamicSpec.universe.timeframe,
              category: 'SCAN',
              actionType: 'DYNAMIC_UNIVERSE_SCAN',
              outcome: 'FAILED',
              summary: `Startup dynamic scanner failed: ${msg}`,
              details: { rankBy: dynamicSpec.universe.rankBy, topN: dynamicSpec.universe.topN ?? 10 },
            });
          }
        }

        const existingStats = this.portfolioRepo.getStrategyActionStats();
        if (!ranDynamicScan && existingStats.totalEvents === 0) {
          const currentSleeves = this.execRepo.getSleeves();
          const uniqueSyms = Array.from(new Set(currentSleeves.map((s) => s.symbol)));
          const scannedCoins: ScannedCoinItem[] = uniqueSyms.map((sym, idx) => {
            const t = this.marketData.getTickers()[sym];
            const ob = this.marketData.getOrderbook(sym);
            const sleeveForSym = currentSleeves.find((s) => s.symbol === sym);
            const posForSym = this.execRepo
              .getPositions((s) => this.marketData.getPrice(s))
              .find((p) => p.symbol === sym);
            return {
              symbol: sym,
              rank: idx + 1,
              price: t?.price ?? this.marketData.getPrice(sym),
              ret24hPct: t ? Number(t.change24hPct.toFixed(2)) : null,
              spreadBps: Number((ob?.spreadBps ?? 0).toFixed(2)),
              signal:
                sleeveForSym && sleeveForSym.rawSignal > 0
                  ? 'LONG'
                  : sleeveForSym && sleeveForSym.rawSignal < 0
                    ? 'SHORT'
                    : 'FLAT',
              decision: posForSym ? 'OPEN_POSITION' : 'MONITORING',
              reason: posForSym
                ? `Active ${posForSym.side} position @ ${posForSym.entryPrice}`
                : 'Synced & monitoring for next confirmed bar close',
            };
          });
          this.recordStrategyAction({
            category: 'SCAN',
            actionType: 'INITIAL_UNIVERSE_SYNC',
            outcome: 'SCANNED',
            summary: `Initialized ${this.activeCompiledSpec?.spec.name ?? this.config.preset} tracking ${uniqueSyms.length} coin(s): ${uniqueSyms.slice(0, 6).join(', ')}${uniqueSyms.length > 6 ? ` +${uniqueSyms.length - 6} more` : ''}`,
            scannedCount: uniqueSyms.length,
            passedCount: uniqueSyms.length,
            symbolsScanned: uniqueSyms,
            scannedCoins,
            details: { mode: this.config.mode, sleeveCount: currentSleeves.length },
          });
        }
      } catch {
        // Non-fatal during bootstrap
      }
    }
  }

  private recordSimulatedFundingSettlement(timestamp: number): void {
    const openPositions = this.execRepo.getPositions((sym) => this.marketData.getPrice(sym));
    if (openPositions.length === 0) return;

    const bySymbol = new Map<TradingSymbol, typeof openPositions>();
    for (const p of openPositions) {
      const list = bySymbol.get(p.symbol) ?? [];
      list.push(p);
      bySymbol.set(p.symbol, list);
    }

    const baseRate = 0.0001; // Standard Bybit 8h baseline funding rate (0.01%)
    for (const [symbol, list] of bySymbol.entries()) {
      const totalNotional = list.reduce((sum, p) => sum + p.notionalUsdt, 0);
      const netSignedQty = list.reduce((sum, p) => sum + (p.side === 'LONG' ? p.qty : -p.qty), 0);
      const side = netSignedQty >= 0 ? 'LONG' : 'SHORT';
      // Longs pay positive funding, shorts receive it
      const signedFee = Number(
        ((side === 'LONG' ? -1 : 1) * totalNotional * baseRate).toFixed(4)
      );
      const allocations = allocateFundingAcrossSleeves(list, signedFee);
      this.execRepo.recordFundingEvent({
        id: crypto.randomUUID(),
        execId: `paper-fund-${symbol}-${Math.floor(timestamp / 1000)}`,
        symbol,
        side,
        positionQty: Number(Math.abs(netSignedQty).toFixed(4)),
        fundingRate: baseRate,
        feeUsdt: signedFee,
        allocatedSleeves: allocations,
        timestamp,
      });
    }
  }

  private async runClosedCandleWarmupReplay(): Promise<void> {
    const sleeves = this.execRepo.getSleeves();
    const seriesBySleeve = new Map<
      string,
      { candles: Candle[]; indicators: ReturnType<typeof computeSeriesIndicators> }
    >();

    for (const s of sleeves) {
      const candles = this.marketData.getCandles(s.symbol, s.timeframe, 260).filter((c) => c.confirmed);
      const indicators = computeSeriesIndicators(candles);
      seriesBySleeve.set(s.id, { candles, indicators });
    }

    // Replay the most recent 60 confirmed closed bars strictly chronologically (zero look-ahead)
    const replayBars = 60;
    let peakEquity = this.startingEquity;

    for (let step = replayBars; step >= 1; step -= 1) {
      let stepTimestamp = Date.now() - step * 4 * 3600 * 1000;

      for (const sleeveRef of this.execRepo.getSleeves()) {
        const data = seriesBySleeve.get(sleeveRef.id);
        if (!data || data.candles.length <= step) continue;

        const idx = data.candles.length - step;
        const closedCandle = data.candles[idx];
        const snap = data.indicators[idx];
        if (!closedCandle || !snap) continue;
        stepTimestamp = closedCandle.closeTime;

        // 1. Check intra-bar SL/TP on existing open position first
        const existingPos = this.execRepo.getPositionBySleeveId(sleeveRef.id);
        if (existingPos) {
          const hitSl =
            existingPos.side === 'LONG'
              ? closedCandle.low <= existingPos.stopLoss
              : closedCandle.high >= existingPos.stopLoss;
          const hitTp =
            existingPos.takeProfit !== null &&
            (existingPos.side === 'LONG'
              ? closedCandle.high >= existingPos.takeProfit
              : closedCandle.low <= existingPos.takeProfit);

          if (hitSl) {
            await this.executionService.closeSleevePosition({
              position: existingPos,
              exitPrice: existingPos.stopLoss,
              reason: 'STOP_LOSS',
              timestamp: closedCandle.closeTime,
              isReplay: true,
            });
          } else if (hitTp && existingPos.takeProfit !== null) {
            await this.executionService.closeSleevePosition({
              position: existingPos,
              exitPrice: existingPos.takeProfit,
              reason: 'TAKE_PROFIT',
              timestamp: closedCandle.closeTime,
              isReplay: true,
            });
          }
        }

        // 2. Evaluate closed-candle signal and execute at next bar open (or current close on last bar)
        const latestSleeve = this.execRepo.getSleeveById(sleeveRef.id);
        if (!latestSleeve) continue;
        const posAfterStops = this.execRepo.getPositionBySleeveId(latestSleeve.id);
        const decision = evaluateSleeveSignal(
          latestSleeve.engine,
          snap,
          posAfterStops?.side ?? null,
          latestSleeve.lockoutDirection
        );

        const nextOpenPrice = data.candles[idx + 1]?.open ?? closedCandle.close;

        this.execRepo.updateSleeve({
          ...latestSleeve,
          rawSignal: decision.rawSignal,
          lockoutDirection: decision.nextLockoutDirection,
          lockoutReason: decision.nextLockoutDirection ? latestSleeve.lockoutReason : null,
          ema20: snap.ema20,
          atr14: snap.atr14,
          keltnerUpper: snap.keltnerUpper,
          keltnerLower: snap.keltnerLower,
          supertrendValue: snap.supertrendValue,
          supertrendDir: snap.supertrendDir,
          ema200: snap.ema200,
          lastEvaluatedCloseTime: closedCandle.closeTime,
        });

        if (decision.action === 'EXIT_TO_FLAT' && posAfterStops) {
          await this.executionService.closeSleevePosition({
            position: posAfterStops,
            exitPrice: nextOpenPrice,
            reason: 'SIGNAL_EXIT',
            timestamp: closedCandle.closeTime,
            isReplay: true,
          });
        } else if (
          (decision.action === 'OPEN_LONG' || decision.action === 'OPEN_SHORT') &&
          !posAfterStops &&
          snap.atr14 !== null
        ) {
          const refreshed = this.execRepo.getSleeveById(latestSleeve.id);
          if (refreshed) {
            await this.executionService.openSleevePosition({
              sleeve: refreshed,
              side: decision.action === 'OPEN_LONG' ? 'LONG' : 'SHORT',
              entryPrice: nextOpenPrice,
              atr14: snap.atr14,
              timestamp: closedCandle.closeTime,
              isReplay: true,
            });
          }
        }
      }

      // Snapshot equity at this closed bar
      const currentSleeves = this.execRepo.getSleeves();
      const allocated = currentSleeves.reduce((a, s) => a + s.allocatedEquity, 0);
      const realized = currentSleeves.reduce((a, s) => a + s.realizedPnl, 0);
      const openPos = this.execRepo.getPositions((sym) => {
        const d = seriesBySleeve.get(`${sym}_KELTNER`);
        const c = d ? d.candles[Math.max(0, d.candles.length - step)] : undefined;
        return c ? c.close : this.marketData.getPrice(sym);
      });
      const unrealized = openPos.reduce((a, p) => a + p.unrealizedPnl, 0);
      const totalEq = Number((allocated + unrealized).toFixed(2));
      peakEquity = Math.max(peakEquity, totalEq);
      const ddPct = peakEquity > 0 ? Number((((peakEquity - totalEq) / peakEquity) * 100).toFixed(2)) : 0;
      const grossNotional = openPos.reduce((a, p) => a + p.notionalUsdt, 0);
      const grossLev = totalEq > 0 ? Number((grossNotional / totalEq).toFixed(2)) : 0;

      if (step % 2 === 0 && step <= 24) {
        this.recordSimulatedFundingSettlement(stepTimestamp);
      }

      this.portfolioRepo.insertEquitySnapshot({
        timestamp: stepTimestamp,
        totalEquity: totalEq,
        unrealizedPnl: Number(unrealized.toFixed(2)),
        realizedPnl: Number(realized.toFixed(2)),
        grossLeverage: grossLev,
        drawdownPct: ddPct,
      });
    }

    // Set day-start equity near recent 24h equity so Daily PnL reflects today's live session
    const history = this.portfolioRepo.getEquityHistory(30);
    const sixBarsAgo = history.at(-6);
    if (sixBarsAgo) {
      this.dayStartEquity = sixBarsAgo.totalEquity;
      this.dayStartDate = getUtcDateString(Date.now());
      this.persistConfig();
    }

    this.log(
      'INFO',
      'StrategyEngine',
      `Closed-candle warmup completed (${this.execRepo.getTradeCount()} historical strategy trades, ${this.execRepo.getPositions().length} active positions)`
    );
  }

  private getBarsSinceLastStop(sleeveId: string, timeframe: Timeframe, nowCloseTime: number): number | null {
    const recent = this.execRepo.getTrades({ limit: 80 });
    const lastStop = recent.find((t) => t.sleeveId === sleeveId && t.exitReason === 'STOP_LOSS');
    if (!lastStop) return null;
    const elapsedMs = Math.max(0, nowCloseTime - lastStop.closedAt);
    return Math.floor(elapsedMs / timeframeToMs(timeframe));
  }

  public refreshAllSleeveIndicators(): void {
    const sleeves = this.execRepo.getSleeves();
    for (const s of sleeves) {
      const candles = this.marketData.getCandles(s.symbol, s.timeframe, 280);
      const series = computeSeriesIndicators(candles);
      const latest = series.at(-1);
      if (!latest) continue;

      let rawSignal =
        s.engine === 'KELTNER_BREAKOUT'
          ? latest.rawSignalA
          : s.engine === 'DONCHIAN_SUPERTREND'
            ? (latest.rawSignalC ?? 0)
            : latest.rawSignalB;

      if (s.engine === 'CUSTOM_SPEC' && this.activeCompiledSpec) {
        const spec = this.activeCompiledSpec.spec;
        const benchmarkSym = SymbolSchema.safeParse(spec.universe.benchmarkSymbol).success
          ? (spec.universe.benchmarkSymbol as TradingSymbol)
          : 'BTCUSDT';
        const benchmarkCandles = this.marketData.getCandles(benchmarkSym, s.timeframe, 280);
        const evalRes = evaluateCustomStrategySpec({
          spec: this.activeCompiledSpec,
          candles,
          benchmarkCandles,
          currentSide: s.currentSide,
          lockoutDirection: s.lockoutDirection,
        });
        rawSignal = evalRes.rawSignal;
      }

      this.execRepo.updateSleeve({
        ...s,
        ema20: latest.ema20,
        atr14: latest.atr14,
        keltnerUpper: latest.keltnerUpper,
        keltnerLower: latest.keltnerLower,
        supertrendValue:
          s.engine === 'DONCHIAN_SUPERTREND'
            ? (latest.supertrend34Value ?? latest.supertrendValue)
            : latest.supertrendValue,
        supertrendDir:
          s.engine === 'DONCHIAN_SUPERTREND'
            ? (latest.supertrend34Dir ?? latest.supertrendDir)
            : latest.supertrendDir,
        ema200: latest.ema200,
        rawSignal,
      });
    }
  }

  /**
   * Executes an atomic cross-sectional rebalance cycle on benchmark bar close (e.g. 00:00 UTC 1D):
   * 1) Scan & hydrate real timeframe candles for open positions + Top-N candidates
   * 2) Refresh trailing-24h funding snapshots (+ settle Paper funding & borrow interest)
   * 3) Process ALL exits first (FUNDING_EXIT, TIME_STOP, SIGNAL_EXIT) to free slots/margin
   * 4) Execute persistent Spot BTC collateral rebalance if due
   * 5) Evaluate & enter ONLY Top-N ranked candidates worst-loser-first up to maxConcurrentPositions
   */
  public async runDynamicCrossSectionalRebalanceBatch(benchmarkCandle: Candle): Promise<{
    exitsExecuted: number;
    entriesExecuted: number;
    topCandidates: TradingSymbol[];
  }> {
    const compiled = this.activeCompiledSpec;
    if (
      !compiled ||
      compiled.spec.universe.symbolMode !== 'DYNAMIC_TOP_N' ||
      this.config.botPaused ||
      isAccountBoundToUta(this.getAccountId())
    ) {
      return { exitsExecuted: 0, entriesExecuted: 0, topCandidates: [] };
    }
    if (this.lastDynamicBatchCloseTime === benchmarkCandle.closeTime) {
      return {
        exitsExecuted: 0,
        entriesExecuted: 0,
        topCandidates: [...this.dynamicTopCandidateOrder],
      };
    }
    this.lastDynamicBatchCloseTime = benchmarkCandle.closeTime;

    const spec = compiled.spec;
    const tf = spec.universe.timeframe;
    const tfMs = timeframeToMs(tf);
    const benchmarkSym = (spec.universe.benchmarkSymbol || 'BTCUSDT') as TradingSymbol;

    // 1. Scan exchange-wide linear perps, cap strictly to topN, hydrate real timeframe candles & sync WS
    try {
      await this.refreshDynamicScannerUniverse(spec);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'unknown';
      this.log(
        'WARN',
        'DynamicScanner',
        `Scheduled scanner refresh failed on ${benchmarkCandle.symbol} close: ${msg}`
      );
      this.recordStrategyAction({
        strategyId: spec.id,
        strategyName: spec.name,
        timeframe: tf,
        category: 'SCAN',
        actionType: 'DYNAMIC_UNIVERSE_SCAN',
        outcome: 'FAILED',
        summary: `Scheduled scanner refresh failed on ${benchmarkCandle.symbol} ${tf} close: ${msg}`,
        barCloseTime: benchmarkCandle.closeTime,
      });
    }

    // 1b. Run UTA MMR / Borrow / Delisting guardrails ahead of the batch cycle
    if (typeof this.executionService?.enforceUtaAndDelistingGuardrails === 'function') {
      await this.executionService
        .enforceUtaAndDelistingGuardrails(spec.spotCollateralOverlay)
        .catch(() => undefined);
    }

    const openPositionsBefore = this.execRepo.getPositions((sym) => this.marketData.getPrice(sym));
    const topCandidates =
      this.dynamicTopCandidateOrder.length > 0
        ? [...this.dynamicTopCandidateOrder]
        : this.config.tradingSymbols.slice(0, spec.universe.topN ?? 10);

    // 2. Refresh real trailing-24h funding snapshots for open positions + Top-N candidates
    const fundingSymbols = Array.from(
      new Set<TradingSymbol>([
        ...openPositionsBefore.map((p) => p.symbol),
        ...topCandidates,
      ])
    );
    await this.marketData.refreshFundingSnapshotsBatch(
      fundingSymbols,
      this.dynamicCandidateIntervalMap
    );

    // In PAPER mode, accrue daily borrow interest and settle historical funding through barCloseTime BEFORE exit checks
    if (this.config.mode === 'PAPER') {
      this.executionService.accruePaperOverlayBorrowInterest(benchmarkCandle.closeTime);
      await this.executionService.settlePaperFundingThrough(benchmarkCandle.closeTime);
    }

    const benchmarkCandles = this.marketData.getCandles(benchmarkSym, tf, 280);
    const sleeveById = new Map(this.execRepo.getSleeves().map((s) => [s.id, s]));
    let exitsExecuted = 0;
    let entriesExecuted = 0;
    let skippedCount = 0;
    const batchCoins: ScannedCoinItem[] = [];

    // 3. EXITS FIRST — free slots and collateral margin before considering new entries
    const openPositionsFresh = this.execRepo.getPositions((sym) => this.marketData.getPrice(sym));
    for (const pos of openPositionsFresh) {
      const sleeve = sleeveById.get(pos.sleeveId);
      if (!sleeve) continue;
      const candles = this.marketData.getCandles(pos.symbol, tf, 280);
      const series = computeSeriesIndicators(candles);
      const latest = series.at(-1);
      const barsSinceStop = this.getBarsSinceLastStop(sleeve.id, tf, benchmarkCandle.closeTime);
      const barsHeld = Math.max(
        1,
        Math.floor((benchmarkCandle.closeTime - pos.openedAt) / tfMs) + 1
      );
      const fundingSnap = this.marketData.getFundingSnapshot(pos.symbol);
      const cumPositionFundingPct =
        pos.notionalUsdt > 0 ? ((pos.cumulativeFundingUsdt ?? 0) / pos.notionalUsdt) * 100 : 0;

      const evalRes = evaluateCustomStrategySpec({
        spec: compiled,
        candles,
        benchmarkCandles,
        currentSide: pos.side,
        lockoutDirection: sleeve.lockoutDirection,
        barsSinceStop,
        fundingRate8h: fundingSnap ? fundingSnap.latestRate * 100 : null,
        sumFunding24h: fundingSnap?.sumFunding24h ?? null,
        fundingIntervalHour: fundingSnap?.fundingIntervalHour ?? pos.fundingIntervalHour ?? null,
        cumPositionFundingPct,
        barsHeld,
      });

      this.execRepo.updateSleeve({
        ...sleeve,
        rawSignal: evalRes.rawSignal,
        lockoutDirection: evalRes.nextLockoutDirection,
        lockoutReason: evalRes.nextLockoutDirection ? sleeve.lockoutReason : null,
        ema20: latest?.ema20 ?? sleeve.ema20,
        atr14: latest?.atr14 ?? sleeve.atr14,
        keltnerUpper: latest?.keltnerUpper ?? sleeve.keltnerUpper,
        keltnerLower: latest?.keltnerLower ?? sleeve.keltnerLower,
        supertrendValue: latest?.supertrendValue ?? sleeve.supertrendValue,
        supertrendDir: latest?.supertrendDir ?? sleeve.supertrendDir,
        ema200: latest?.ema200 ?? sleeve.ema200,
        lastEvaluatedCloseTime: benchmarkCandle.closeTime,
      });

      if (!sleeve.enabled || this.config.botPaused) {
        batchCoins.push({
          symbol: pos.symbol,
          price: this.marketData.getPrice(pos.symbol),
          funding24hPct: fundingSnap ? Number((fundingSnap.sumFunding24h * 100).toFixed(4)) : null,
          signal: pos.side,
          decision: 'HOLD_PAUSED',
          reason: this.config.botPaused ? 'Bot paused — exit check skipped' : 'Sleeve disabled',
        });
        continue;
      }

      if (evalRes.action === 'EXIT_TO_FLAT') {
        const exitReason = evalRes.exitReason ?? 'SIGNAL_EXIT';
        if (exitReason === 'FUNDING_EXIT') {
          this.log(
            'RISK',
            'FundingGuard',
            `${pos.symbol}: ${evalRes.reason} — forcing market close`
          );
        }
        const execPrice = this.marketData.getPrice(pos.symbol);
        await this.executionService.closeSleevePosition({
          position: pos,
          exitPrice: execPrice,
          reason: exitReason,
          timestamp: Date.now(),
        });
        exitsExecuted += 1;
        batchCoins.push({
          symbol: pos.symbol,
          price: execPrice,
          funding24hPct: fundingSnap ? Number((fundingSnap.sumFunding24h * 100).toFixed(4)) : null,
          signal: 'EXIT',
          decision: 'EXITED',
          reason: `${exitReason}: ${evalRes.reason}`,
        });
        this.recordStrategyAction({
          strategyId: spec.id,
          strategyName: spec.name,
          timeframe: tf,
          category: 'EXIT',
          actionType: exitReason,
          outcome: 'EXECUTED',
          symbol: pos.symbol,
          side: pos.side,
          summary: `Closed ${pos.side} ${pos.symbol} @ ${execPrice} (${exitReason}: ${evalRes.reason})`,
          barCloseTime: benchmarkCandle.closeTime,
          details: { sleeveId: pos.sleeveId, exitPrice: execPrice, barsHeld, exitReason },
        });
      } else {
        batchCoins.push({
          symbol: pos.symbol,
          price: this.marketData.getPrice(pos.symbol),
          funding24hPct: fundingSnap ? Number((fundingSnap.sumFunding24h * 100).toFixed(4)) : null,
          signal: pos.side,
          decision: 'HELD_OPEN',
          reason: `Holding open ${pos.side} (bar ${barsHeld}): ${evalRes.reason}`,
        });
      }
    }

    // 4. QUARTERLY / SCHEDULED SPOT BTC COLLATERAL REBALANCE (persisted in SQLite)
    if (
      !this.config.botPaused &&
      !isAccountBoundToUta(this.getAccountId()) &&
      spec.spotCollateralOverlay?.enabled &&
      isSpotRebalanceDue(
        this.lastSpotRebalanceAt || this.executionService.getPersistedLastSpotRebalanceAt(),
        benchmarkCandle.closeTime,
        spec.spotCollateralOverlay.rebalanceFreq
      )
    ) {
      try {
        await this.executionService.rebalanceSpotCollateral(
          spec.spotCollateralOverlay,
          benchmarkCandle.close
        );
        this.lastSpotRebalanceAt = benchmarkCandle.closeTime;
        this.executionService.recordSpotRebalanceTimestamp(
          benchmarkCandle.closeTime,
          spec.spotCollateralOverlay
        );
        this.recordStrategyAction({
          strategyId: spec.id,
          strategyName: spec.name,
          timeframe: tf,
          category: 'REBALANCE',
          actionType: 'SPOT_COLLATERAL_REBALANCE',
          outcome: 'EXECUTED',
          symbol: spec.spotCollateralOverlay.symbol,
          summary: `Scheduled Spot collateral rebalance executed for ${spec.spotCollateralOverlay.symbol} (${spec.spotCollateralOverlay.rebalanceFreq}, target ${(spec.spotCollateralOverlay.targetWeight * 100).toFixed(0)}%)`,
          barCloseTime: benchmarkCandle.closeTime,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'unknown';
        this.log(
          'WARN',
          'SpotCollateral',
          `Scheduled Spot BTC rebalance failed: ${msg}`
        );
        this.recordStrategyAction({
          strategyId: spec.id,
          strategyName: spec.name,
          timeframe: tf,
          category: 'REBALANCE',
          actionType: 'SPOT_COLLATERAL_REBALANCE',
          outcome: 'FAILED',
          symbol: spec.spotCollateralOverlay.symbol,
          summary: `Scheduled Spot collateral rebalance failed for ${spec.spotCollateralOverlay.symbol}: ${msg}`,
          barCloseTime: benchmarkCandle.closeTime,
        });
      }
    }

    // 5. ENTRIES STRICTLY FROM TOP-N CANDIDATES, WORST-LOSER-FIRST UP TO maxConcurrentPositions
    const refreshedSleevesBySym = new Map(
      this.execRepo.getSleeves().map((s) => [s.symbol, s])
    );
    const minHistoryBars = spec.universe.minHistoryBars ?? 0;
    let slotsFullHit = false;

    for (let idx = 0; idx < topCandidates.length; idx += 1) {
      const candidateSym = topCandidates[idx];
      const rank = idx + 1;
      const sleeve = refreshedSleevesBySym.get(candidateSym);
      if (!sleeve) continue;
      const livePrice = this.marketData.getPrice(candidateSym);
      const fundingSnap = this.marketData.getFundingSnapshot(candidateSym);
      const ticker = this.marketData.getTickers()[candidateSym];
      const spreadBps = this.marketData.getSpreadBps(candidateSym);
      const existingPos = this.execRepo.getPositionBySleeveId(sleeve.id);
      if (existingPos) {
        batchCoins.push({
          symbol: candidateSym,
          rank,
          price: livePrice,
          ret24hPct: ticker ? Number(ticker.change24hPct.toFixed(2)) : null,
          spreadBps: Number(spreadBps.toFixed(2)),
          funding24hPct: fundingSnap ? Number((fundingSnap.sumFunding24h * 100).toFixed(4)) : null,
          decision: 'ALREADY_OPEN',
          reason: `Already holding ${existingPos.side} position`,
        });
        continue;
      }

      const candles = this.marketData.getCandles(candidateSym, tf, 280);
      const closedCount = candles.filter((c) => c.confirmed).length;
      const series = computeSeriesIndicators(candles);
      const latest = series.at(-1);
      const barsSinceStop = this.getBarsSinceLastStop(sleeve.id, tf, benchmarkCandle.closeTime);

      if (minHistoryBars > 0 && closedCount < minHistoryBars) {
        this.execRepo.updateSleeve({
          ...sleeve,
          rawSignal: 0,
          ema20: latest?.ema20 ?? sleeve.ema20,
          atr14: latest?.atr14 ?? sleeve.atr14,
          lastEvaluatedCloseTime: benchmarkCandle.closeTime,
        });
        skippedCount += 1;
        batchCoins.push({
          symbol: candidateSym,
          rank,
          price: livePrice,
          ret24hPct: ticker ? Number(ticker.change24hPct.toFixed(2)) : null,
          spreadBps: Number(spreadBps.toFixed(2)),
          funding24hPct: fundingSnap ? Number((fundingSnap.sumFunding24h * 100).toFixed(4)) : null,
          decision: 'FILTERED_HISTORY',
          reason: `Only ${closedCount}/${minHistoryBars} closed ${tf} bars available`,
        });
        continue;
      }

      const evalRes = evaluateCustomStrategySpec({
        spec: compiled,
        candles,
        benchmarkCandles,
        currentSide: null,
        lockoutDirection: sleeve.lockoutDirection,
        barsSinceStop,
        fundingRate8h: fundingSnap ? fundingSnap.latestRate * 100 : null,
        sumFunding24h: fundingSnap?.sumFunding24h ?? null,
        fundingIntervalHour: fundingSnap?.fundingIntervalHour ?? null,
        cumPositionFundingPct: 0,
        barsHeld: 0,
      });

      this.execRepo.updateSleeve({
        ...sleeve,
        rawSignal: evalRes.rawSignal,
        lockoutDirection: evalRes.nextLockoutDirection,
        lockoutReason: evalRes.nextLockoutDirection ? sleeve.lockoutReason : null,
        ema20: latest?.ema20 ?? sleeve.ema20,
        atr14: latest?.atr14 ?? sleeve.atr14,
        keltnerUpper: latest?.keltnerUpper ?? sleeve.keltnerUpper,
        keltnerLower: latest?.keltnerLower ?? sleeve.keltnerLower,
        supertrendValue: latest?.supertrendValue ?? sleeve.supertrendValue,
        supertrendDir: latest?.supertrendDir ?? sleeve.supertrendDir,
        ema200: latest?.ema200 ?? sleeve.ema200,
        lastEvaluatedCloseTime: benchmarkCandle.closeTime,
      });

      if (!sleeve.enabled || this.config.botPaused) {
        skippedCount += 1;
        batchCoins.push({
          symbol: candidateSym,
          rank,
          price: livePrice,
          ret24hPct: ticker ? Number(ticker.change24hPct.toFixed(2)) : null,
          spreadBps: Number(spreadBps.toFixed(2)),
          funding24hPct: fundingSnap ? Number((fundingSnap.sumFunding24h * 100).toFixed(4)) : null,
          signal: evalRes.action,
          decision: 'SKIPPED_PAUSED',
          reason: this.config.botPaused ? 'Bot paused' : 'Sleeve disabled',
        });
        continue;
      }

      if (evalRes.action === 'OPEN_LONG' || evalRes.action === 'OPEN_SHORT') {
        const side = evalRes.action === 'OPEN_LONG' ? 'LONG' : 'SHORT';
        const openCount = this.execRepo.getPositions((sym) => this.marketData.getPrice(sym)).length;
        if (slotsFullHit || openCount >= spec.universe.maxConcurrentPositions) {
          slotsFullHit = true;
          skippedCount += 1;
          this.log(
            'RISK',
            'StrategyEngine',
            `${candidateSym}: ${spec.name} entry skipped — maxConcurrentPositions (${spec.universe.maxConcurrentPositions}) reached`
          );
          batchCoins.push({
            symbol: candidateSym,
            rank,
            price: livePrice,
            ret24hPct: ticker ? Number(ticker.change24hPct.toFixed(2)) : null,
            spreadBps: Number(spreadBps.toFixed(2)),
            funding24hPct: fundingSnap ? Number((fundingSnap.sumFunding24h * 100).toFixed(4)) : null,
            signal: side,
            decision: 'SLOTS_FULL',
            reason: `Max concurrent positions (${spec.universe.maxConcurrentPositions}) reached`,
          });
          this.recordStrategyAction({
            strategyId: spec.id,
            strategyName: spec.name,
            timeframe: tf,
            category: 'SKIPPED',
            actionType: 'SLOTS_FULL',
            outcome: 'SKIPPED',
            symbol: candidateSym,
            side,
            summary: `Skipped ${side} ${candidateSym} (rank #${rank}) — maxConcurrentPositions (${spec.universe.maxConcurrentPositions}) reached`,
            barCloseTime: benchmarkCandle.closeTime,
          });
          continue;
        }
        const execPrice = this.marketData.getPrice(candidateSym);
        const refreshed = this.execRepo.getSleeveById(sleeve.id);
        const effectiveAtr = latest?.atr14 ?? execPrice * 0.02;
        if (refreshed && (latest?.atr14 !== null || evalRes.slPct !== null)) {
          const opened = await this.executionService.openSleevePosition({
            sleeve: refreshed,
            side,
            entryPrice: execPrice,
            atr14: effectiveAtr,
            timestamp: Date.now(),
            slDistanceOverride: evalRes.slPct !== null ? evalRes.slPct / 100 : null,
            tpRMultipleOverride: spec.risk.tpRMultiple,
            isolatedMarginCapPct: spec.risk.isolatedMarginCapPct,
            combinedPlannedSlCapPct: spec.risk.pyramiding.combinedPlannedSlCapPct,
            marginMode: spec.risk.marginMode,
            sizingMode: spec.risk.sizingMode,
            slotNotionalPct: spec.risk.slotNotionalPct ?? null,
            slTriggerBy: 'MarkPrice',
            tpOrderType:
              spec.risk.tpRMultiple !== null &&
              (spec.risk.sizingMode === 'FIXED_NOTIONAL_PCT' || spec.risk.marginMode === 'CROSS')
                ? 'Limit'
                : 'Market',
          });
          if (opened) {
            entriesExecuted += 1;
            batchCoins.push({
              symbol: candidateSym,
              rank,
              price: execPrice,
              ret24hPct: ticker ? Number(ticker.change24hPct.toFixed(2)) : null,
              spreadBps: Number(spreadBps.toFixed(2)),
              funding24hPct: fundingSnap ? Number((fundingSnap.sumFunding24h * 100).toFixed(4)) : null,
              signal: side,
              decision: 'ENTERED',
              reason: `Opened ${side} ${opened.qty} @ ${opened.entryPrice} (SL ${opened.stopLoss})`,
            });
            this.recordStrategyAction({
              strategyId: spec.id,
              strategyName: spec.name,
              timeframe: tf,
              category: 'ENTRY',
              actionType: side === 'LONG' ? 'OPEN_LONG' : 'OPEN_SHORT',
              outcome: 'EXECUTED',
              symbol: candidateSym,
              side,
              summary: `Opened ${side} ${candidateSym} (rank #${rank}) · qty ${opened.qty} @ ${opened.entryPrice} (SL ${opened.stopLoss}${opened.takeProfit ? ` / TP ${opened.takeProfit}` : ''})`,
              barCloseTime: benchmarkCandle.closeTime,
              details: {
                rank,
                entryPrice: opened.entryPrice,
                qty: opened.qty,
                notionalUsdt: opened.notionalUsdt,
                stopLoss: opened.stopLoss,
                takeProfit: opened.takeProfit,
                reason: evalRes.reason,
              },
            });
          } else {
            skippedCount += 1;
            batchCoins.push({
              symbol: candidateSym,
              rank,
              price: execPrice,
              ret24hPct: ticker ? Number(ticker.change24hPct.toFixed(2)) : null,
              spreadBps: Number(spreadBps.toFixed(2)),
              funding24hPct: fundingSnap ? Number((fundingSnap.sumFunding24h * 100).toFixed(4)) : null,
              signal: side,
              decision: 'BLOCKED_EXECUTION',
              reason: 'Entry rejected by execution risk/spread/sizing guard',
            });
            this.recordStrategyAction({
              strategyId: spec.id,
              strategyName: spec.name,
              timeframe: tf,
              category: 'SKIPPED',
              actionType: 'ENTRY_BLOCKED_EXECUTION',
              outcome: 'BLOCKED',
              symbol: candidateSym,
              side,
              summary: `Blocked ${side} ${candidateSym} (rank #${rank}) — rejected by execution risk/spread/sizing guard`,
              barCloseTime: benchmarkCandle.closeTime,
              details: { rank, price: execPrice, spreadBps: Number(spreadBps.toFixed(2)) },
            });
          }
        }
      } else {
        batchCoins.push({
          symbol: candidateSym,
          rank,
          price: livePrice,
          ret24hPct: ticker ? Number(ticker.change24hPct.toFixed(2)) : null,
          spreadBps: Number(spreadBps.toFixed(2)),
          funding24hPct: fundingSnap ? Number((fundingSnap.sumFunding24h * 100).toFixed(4)) : null,
          signal: 'FLAT',
          decision: 'NO_SIGNAL',
          reason: evalRes.reason,
        });
      }
    }

    this.log(
      'INFO',
      'DynamicRebalance',
      `[${spec.name}] Atomic ${tf} cross-sectional cycle complete: ${exitsExecuted} exit(s), ${entriesExecuted} entry(ies) from top ${topCandidates.length} candidates`
    );
    this.recordStrategyAction({
      strategyId: spec.id,
      strategyName: spec.name,
      timeframe: tf,
      category: 'EVALUATION',
      actionType: 'DYNAMIC_REBALANCE_BATCH',
      outcome: exitsExecuted > 0 || entriesExecuted > 0 ? 'EXECUTED' : 'HOLD',
      summary: `${tf} cross-sectional cycle: scanned ${topCandidates.length} Top-N + ${openPositionsFresh.length} open -> ${entriesExecuted} entry(ies), ${exitsExecuted} exit(s), ${skippedCount} skipped`,
      scannedCount: batchCoins.length,
      passedCount: entriesExecuted + exitsExecuted,
      symbolsScanned: batchCoins.map((c) => c.symbol),
      scannedCoins: batchCoins,
      barCloseTime: benchmarkCandle.closeTime,
      details: {
        exitsExecuted,
        entriesExecuted,
        skippedCount,
        topCandidatesCount: topCandidates.length,
        openBeforeCount: openPositionsFresh.length,
      },
    });
    this.checkAndUpdateDrawdownBreaker();
    this.recordEquitySnapshot();
    this.onStateChanged?.();

    return { exitsExecuted, entriesExecuted, topCandidates };
  }

  /**
   * Called strictly when a confirmed closed candle arrives for (symbol, timeframe).
   */
  public async onConfirmedClosedCandle(candle: Candle): Promise<void> {
    if (isAccountBoundToUta(this.getAccountId())) {
      return;
    }
    // Coordinate DYNAMIC_TOP_N strategies atomically on benchmark bar close (e.g. BTCUSDT 1D 00:00 UTC)
    let isBenchmarkClose = false;
    if (this.activeCompiledSpec) {
      const spec = this.activeCompiledSpec.spec;
      const benchmarkSym = spec.universe.benchmarkSymbol || 'BTCUSDT';
      isBenchmarkClose =
        candle.symbol === benchmarkSym && candle.timeframe === spec.universe.timeframe;
      if (spec.universe.symbolMode === 'DYNAMIC_TOP_N') {
        if (isBenchmarkClose) {
          await this.runDynamicCrossSectionalRebalanceBatch(candle);
        }
        // Individual altcoin closes do not run ad-hoc entries/exits out of order when DYNAMIC_TOP_N is active
        return;
      }
    }

    const sleeves = this.execRepo
      .getSleeves()
      .filter((s) => s.symbol === candle.symbol && s.timeframe === candle.timeframe);

    if (sleeves.length === 0) {
      if (isBenchmarkClose && this.activeCompiledSpec) {
        const spec = this.activeCompiledSpec.spec;
        if (
          !this.config.botPaused &&
          !isAccountBoundToUta(this.getAccountId()) &&
          spec.spotCollateralOverlay?.enabled &&
          isSpotRebalanceDue(
            this.lastSpotRebalanceAt || this.executionService.getPersistedLastSpotRebalanceAt(),
            candle.closeTime,
            spec.spotCollateralOverlay.rebalanceFreq
          )
        ) {
          try {
            await this.executionService.rebalanceSpotCollateral(
              spec.spotCollateralOverlay,
              candle.close
            );
            this.lastSpotRebalanceAt = candle.closeTime;
            this.executionService.recordSpotRebalanceTimestamp(
              candle.closeTime,
              spec.spotCollateralOverlay
            );
          } catch (err) {
            this.log(
              'WARN',
              'SpotCollateral',
              `Scheduled Spot BTC rebalance failed: ${err instanceof Error ? err.message : 'unknown'}`
            );
          }
        }
        this.checkAndUpdateDrawdownBreaker();
        this.recordEquitySnapshot();
        this.onStateChanged?.();
      }
      return;
    }

    // In PAPER mode for FIXED custom strategies, settle borrow interest & historical funding before exit checks
    if (
      this.config.mode === 'PAPER' &&
      this.activeCompiledSpec &&
      this.activeCompiledSpec.spec.universe.symbolMode !== 'DYNAMIC_TOP_N'
    ) {
      if (typeof this.executionService.accruePaperOverlayBorrowInterest === 'function') {
        this.executionService.accruePaperOverlayBorrowInterest(candle.closeTime);
      }
      if (typeof this.executionService.settlePaperFundingThrough === 'function') {
        await this.executionService.settlePaperFundingThrough(candle.closeTime);
      }
    }

    const candles = this.marketData.getCandles(candle.symbol, candle.timeframe, 280);
    const series = computeSeriesIndicators(candles);
    const latest = series.at(-1);
    if (!latest) return;

    const btcCandles = this.marketData.getCandles('BTCUSDT', candle.timeframe, 280);
    const btcLatest = computeSeriesIndicators(btcCandles).at(-1);

    for (const sleeve of sleeves) {
      // Strictly deduplicate closed-candle evaluations so a re-delivered candle never double-triggers signals
      if (sleeve.lastEvaluatedCloseTime !== null && candle.closeTime <= sleeve.lastEvaluatedCloseTime) {
        continue;
      }
      const currentPos = this.execRepo.getPositionBySleeveId(sleeve.id);

      if (sleeve.engine === 'CUSTOM_SPEC' && this.activeCompiledSpec) {
        const spec = this.activeCompiledSpec.spec;
        const benchmarkSym = (spec.universe.benchmarkSymbol || 'BTCUSDT') as TradingSymbol;
        const benchmarkCandles =
          benchmarkSym === 'BTCUSDT'
            ? btcCandles
            : this.marketData.getCandles(benchmarkSym, candle.timeframe, 280);
        const barsSinceStop = this.getBarsSinceLastStop(
          sleeve.id,
          candle.timeframe,
          candle.closeTime
        );

        const tfMs = timeframeToMs(candle.timeframe);
        const barsHeld = currentPos
          ? Math.max(1, Math.floor((candle.closeTime - currentPos.openedAt) / tfMs) + 1)
          : 0;
        const fundingSnap = this.marketData.getFundingSnapshot(candle.symbol);
        const cumPositionFundingPct =
          currentPos && currentPos.notionalUsdt > 0
            ? ((currentPos.cumulativeFundingUsdt ?? 0) / currentPos.notionalUsdt) * 100
            : 0;

        const evalRes = evaluateCustomStrategySpec({
          spec: this.activeCompiledSpec,
          candles,
          benchmarkCandles,
          currentSide: currentPos?.side ?? null,
          lockoutDirection: sleeve.lockoutDirection,
          barsSinceStop,
          fundingRate8h: fundingSnap ? fundingSnap.latestRate * 100 : null,
          sumFunding24h: fundingSnap?.sumFunding24h ?? null,
          fundingIntervalHour: currentPos?.fundingIntervalHour ?? fundingSnap?.fundingIntervalHour ?? null,
          cumPositionFundingPct,
          barsHeld,
        });

        this.execRepo.updateSleeve({
          ...sleeve,
          rawSignal: evalRes.rawSignal,
          lockoutDirection: evalRes.nextLockoutDirection,
          lockoutReason: evalRes.nextLockoutDirection ? sleeve.lockoutReason : null,
          ema20: latest.ema20,
          atr14: latest.atr14,
          keltnerUpper: latest.keltnerUpper,
          keltnerLower: latest.keltnerLower,
          supertrendValue: latest.supertrendValue,
          supertrendDir: latest.supertrendDir,
          ema200: latest.ema200,
          lastEvaluatedCloseTime: candle.closeTime,
        });

        if (!sleeve.enabled || this.config.botPaused) {
          if (!this.config.botPaused) {
            this.recordStrategyAction({
              strategyId: spec.id,
              strategyName: spec.name,
              timeframe: candle.timeframe,
              category: 'SKIPPED',
              actionType: 'CANDLE_EVAL_PAUSED',
              outcome: 'SKIPPED',
              symbol: candle.symbol,
              summary: `Evaluated ${candle.symbol} (${candle.timeframe} close ${candle.close}) — skipped (sleeve disabled)`,
              scannedCount: 1,
              passedCount: 0,
              symbolsScanned: [candle.symbol],
              scannedCoins: [
                {
                  symbol: candle.symbol,
                  price: candle.close,
                  signal: evalRes.action,
                  decision: 'SKIPPED_PAUSED',
                  reason: 'Sleeve disabled',
                },
              ],
              barCloseTime: candle.closeTime,
            });
          }
          continue;
        }

        const execPrice = this.marketData.getPrice(candle.symbol);
        if (evalRes.action === 'EXIT_TO_FLAT' && currentPos) {
          const exitReason = evalRes.exitReason ?? 'SIGNAL_EXIT';
          if (exitReason === 'FUNDING_EXIT') {
            this.log(
              'RISK',
              'FundingGuard',
              `${sleeve.symbol}: ${evalRes.reason} — forcing market close`
            );
          }
          await this.executionService.closeSleevePosition({
            position: currentPos,
            exitPrice: execPrice,
            reason: exitReason,
            timestamp: Date.now(),
          });
          this.recordStrategyAction({
            strategyId: spec.id,
            strategyName: spec.name,
            timeframe: candle.timeframe,
            category: 'EXIT',
            actionType: exitReason,
            outcome: 'EXECUTED',
            symbol: candle.symbol,
            side: currentPos.side,
            summary: `Closed ${currentPos.side} ${candle.symbol} @ ${execPrice} (${exitReason}: ${evalRes.reason})`,
            scannedCount: 1,
            passedCount: 1,
            symbolsScanned: [candle.symbol],
            barCloseTime: candle.closeTime,
            details: { sleeveId: sleeve.id, exitPrice: execPrice, exitReason },
          });
        } else if (
          (evalRes.action === 'OPEN_LONG' || evalRes.action === 'OPEN_SHORT') &&
          !currentPos
        ) {
          const side = evalRes.action === 'OPEN_LONG' ? 'LONG' : 'SHORT';
          const openCount = this.execRepo.getPositions((sym) => this.marketData.getPrice(sym)).length;
          if (openCount >= spec.universe.maxConcurrentPositions) {
            this.log(
              'RISK',
              'StrategyEngine',
              `${sleeve.symbol}: ${spec.name} entry skipped — maxConcurrentPositions (${spec.universe.maxConcurrentPositions}) reached`
            );
            this.recordStrategyAction({
              strategyId: spec.id,
              strategyName: spec.name,
              timeframe: candle.timeframe,
              category: 'SKIPPED',
              actionType: 'SLOTS_FULL',
              outcome: 'SKIPPED',
              symbol: candle.symbol,
              side,
              summary: `Skipped ${side} ${candle.symbol} — maxConcurrentPositions (${spec.universe.maxConcurrentPositions}) reached`,
              scannedCount: 1,
              passedCount: 0,
              symbolsScanned: [candle.symbol],
              barCloseTime: candle.closeTime,
            });
            continue;
          }

          const refreshed = this.execRepo.getSleeveById(sleeve.id);
          const effectiveAtr = latest.atr14 ?? execPrice * 0.02;
          if (refreshed && (latest.atr14 !== null || evalRes.slPct !== null)) {
            const opened = await this.executionService.openSleevePosition({
              sleeve: refreshed,
              side,
              entryPrice: execPrice,
              atr14: effectiveAtr,
              timestamp: Date.now(),
              slDistanceOverride: evalRes.slPct !== null ? evalRes.slPct / 100 : null,
              tpRMultipleOverride: spec.risk.tpRMultiple,
              isolatedMarginCapPct: spec.risk.isolatedMarginCapPct,
              combinedPlannedSlCapPct: spec.risk.pyramiding.combinedPlannedSlCapPct,
              marginMode: spec.risk.marginMode,
              sizingMode: spec.risk.sizingMode,
              slotNotionalPct: spec.risk.slotNotionalPct ?? null,
              slTriggerBy: 'MarkPrice',
              tpOrderType:
                spec.risk.tpRMultiple !== null &&
                (spec.risk.sizingMode === 'FIXED_NOTIONAL_PCT' || spec.risk.marginMode === 'CROSS')
                  ? 'Limit'
                  : 'Market',
            });
            if (opened) {
              this.recordStrategyAction({
                strategyId: spec.id,
                strategyName: spec.name,
                timeframe: candle.timeframe,
                category: 'ENTRY',
                actionType: side === 'LONG' ? 'OPEN_LONG' : 'OPEN_SHORT',
                outcome: 'EXECUTED',
                symbol: candle.symbol,
                side,
                summary: `Opened ${side} ${candle.symbol} · qty ${opened.qty} @ ${opened.entryPrice} (SL ${opened.stopLoss})`,
                scannedCount: 1,
                passedCount: 1,
                symbolsScanned: [candle.symbol],
                barCloseTime: candle.closeTime,
                details: { sleeveId: sleeve.id, entryPrice: opened.entryPrice, qty: opened.qty, stopLoss: opened.stopLoss },
              });
            }
          }
        } else {
          this.recordStrategyAction({
            strategyId: spec.id,
            strategyName: spec.name,
            timeframe: candle.timeframe,
            category: 'EVALUATION',
            actionType: 'CLOSED_CANDLE_EVAL',
            outcome: 'HOLD',
            symbol: candle.symbol,
            side: currentPos?.side ?? null,
            summary: `Evaluated ${candle.symbol} (${candle.timeframe} close ${candle.close}) -> ${evalRes.action}: ${evalRes.reason}`,
            scannedCount: 1,
            passedCount: 0,
            symbolsScanned: [candle.symbol],
            scannedCoins: [
              {
                symbol: candle.symbol,
                price: candle.close,
                funding24hPct: fundingSnap ? Number((fundingSnap.sumFunding24h * 100).toFixed(4)) : null,
                signal: evalRes.action,
                decision: currentPos ? 'HOLD_POSITION' : 'NO_SIGNAL',
                reason: evalRes.reason,
              },
            ],
            barCloseTime: candle.closeTime,
          });
        }
        continue;
      }

      const decision = evaluateSleeveSignal(
        sleeve.engine,
        latest,
        currentPos?.side ?? null,
        sleeve.lockoutDirection,
        sleeve.engine === 'DONCHIAN_SUPERTREND'
          ? {
              benchmarkClose: btcLatest?.close ?? null,
              benchmarkEma200: btcLatest?.ema200 ?? null,
              maxAtrPct: 8.5,
              barsSinceStop: this.getBarsSinceLastStop(
                sleeve.id,
                candle.timeframe,
                candle.closeTime
              ),
              cooldownBarsAfterStop: 2,
            }
          : undefined
      );

      this.execRepo.updateSleeve({
        ...sleeve,
        rawSignal: decision.rawSignal,
        lockoutDirection: decision.nextLockoutDirection,
        lockoutReason: decision.nextLockoutDirection ? sleeve.lockoutReason : null,
        ema20: latest.ema20,
        atr14: latest.atr14,
        keltnerUpper: latest.keltnerUpper,
        keltnerLower: latest.keltnerLower,
        supertrendValue:
          sleeve.engine === 'DONCHIAN_SUPERTREND'
            ? (latest.supertrend34Value ?? latest.supertrendValue)
            : latest.supertrendValue,
        supertrendDir:
          sleeve.engine === 'DONCHIAN_SUPERTREND'
            ? (latest.supertrend34Dir ?? latest.supertrendDir)
            : latest.supertrendDir,
        ema200: latest.ema200,
        lastEvaluatedCloseTime: candle.closeTime,
      });

      if (!sleeve.enabled || this.config.botPaused) {
        continue;
      }

      const execPrice = this.marketData.getPrice(candle.symbol);
      if (decision.action === 'EXIT_TO_FLAT' && currentPos) {
        await this.executionService.closeSleevePosition({
          position: currentPos,
          exitPrice: execPrice,
          reason: 'SIGNAL_EXIT',
          timestamp: Date.now(),
        });
        this.recordStrategyAction({
          timeframe: candle.timeframe,
          category: 'EXIT',
          actionType: 'SIGNAL_EXIT',
          outcome: 'EXECUTED',
          symbol: candle.symbol,
          side: currentPos.side,
          summary: `${sleeve.engine} closed ${currentPos.side} ${candle.symbol} @ ${execPrice} (signal exit)`,
          scannedCount: 1,
          passedCount: 1,
          symbolsScanned: [candle.symbol],
          barCloseTime: candle.closeTime,
          details: { sleeveId: sleeve.id, engine: sleeve.engine, exitPrice: execPrice },
        });
      } else if (
        (decision.action === 'OPEN_LONG' || decision.action === 'OPEN_SHORT') &&
        !currentPos &&
        latest.atr14 !== null
      ) {
        const side = decision.action === 'OPEN_LONG' ? 'LONG' : 'SHORT';
        const refreshed = this.execRepo.getSleeveById(sleeve.id);
        if (refreshed) {
          const opened = await this.executionService.openSleevePosition({
            sleeve: refreshed,
            side,
            entryPrice: execPrice,
            atr14: latest.atr14,
            timestamp: Date.now(),
            ...(sleeve.engine === 'DONCHIAN_SUPERTREND'
              ? {
                  tpRMultipleOverride: null,
                  isolatedMarginCapPct: 12.5,
                  combinedPlannedSlCapPct: 2.0,
                  marginMode: 'ISOLATED' as const,
                }
              : {}),
          });
          if (opened) {
            this.recordStrategyAction({
              timeframe: candle.timeframe,
              category: 'ENTRY',
              actionType: side === 'LONG' ? 'OPEN_LONG' : 'OPEN_SHORT',
              outcome: 'EXECUTED',
              symbol: candle.symbol,
              side,
              summary: `${sleeve.engine} opened ${side} ${candle.symbol} · qty ${opened.qty} @ ${opened.entryPrice} (SL ${opened.stopLoss})`,
              scannedCount: 1,
              passedCount: 1,
              symbolsScanned: [candle.symbol],
              barCloseTime: candle.closeTime,
              details: { sleeveId: sleeve.id, engine: sleeve.engine, entryPrice: opened.entryPrice, qty: opened.qty, stopLoss: opened.stopLoss },
            });
          }
        }
      } else {
        this.recordStrategyAction({
          timeframe: candle.timeframe,
          category: 'EVALUATION',
          actionType: 'CLOSED_CANDLE_EVAL',
          outcome: 'HOLD',
          symbol: candle.symbol,
          side: currentPos?.side ?? null,
          summary: `${sleeve.engine} evaluated ${candle.symbol} (${candle.timeframe} close ${candle.close}) -> ${decision.action}`,
          scannedCount: 1,
          passedCount: 0,
          symbolsScanned: [candle.symbol],
          scannedCoins: [
            {
              symbol: candle.symbol,
              price: candle.close,
              signal: decision.rawSignal > 0 ? 'LONG' : decision.rawSignal < 0 ? 'SHORT' : 'FLAT',
              decision: currentPos ? 'HOLD_POSITION' : 'NO_SIGNAL',
              reason: decision.nextLockoutDirection
                ? `Lockout active (${decision.nextLockoutDirection})`
                : `Signal ${decision.action}`,
            },
          ],
          barCloseTime: candle.closeTime,
        });
      }
    }

    // Trigger Spot BTC collateral rebalance on benchmark close (scanner already refreshed above)
    if (isBenchmarkClose && this.activeCompiledSpec) {
      const spec = this.activeCompiledSpec.spec;
      if (
        !this.config.botPaused &&
        !isAccountBoundToUta(this.getAccountId()) &&
        spec.spotCollateralOverlay?.enabled &&
        isSpotRebalanceDue(
          this.lastSpotRebalanceAt || this.executionService.getPersistedLastSpotRebalanceAt(),
          candle.closeTime,
          spec.spotCollateralOverlay.rebalanceFreq
        )
      ) {
        try {
          await this.executionService.rebalanceSpotCollateral(
            spec.spotCollateralOverlay,
            candle.close
          );
          this.lastSpotRebalanceAt = candle.closeTime;
          this.executionService.recordSpotRebalanceTimestamp(
            candle.closeTime,
            spec.spotCollateralOverlay
          );
        } catch (err) {
          this.log(
            'WARN',
            'SpotCollateral',
            `Scheduled Spot BTC rebalance failed: ${err instanceof Error ? err.message : 'unknown'}`
          );
        }
      }
    }

    this.checkAndUpdateDrawdownBreaker();
    this.recordEquitySnapshot();
    this.onStateChanged?.();
  }

  public checkAndUpdateDrawdownBreaker(): void {
    if (this.config.botPaused) {
      return;
    }
    const today = getUtcDateString(Date.now());
    const totalEquity = this.getTotalEquity();
    if (today !== this.dayStartDate) {
      this.dayStartDate = today;
      this.dayStartEquity = totalEquity;
      this.config.dailyDrawdownTripped = false;
      this.lastDrawdownBypassWarnDateUtc = '';
      this.persistConfig();
      return;
    }

    const check = checkDailyDrawdownBreaker(
      this.dayStartEquity,
      totalEquity,
      this.config.maxDailyDrawdownPct
    );
    if (check.tripped && !this.config.dailyDrawdownTripped) {
      if (this.config.disableDrawdownAutoFlatten) {
        if (this.lastDrawdownBypassWarnDateUtc !== today) {
          this.lastDrawdownBypassWarnDateUtc = today;
          this.log(
            'WARN',
            'RiskBreaker',
            `Daily drawdown threshold reached (-${check.drawdownPct}% >= -${this.config.maxDailyDrawdownPct}%), but auto-flatten/entry-halt is disabled for Spot-collateral strategy.`
          );
          this.recordStrategyAction({
            category: 'RISK',
            actionType: 'DRAWDOWN_THRESHOLD_BYPASSED',
            outcome: 'HOLD',
            summary: `Daily drawdown threshold reached (-${check.drawdownPct}% >= -${this.config.maxDailyDrawdownPct}%) — auto-flatten disabled for Spot-collateral strategy`,
            details: { drawdownPct: check.drawdownPct, limitPct: this.config.maxDailyDrawdownPct },
          });
        }
        return;
      }
      this.config.dailyDrawdownTripped = true;
      this.persistConfig();
      this.log(
        'RISK',
        'RiskBreaker',
        `Max Daily Drawdown Breaker TRIPPED (-${check.drawdownPct}% >= -${this.config.maxDailyDrawdownPct}%). New entries paused.`
      );
      this.recordStrategyAction({
        category: 'RISK',
        actionType: 'DRAWDOWN_BREAKER_TRIPPED',
        outcome: 'BLOCKED',
        summary: `Daily drawdown breaker tripped (-${check.drawdownPct}% >= -${this.config.maxDailyDrawdownPct}%) — new entries halted`,
        details: { drawdownPct: check.drawdownPct, limitPct: this.config.maxDailyDrawdownPct },
      });
    }
  }

  public recordEquitySnapshot(): void {
    const sleeves = this.execRepo.getSleeves();
    const positions = this.execRepo.getPositions((sym) => this.marketData.getPrice(sym));
    const totalEquity = this.getTotalEquity();
    const unrealizedPnl = Number(positions.reduce((a, p) => a + p.unrealizedPnl, 0).toFixed(2));
    const realizedPnl = Number(sleeves.reduce((a, s) => a + s.realizedPnl, 0).toFixed(2));
    const grossNotional = positions.reduce((a, p) => a + p.notionalUsdt, 0);
    const grossLeverage = totalEquity > 0 ? Number((grossNotional / totalEquity).toFixed(2)) : 0;

    const history = this.portfolioRepo.getEquityHistory(365);
    const peak = Math.max(
      this.startingEquity,
      totalEquity,
      ...history.map((h) => h.totalEquity)
    );
    const drawdownPct = peak > 0 ? Number((((peak - totalEquity) / peak) * 100).toFixed(2)) : 0;

    this.portfolioRepo.insertEquitySnapshot({
      timestamp: Date.now(),
      totalEquity,
      unrealizedPnl,
      realizedPnl,
      grossLeverage,
      drawdownPct,
    });
  }

  public updateConfig(patch: UpdateBotConfigInput): BotConfig {
    if (patch.botPaused === false) {
      this.assertNotBoundToUtaForResume();
    }
    if (patch.discordWebhookUrl !== undefined) {
      const check = validateWebhookUrl(patch.discordWebhookUrl);
      if (!check.valid) {
        throw new Error(check.reason ?? 'Invalid webhook URL');
      }
    }

    const prevPreset = this.config.preset;
    const prevBotPaused = this.config.botPaused;
    const prevBtcTf = this.config.btcTimeframeOverride;
    const prevSymbols = this.config.tradingSymbols ?? [...TRACKED_SYMBOLS];

    if (
      patch.preset &&
      patch.preset !== prevPreset &&
      patch.preset !== 'CUSTOM_STRATEGY' &&
      this.config.mode !== 'PAPER'
    ) {
      const openPositions = this.execRepo.getPositions((sym) => this.marketData.getPrice(sym));
      if (openPositions.length > 0) {
        throw new Error(
          `Close ${openPositions.length} open ${this.config.mode} position(s) before switching preset to ${patch.preset}`
        );
      }
    }

    let nextTradingSymbols = prevSymbols;
    if (patch.tradingSymbols) {
      const deduped: TradingSymbol[] = [];
      for (const s of patch.tradingSymbols) {
        if (!deduped.includes(s)) deduped.push(s);
      }
      if (deduped.length < 1 || deduped.length > MAX_TRADING_SYMBOLS_PER_ACCOUNT) {
        throw new Error(
          `Select between 1 and ${MAX_TRADING_SYMBOLS_PER_ACCOUNT} trading pairs per account`
        );
      }
      const openPositions = this.execRepo.getPositions((sym) => this.marketData.getPrice(sym));
      const blockedRemovals = openPositions
        .map((p) => p.symbol)
        .filter((sym) => !deduped.includes(sym));
      if (blockedRemovals.length > 0) {
        const uniqueBlocked = Array.from(new Set(blockedRemovals));
        throw new Error(
          `Close open position(s) on ${uniqueBlocked.join(', ')} before removing those pairs`
        );
      }
      nextTradingSymbols = deduped;
    }

    let nextConfig: BotConfig = {
      ...this.config,
      ...patch,
      tradingSymbols: nextTradingSymbols,
    };

    if (patch.preset && patch.preset !== 'CUSTOM_STRATEGY') {
      nextConfig = { ...nextConfig, activeCustomStrategyId: null };
      if (patch.preset === 'D34_ST34_ISO1Pct' && patch.riskPerTradePct === undefined) {
        nextConfig = {
          ...nextConfig,
          riskProfile: 'CUSTOM',
          riskPerTradePct: 1.0,
          maxLeverage: 5,
          maxGrossLeverageCap: 5,
          slAtrMultiplier: 2.5,
          slMinDistancePct: 1.5,
          slMaxDistancePct: 10.0,
        };
      }
    }

    if (patch.riskProfile === 'BALANCED') {
      nextConfig = { ...nextConfig, riskPerTradePct: 6, maxLeverage: 5 };
    } else if (patch.riskProfile === 'AGGRESSIVE') {
      nextConfig = { ...nextConfig, riskPerTradePct: 10, maxLeverage: 8 };
    }

    if (nextConfig.slMinDistancePct >= nextConfig.slMaxDistancePct) {
      throw new Error('SL minimum distance must be less than maximum distance');
    }

    if (patch.preset && patch.preset !== 'CUSTOM_STRATEGY') {
      this.activeCompiledSpec = null;
    }

    const symbolsChanged =
      nextTradingSymbols.length !== prevSymbols.length ||
      nextTradingSymbols.some((s, i) => s !== prevSymbols[i]);

    this.config = nextConfig;
    if (symbolsChanged) {
      this.marketData.ensureSymbolsLoaded(nextTradingSymbols);
    }

    if (patch.preset && patch.preset !== prevPreset && patch.preset !== 'CUSTOM_STRATEGY') {
      const totalEq = this.getTotalEquity();
      const newSleeves = buildSleevesForPreset(
        nextConfig.preset,
        totalEq,
        nextConfig.btcTimeframeOverride,
        nextTradingSymbols
      );
      this.execRepo.clearAllPositions();
      this.execRepo.replaceSleeves(newSleeves);
      this.refreshAllSleeveIndicators();
      this.log(
        'INFO',
        'Strategy',
        `Switched active preset to ${nextConfig.preset} (${newSleeves.length} sleeves across ${nextTradingSymbols.length} pairs)`
      );
    } else if (symbolsChanged) {
      const existingById = new Map(this.execRepo.getSleeves().map((s) => [s.id, s]));
      const totalEq = this.getTotalEquity();
      const templateSleeves =
        nextConfig.preset === 'CUSTOM_STRATEGY' && this.activeCompiledSpec
          ? buildSleevesForCustomStrategy(
              this.activeCompiledSpec.spec,
              totalEq,
              nextTradingSymbols
            )
          : buildSleevesForPreset(
              nextConfig.preset,
              totalEq,
              nextConfig.btcTimeframeOverride,
              nextTradingSymbols
            );
      const perSleeveEq = Number((totalEq / templateSleeves.length).toFixed(2));
      const mergedSleeves = templateSleeves.map((tpl) => {
        const prev = existingById.get(tpl.id);
        return prev
          ? { ...prev, allocatedEquity: perSleeveEq, timeframe: tpl.timeframe }
          : { ...tpl, allocatedEquity: perSleeveEq };
      });
      this.execRepo.replaceSleeves(mergedSleeves);
      this.refreshAllSleeveIndicators();
      this.log(
        'INFO',
        'Strategy',
        `Updated trading pairs to ${nextTradingSymbols.join(', ')} (${mergedSleeves.length} sleeves)`
      );
    } else if (patch.btcTimeframeOverride && patch.btcTimeframeOverride !== prevBtcTf) {
      const sleeves = this.execRepo.getSleeves();
      for (const s of sleeves) {
        if (s.symbol === 'BTCUSDT') {
          this.execRepo.updateSleeve({ ...s, timeframe: nextConfig.btcTimeframeOverride });
        }
      }
      this.refreshAllSleeveIndicators();
      this.log('INFO', 'Strategy', `Updated BTCUSDT timeframe override to ${nextConfig.btcTimeframeOverride}`);
    }

    this.persistConfig();
    if (patch.botPaused !== undefined && patch.botPaused !== prevBotPaused) {
      this.recordStrategyAction({
        category: 'CONFIG',
        actionType: nextConfig.botPaused ? 'BOT_PAUSED' : 'BOT_RESUMED',
        outcome: 'EXECUTED',
        summary: `${nextConfig.botPaused ? 'Paused' : 'Resumed'} automated strategy execution`,
      });
      if (!nextConfig.botPaused && this.activeCompiledSpec?.spec.universe.symbolMode === 'DYNAMIC_TOP_N') {
        const dynamicSpec = this.activeCompiledSpec.spec;
        void this.refreshDynamicScannerUniverse(dynamicSpec).catch((err) => {
          const msg = err instanceof Error ? err.message : 'unknown';
          this.log('WARN', 'DynamicScanner', `Scanner refresh on resume failed: ${msg}`);
        });
      }
    }
    this.log('INFO', 'Config', `Updated strategy/risk parameters (${nextConfig.riskProfile}, ${nextConfig.orderMode})`);
    this.onStateChanged?.();
    return this.getConfig();
  }

  public async switchMode(
    targetMode: TradingMode,
    confirmationText?: string
  ): Promise<BotConfig> {
    if (targetMode === 'MAINNET' && confirmationText !== 'ENABLE MAINNET') {
      throw new Error('Explicit confirmation text "ENABLE MAINNET" is required to switch to MAINNET');
    }
    if (targetMode !== 'PAPER' && !this.hasCredentialsConfigured()) {
      throw new Error(
        `Cannot switch ${this.accountName} to ${targetMode}: configure Bybit API credentials on this account first`
      );
    }

    this.config = { ...this.config, mode: targetMode };
    this.persistConfig();
    if (this.onModeSwitched) {
      await this.onModeSwitched(targetMode);
    } else {
      await this.marketData.bootstrap(targetMode);
    }
    await this.executionService.reconcileWithExchange();
    this.log('RISK', 'ModeSwitch', `Switched trading environment to ${targetMode} (${this.accountName})`);
    this.onStateChanged?.();
    return this.getConfig();
  }

  public toggleSleeve(sleeveId: string, enabled: boolean): SleeveState {
    const sleeve = this.execRepo.getSleeveById(sleeveId);
    if (!sleeve) {
      throw new Error(`Sleeve ${sleeveId} not found`);
    }
    const updated: SleeveState = { ...sleeve, enabled };
    this.execRepo.updateSleeve(updated);
    this.log('INFO', 'Sleeves', `${enabled ? 'Resumed' : 'Paused'} sleeve ${sleeveId}`);
    this.onStateChanged?.();
    return updated;
  }

  public resetDrawdownBreaker(): BotConfig {
    const boundToUta = isAccountBoundToUta(this.getAccountId());
    this.config = {
      ...this.config,
      dailyDrawdownTripped: false,
      botPaused: boundToUta ? true : false,
    };
    this.dayStartEquity = this.getTotalEquity();
    this.dayStartDate = getUtcDateString(Date.now());
    this.persistConfig();
    this.log(
      'RISK',
      'RiskBreaker',
      boundToUta
        ? 'Daily drawdown breaker manually reset (preset bot kept paused because account is bound to UTA portfolio)'
        : 'Daily drawdown breaker manually reset and bot resumed'
    );
    this.recordStrategyAction({
      category: 'RISK',
      actionType: 'DRAWDOWN_BREAKER_RESET',
      outcome: 'EXECUTED',
      summary: boundToUta
        ? 'Daily drawdown breaker reset (preset bot kept paused — bound to UTA portfolio)'
        : 'Daily drawdown breaker reset and automated entries resumed',
    });
    this.onStateChanged?.();
    return this.getConfig();
  }

  public rebalanceSleeves(source: 'MANUAL' | 'MONTHLY_AUTO'): { perSleeveEquity: number; sleeveCount: number } {
    const sleeves = this.execRepo.getSleeves();
    if (sleeves.length === 0) {
      return { perSleeveEquity: 0, sleeveCount: 0 };
    }
    const totalAllocated = sleeves.reduce((sum, s) => sum + s.allocatedEquity, 0);
    const perSleeve = Number((totalAllocated / sleeves.length).toFixed(2));

    for (const s of sleeves) {
      this.execRepo.updateSleeve({ ...s, allocatedEquity: perSleeve });
    }
    this.config = { ...this.config, lastRebalanceAt: Date.now() };
    this.persistConfig();
    this.log(
      'INFO',
      'Portfolio',
      `${source === 'MANUAL' ? 'Manual' : 'Monthly auto'} rebalance complete: $${perSleeve.toFixed(2)} equal allocation across ${sleeves.length} sleeves`
    );
    this.recordStrategyAction({
      category: 'REBALANCE',
      actionType: source === 'MANUAL' ? 'MANUAL_SLEEVE_REBALANCE' : 'MONTHLY_SLEEVE_REBALANCE',
      outcome: 'EXECUTED',
      summary: `${source === 'MANUAL' ? 'Manual' : 'Monthly'} sleeve rebalance: $${perSleeve.toFixed(2)} equal allocation across ${sleeves.length} sleeve(s)`,
      details: { perSleeveEquity: perSleeve, sleeveCount: sleeves.length, totalAllocated },
    });
    this.onStateChanged?.();
    return { perSleeveEquity: perSleeve, sleeveCount: sleeves.length };
  }

  private startMonthlyRebalanceMonitor(): void {
    if (this.rebalanceTimer) {
      clearInterval(this.rebalanceTimer);
    }
    this.rebalanceTimer = setInterval(() => {
      const nowMs = Date.now();
      const now = new Date(nowMs);
      const last = new Date(this.config.lastRebalanceAt);
      const isFirstOfMonth = now.getUTCDate() === 1;
      const differentMonth =
        now.getUTCFullYear() !== last.getUTCFullYear() ||
        now.getUTCMonth() !== last.getUTCMonth();

      const tradingSuppressed =
        this.config.botPaused || isAccountBoundToUta(this.getAccountId());

      if (!tradingSuppressed) {
        // Suppress legacy 1st-of-month sleeve equity reset when a custom fixed-notional or spot-overlay strategy is active
        const activeSpec = this.activeCompiledSpec?.spec;
        const suppressLegacyMonthly = Boolean(
          activeSpec &&
            (activeSpec.risk.sizingMode === 'FIXED_NOTIONAL_PCT' ||
              activeSpec.spotCollateralOverlay?.enabled)
        );
        if (isFirstOfMonth && differentMonth && !suppressLegacyMonthly) {
          this.rebalanceSleeves('MONTHLY_AUTO');
        }

        const overlay = activeSpec?.spotCollateralOverlay;
        const lastSpotTs =
          this.lastSpotRebalanceAt ||
          this.executionService?.getPersistedLastSpotRebalanceAt() ||
          this.config.lastRebalanceAt;
        if (
          overlay?.enabled &&
          isSpotRebalanceDue(lastSpotTs, nowMs, overlay.rebalanceFreq)
        ) {
          this.lastSpotRebalanceAt = nowMs;
          this.executionService.recordSpotRebalanceTimestamp(nowMs, overlay);
          void this.executionService
            .rebalanceSpotCollateral(overlay)
            .then(() => {
              this.recordStrategyAction({
                category: 'REBALANCE',
                actionType: 'SPOT_COLLATERAL_REBALANCE',
                outcome: 'EXECUTED',
                symbol: overlay.symbol,
                summary: `Timer Spot collateral rebalance executed for ${overlay.symbol} (${overlay.rebalanceFreq}, target ${(overlay.targetWeight * 100).toFixed(0)}%)`,
              });
            })
            .catch((err) => {
              const msg = err instanceof Error ? err.message : 'unknown';
              this.log(
                'WARN',
                'SpotCollateral',
                `Timer Spot BTC rebalance failed: ${msg}`
              );
              this.recordStrategyAction({
                category: 'REBALANCE',
                actionType: 'SPOT_COLLATERAL_REBALANCE',
                outcome: 'FAILED',
                symbol: overlay.symbol,
                summary: `Timer Spot collateral rebalance failed for ${overlay.symbol}: ${msg}`,
              });
            });
        }

        // Enforce live UTA MMR, USDT borrow cap, and Bybit delisting guardrails
        if (typeof this.executionService?.enforceUtaAndDelistingGuardrails === 'function') {
          void this.executionService
            .enforceUtaAndDelistingGuardrails(overlay)
            .catch(() => undefined);
        }
      }

      // Scheduled 00:05 UTC Daily Desk Digest (runs once per UTC day when enabled)
      const utcDate = getUtcDateString(nowMs);
      const utcMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
      if (
        this.config.dailyDigestEnabled &&
        utcMinutes >= 5 &&
        this.lastDailyDigestDateUtc !== utcDate
      ) {
        this.lastDailyDigestDateUtc = utcDate;
        void this.sendDailyDeskDigest('SCHEDULED_UTC').catch(() => undefined);
      }
    }, 5 * 60 * 1000);
  }

  public async sendDailyDeskDigest(
    trigger: 'SCHEDULED_UTC' | 'MANUAL' = 'MANUAL'
  ): Promise<{ sent: boolean; summary: string }> {
    const kpis = this.computeKpis();
    const wallet = this.executionService.getWalletSnapshot();
    const positions = this.execRepo.getPositions((sym) => this.marketData.getPrice(sym));
    const strategyName = this.activeCompiledSpec?.spec.name ?? this.config.preset;
    const btcWeightPct =
      wallet.totalEquityUsdt > 0 && wallet.btcSpotValueUsdt !== undefined
        ? Number(((wallet.btcSpotValueUsdt / wallet.totalEquityUsdt) * 100).toFixed(1))
        : 0;
    const mmrStr =
      wallet.accountMmRatePct !== null && wallet.accountMmRatePct !== undefined
        ? `${wallet.accountMmRatePct.toFixed(1)}%`
        : 'n/a';
    const borrowStr =
      wallet.usdtBorrowBalance && wallet.usdtBorrowBalance > 0
        ? `$${wallet.usdtBorrowBalance.toFixed(2)}`
        : '$0.00';

    const lines = [
      `Account: ${this.accountName} (${this.config.mode})`,
      `Strategy: ${strategyName} (${this.getPrimaryTimeframe()})`,
      `Equity: $${kpis.totalEquity.toFixed(2)} | Daily PnL: ${kpis.dailyPnl >= 0 ? '+' : ''}$${kpis.dailyPnl.toFixed(2)} (${kpis.dailyPnlPct >= 0 ? '+' : ''}${kpis.dailyPnlPct.toFixed(2)}%)`,
      `Open Positions: ${positions.length} | Gross Lev: ${kpis.activeGrossLeverage.toFixed(2)}x | Cum Funding: ${kpis.cumulativeFundingUsdt >= 0 ? '+' : ''}$${kpis.cumulativeFundingUsdt.toFixed(2)}`,
      `UTA Health: MMR ${mmrStr} | Spot BTC ${btcWeightPct}% | USDT Borrow ${borrowStr}`,
    ];
    const summary = lines.join('\n');

    if (typeof this.executionService?.sendDeskAlert === 'function') {
      await this.executionService.sendDeskAlert(
        'DAILY_DIGEST',
        `Daily Desk Digest — ${this.accountName} (${getUtcDateString(Date.now())} UTC)`,
        summary
      );
    }
    this.log(
      'INFO',
      'DailyDigest',
      `Dispatched ${trigger === 'SCHEDULED_UTC' ? 'scheduled 00:05 UTC' : 'manual'} desk digest for ${this.accountName}`
    );
    return { sent: true, summary };
  }

  /**
   * Computes a read-only dry-run preview of the upcoming candle close rebalance (e.g. 00:00 UTC)
   * without placing or cancelling any exchange orders.
   */
  public async previewNextRebalance(): Promise<RebalancePreviewResponse> {
    const now = Date.now();
    const compiled = this.activeCompiledSpec;
    const spec = compiled?.spec ?? null;
    const tf = this.getPrimaryTimeframe();
    const tfMs = timeframeToMs(tf);
    const nextCloseAt = getNextCandleCloseMs(now, tf);
    const benchmarkSym = ((spec?.universe.benchmarkSymbol || 'BTCUSDT') as TradingSymbol);

    const openPositions = this.execRepo.getPositions((sym) => this.marketData.getPrice(sym));
    const openBySymbol = new Map(openPositions.map((p) => [p.symbol, p]));
    const maxConcurrent = spec?.universe.maxConcurrentPositions ?? Math.max(1, this.execRepo.getSleeves().length);
    const minHistoryBars = spec?.universe.minHistoryBars ?? 0;
    const maxHoldBars = spec?.risk.maxHoldBars ?? null;
    const delistGuardHours = this.config.delistingGuardHours ?? 48;
    const maxEntrySpreadBps = this.config.maxEntrySpreadBps ?? 50;

    // Evaluate benchmark 24h return gate
    const benchTicker = this.marketData.getTickers()[benchmarkSym];
    const benchCandles = this.marketData.getCandles(benchmarkSym, tf, 280);
    let benchmarkRet24hPct: number | null = benchTicker ? Number(benchTicker.change24hPct.toFixed(2)) : null;
    if (benchmarkRet24hPct === null && benchCandles.length >= 2) {
      const curr = benchCandles[benchCandles.length - 1];
      const prev = benchCandles[benchCandles.length - 2];
      if (prev.close > 0) {
        benchmarkRet24hPct = Number((((curr.close - prev.close) / prev.close) * 100).toFixed(2));
      }
    }
    const benchmarkGatePassed =
      spec?.universe.symbolMode === 'DYNAMIC_TOP_N' && spec.universe.rankBy === 'LOSER_RET_24H'
        ? benchmarkRet24hPct === null || benchmarkRet24hPct >= 0
        : true;

    // 1. Scan candidates (read-only) if DYNAMIC_TOP_N, else use configured tradingSymbols
    const topN = spec?.universe.topN ?? 10;
    let scannedList: Array<{
      symbol: TradingSymbol;
      lastPrice: number;
      ret24hPct: number;
      turnover24hUsdt: number;
      spreadBps: number;
      fundingIntervalHour: number;
    }> = [];

    if (spec?.universe.symbolMode === 'DYNAMIC_TOP_N') {
      try {
        const scanned = await this.marketData.scanDynamicUniverse({
          minDailyQuoteVolumeUsdt: spec.universe.minDailyQuoteVolumeUsdt ?? 0,
          maxSpreadBps: spec.universe.maxSpreadBps ?? 200,
          minListingAgeDays: spec.universe.minListingAgeDays ?? 0,
          excludeTradFi: spec.universe.excludeTradFi !== false,
          rankBy: spec.universe.rankBy ?? 'LOSER_RET_24H',
          topN,
        });
        scannedList = scanned.slice(0, Math.max(topN, 15)).map((c) => ({
          symbol: c.symbol,
          lastPrice: c.lastPrice,
          ret24hPct: Number(c.price24hPct.toFixed(2)),
          turnover24hUsdt: Math.round(c.turnover24h),
          spreadBps: Number(c.spreadBps.toFixed(2)),
          fundingIntervalHour: c.fundingIntervalHour,
        }));
      } catch {
        scannedList = [];
      }
    }
    if (scannedList.length === 0) {
      const allTickers = this.marketData.getTickers();
      scannedList = this.config.tradingSymbols.slice(0, 20).map((sym) => {
        const t = allTickers[sym];
        const ob = this.marketData.getOrderbook(sym);
        const fSnap = this.marketData.getFundingSnapshot(sym);
        return {
          symbol: sym,
          lastPrice: t?.price ?? this.marketData.getPrice(sym),
          ret24hPct: Number((t?.change24hPct ?? 0).toFixed(2)),
          turnover24hUsdt: 0,
          spreadBps: Number((ob?.spreadBps ?? 0).toFixed(2)),
          fundingIntervalHour: fSnap?.fundingIntervalHour ?? 8,
        };
      });
    }

    // Refresh funding snapshots for open positions + top scanned candidates
    const fundingBatchSyms = Array.from(
      new Set<TradingSymbol>([
        ...openPositions.map((p) => p.symbol),
        ...scannedList.slice(0, topN).map((c) => c.symbol),
      ])
    );
    await this.marketData
      .refreshFundingSnapshotsBatch(fundingBatchSyms, this.dynamicCandidateIntervalMap)
      .catch(() => undefined);

    // 2. Project Exits at next close
    const exits: RebalancePreviewExit[] = [];
    for (const pos of openPositions) {
      const projectedBarsHeld = Math.max(
        (pos.barsHeld ?? 0) + 1,
        Math.floor(Math.max(0, nextCloseAt - pos.openedAt) / tfMs)
      );
      const fundingSnap = this.marketData.getFundingSnapshot(pos.symbol);
      const sumFunding24h = fundingSnap?.sumFunding24h ?? null;
      const fundingIntervalHour =
        fundingSnap?.fundingIntervalHour ?? pos.fundingIntervalHour ?? null;
      const cumFundingPct =
        pos.notionalUsdt > 0
          ? Number((((pos.cumulativeFundingUsdt ?? 0) / pos.notionalUsdt) * 100).toFixed(3))
          : 0;
      const hoursToDelisting = this.marketData.getHoursUntilDelisting(pos.symbol, now);

      let exitType: RebalancePreviewExit['exitType'] | null = null;
      let reason = '';

      if (delistGuardHours > 0 && hoursToDelisting !== null && hoursToDelisting <= delistGuardHours) {
        exitType = 'DELISTING_GUARD';
        reason = `Scheduled Bybit delisting in ${Math.max(0, hoursToDelisting).toFixed(1)}h (<= ${delistGuardHours}h guard)`;
      } else if (compiled && spec) {
        const candles = this.marketData.getCandles(pos.symbol, tf, 280);
        const evalRes = evaluateCustomStrategySpec({
          spec: compiled,
          candles,
          benchmarkCandles: benchCandles,
          currentSide: pos.side,
          lockoutDirection: null,
          barsHeld: projectedBarsHeld,
          fundingRate8h: fundingSnap ? fundingSnap.latestRate * 100 : null,
          sumFunding24h,
          fundingIntervalHour,
          cumPositionFundingPct: cumFundingPct,
        });
        if (evalRes.action === 'EXIT_TO_FLAT') {
          exitType = evalRes.exitReason ?? 'SIGNAL_EXIT';
          reason = evalRes.reason;
        }
      } else if (maxHoldBars !== null && projectedBarsHeld >= maxHoldBars) {
        exitType = 'TIME_STOP';
        reason = `Max hold ${maxHoldBars} bars reached`;
      }

      if (exitType) {
        exits.push({
          sleeveId: pos.sleeveId,
          symbol: pos.symbol,
          side: pos.side,
          reason,
          exitType,
          barsHeld: projectedBarsHeld,
          maxHoldBars,
          unrealizedPnlUsdt: pos.unrealizedPnl,
          sumFunding24hPct: sumFunding24h !== null ? Number((sumFunding24h * 100).toFixed(4)) : null,
          cumFundingPct,
          fundingIntervalHour,
          hoursToDelisting,
        });
      }
    }

    const availableSlotsAfterExits = Math.max(0, maxConcurrent - (openPositions.length - exits.length));
    let remainingSlots = availableSlotsAfterExits;

    // 3. Evaluate ranked candidates
    const minFunding24hSkipEntry = spec?.rules.filters.minFunding24hSkipEntry ?? null;
    const candidates: RebalancePreviewCandidate[] = [];
    for (let i = 0; i < scannedList.length; i += 1) {
      const c = scannedList[i];
      const fSnap = this.marketData.getFundingSnapshot(c.symbol);
      const sumFunding24h = fSnap?.sumFunding24h ?? null;
      const sumFunding24hPct = sumFunding24h !== null ? Number((sumFunding24h * 100).toFixed(4)) : null;
      const historyBars = this.marketData.getClosedCandleCount(c.symbol, tf);
      const hoursToDelisting = this.marketData.getHoursUntilDelisting(c.symbol, now);
      const liveObSpread = this.marketData.getSpreadBps(c.symbol);
      const effectiveSpreadBps = liveObSpread > 0 ? liveObSpread : c.spreadBps;
      const isAlreadyOpen = openBySymbol.has(c.symbol);

      let status: RebalancePreviewCandidate['status'] = 'SIGNAL_INACTIVE';
      let detail = 'Waiting for signal confirmation';

      if (isAlreadyOpen) {
        status = 'ALREADY_OPEN';
        detail = 'Active position already open';
      } else if (delistGuardHours > 0 && hoursToDelisting !== null && hoursToDelisting <= delistGuardHours) {
        status = 'FILTERED_DELISTING';
        detail = `Delisting in ${Math.max(0, hoursToDelisting).toFixed(1)}h`;
      } else if (maxEntrySpreadBps > 0 && effectiveSpreadBps > maxEntrySpreadBps) {
        status = 'FILTERED_SPREAD';
        detail = `Spread ${effectiveSpreadBps.toFixed(1)} bps > ${maxEntrySpreadBps} bps guard`;
      } else if (minHistoryBars > 0 && historyBars > 0 && historyBars < minHistoryBars) {
        status = 'FILTERED_HISTORY';
        detail = `${historyBars}/${minHistoryBars} closed ${tf} bars`;
      } else if (!benchmarkGatePassed) {
        status = 'FILTERED_BENCHMARK';
        detail = `${benchmarkSym} 24h ${benchmarkRet24hPct?.toFixed(2) ?? 'n/a'}% < 0%`;
      } else if (
        minFunding24hSkipEntry !== null &&
        sumFunding24h !== null &&
        sumFunding24h < minFunding24hSkipEntry
      ) {
        status = 'FILTERED_FUNDING';
        detail = `24h funding ${sumFunding24hPct?.toFixed(3)}% < ${(minFunding24hSkipEntry * 100).toFixed(2)}%`;
      } else if (i >= topN) {
        status = 'SIGNAL_INACTIVE';
        detail = `Outside Top-${topN} cutoff (rank #${i + 1})`;
      } else if (remainingSlots <= 0) {
        status = 'SLOTS_FULL';
        detail = `All ${maxConcurrent} concurrent slots occupied`;
      } else {
        status = 'WOULD_ENTER';
        detail =
          spec?.universe.rankBy === 'LOSER_RET_24H'
            ? `Top-${topN} loser · SHORT slot available`
            : 'Eligible for entry';
        remainingSlots -= 1;
      }

      candidates.push({
        rank: i + 1,
        symbol: c.symbol,
        lastPrice: c.lastPrice,
        ret24hPct: c.ret24hPct,
        turnover24hUsdt: c.turnover24hUsdt,
        spreadBps: Number(effectiveSpreadBps.toFixed(2)),
        sumFunding24hPct,
        fundingIntervalHour: fSnap?.fundingIntervalHour ?? c.fundingIntervalHour,
        historyBars,
        minHistoryBars,
        hoursToDelisting,
        status,
        detail,
      });
    }

    // 4. Project Spot BTC Collateral Overlay Rebalance
    const wallet = this.executionService.getWalletSnapshot();
    const overlay = spec?.spotCollateralOverlay;
    let spotOverlayPreview: RebalancePreviewResponse['spotOverlay'] = null;
    if (overlay?.enabled) {
      const btcPrice = this.marketData.getPrice(overlay.symbol);
      const lastSpotTs =
        this.lastSpotRebalanceAt ||
        (typeof this.executionService.getPersistedLastSpotRebalanceAt === 'function'
          ? this.executionService.getPersistedLastSpotRebalanceAt()
          : 0);
      const isDueAtNextClose = isSpotRebalanceDue(lastSpotTs, nextCloseAt, overlay.rebalanceFreq);
      const spotBtcQty = wallet.btcSpotQty ?? 0;
      const btcValueUsdt = wallet.btcSpotValueUsdt ?? spotBtcQty * btcPrice;
      const usdtCash = (wallet.usdtWalletBalance ?? 0) - (wallet.usdtBorrowBalance ?? 0);
      const totalEq = wallet.totalEquityUsdt > 0 ? wallet.totalEquityUsdt : btcValueUsdt + usdtCash;
      const currentWeightPct = totalEq > 0 ? Number(((btcValueUsdt / totalEq) * 100).toFixed(1)) : 0;
      const plan =
        btcPrice > 0
          ? computeSpotCollateralRebalance({
              spotBtcQty,
              btcPrice,
              usdtCashBalance: usdtCash,
              targetWeight: overlay.targetWeight,
              spotFeeBps: overlay.spotFeeBps ?? 10,
            })
          : null;

      spotOverlayPreview = {
        enabled: true,
        symbol: overlay.symbol,
        rebalanceFreq: overlay.rebalanceFreq,
        isDueAtNextClose,
        currentWeightPct,
        targetWeightPct: Number((overlay.targetWeight * 100).toFixed(1)),
        projectedAction: plan?.action ?? 'HOLD',
        projectedDeltaBtc: plan?.tradeBtcQty ?? 0,
        projectedDeltaUsdt: plan?.tradeNotionalUsdt ?? 0,
        usdtBorrowUsdt: wallet.usdtBorrowBalance ?? 0,
        lastRebalanceAt: lastSpotTs,
      };
    }

    // 5. Guardrails Summary
    const warnings: string[] = [];
    const mmr = wallet.accountMmRatePct ?? null;
    if (mmr !== null && mmr >= (this.config.utaMaxMmRatePct ?? 65) * 0.8) {
      warnings.push(
        `UTA MMR is ${mmr.toFixed(1)}% (auto-deleverage triggers at ${this.config.utaMaxMmRatePct ?? 65}%)`
      );
    }
    if (
      (this.config.utaMaxBorrowUsdt ?? 0) > 0 &&
      (wallet.usdtBorrowBalance ?? 0) >= (this.config.utaMaxBorrowUsdt ?? 0) * 0.8
    ) {
      warnings.push(
        `USDT borrow $${(wallet.usdtBorrowBalance ?? 0).toFixed(2)} approaching cap $${(this.config.utaMaxBorrowUsdt ?? 0).toFixed(2)}`
      );
    }
    for (const ex of exits) {
      if (ex.exitType === 'DELISTING_GUARD') {
        warnings.push(`${ex.symbol} has scheduled Bybit delisting within ${delistGuardHours}h`);
      }
    }

    return {
      accountId: this.getAccountId(),
      accountName: this.accountName,
      mode: this.config.mode,
      strategyName: spec?.name ?? this.config.preset,
      timeframe: tf,
      generatedAt: now,
      nextCloseAt,
      benchmarkSymbol: benchmarkSym,
      benchmarkRet24hPct,
      benchmarkGatePassed,
      openPositionsCount: openPositions.length,
      projectedExitsCount: exits.length,
      maxConcurrentPositions: maxConcurrent,
      availableSlotsAfterExits,
      exits,
      candidates,
      spotOverlay: spotOverlayPreview,
      guardrails: {
        accountImRatePct: wallet.accountImRatePct ?? null,
        accountMmRatePct: mmr,
        utaMaxMmRatePct: this.config.utaMaxMmRatePct ?? 65,
        utaMaxBorrowUsdt: this.config.utaMaxBorrowUsdt ?? 0,
        delistingGuardHours: delistGuardHours,
        maxEntrySpreadBps,
        autoDeleverageEnabled: this.config.autoDeleverageEnabled !== false,
        warnings,
      },
    };
  }

  public getPrimaryTimeframe(): Timeframe {
    return this.activeCompiledSpec?.spec.universe.timeframe ?? '4H';
  }

  public computeKpis(): PortfolioKpis {
    const positions = this.execRepo.getPositions((sym) => this.marketData.getPrice(sym));
    const trades = this.execRepo.getTrades({ limit: 1000 });
    const history = this.portfolioRepo.getEquityHistory(365);

    const totalEquity = this.getTotalEquity();
    const unrealizedPnl = Number(positions.reduce((a, p) => a + p.unrealizedPnl, 0).toFixed(2));
    const dailyPnl = Number((totalEquity - this.dayStartEquity).toFixed(2));
    const dailyPnlPct =
      this.dayStartEquity > 0 ? Number(((dailyPnl / this.dayStartEquity) * 100).toFixed(2)) : 0;
    const grossNotional = positions.reduce((a, p) => a + p.notionalUsdt, 0);
    const activeGrossLeverage =
      totalEquity > 0 ? Number((grossNotional / totalEquity).toFixed(2)) : 0;

    const wins = trades.filter((t) => t.netPnl > 0);
    const losses = trades.filter((t) => t.netPnl <= 0);
    const winRatePct =
      trades.length > 0 ? Number(((wins.length / trades.length) * 100).toFixed(1)) : 0;
    const grossWins = wins.reduce((a, t) => a + t.netPnl, 0);
    const grossLosses = Math.abs(losses.reduce((a, t) => a + t.netPnl, 0));
    const profitFactor =
      grossLosses > 0 ? Number((grossWins / grossLosses).toFixed(2)) : grossWins > 0 ? 9.99 : 0;
    const maxDrawdownPct = history.reduce((m, h) => Math.max(m, h.drawdownPct), 0);

    return {
      totalEquity,
      startingEquity: this.startingEquity,
      dailyPnl,
      dailyPnlPct,
      unrealizedPnl,
      cumulativeFundingUsdt: Number(this.execRepo.getCumulativeFundingUsdt().toFixed(2)),
      activeGrossLeverage,
      winRatePct,
      totalTrades: trades.length,
      profitFactor,
      maxDrawdownPct: Number(maxDrawdownPct.toFixed(2)),
      nextCandleCloseMs: getNextCandleCloseMs(Date.now(), this.getPrimaryTimeframe()),
    };
  }

  public getDashboardState(): DashboardState {
    const positions = this.execRepo.getPositions((sym) => this.marketData.getPrice(sym));
    const posBySleeve = new Map(positions.map((p) => [p.sleeveId, p]));
    const sleeves = this.execRepo.getSleeves().map((s) => ({
      ...s,
      unrealizedPnl: posBySleeve.get(s.id)?.unrealizedPnl ?? 0,
    }));

    const agentSummary = this.getAgentDeskSummary?.() ?? {
      agentRuns: [],
      pendingProposalCount: 0,
    };

    return {
      selectedAccountId: this.getAccountId(),
      selectedAccountName: this.accountName,
      isConsolidated: false,
      activeAccount: null,
      accounts: [],
      config: this.getConfig(),
      kpis: this.computeKpis(),
      wallet: this.executionService.getWalletSnapshot(),
      wsHealth: this.marketData.getWsHealth(),
      tickers: this.marketData.getTickers(),
      orderbooks: this.marketData.getOrderbooks(),
      sleeves,
      positions,
      netExposures: this.executionService.getNetSymbolExposures(),
      recentOrders: this.execRepo.getRecentOrders(80),
      recentFills: this.execRepo.getRecentFills(80),
      executionStats: this.executionService.getExecutionStats(),
      fundingEvents: this.execRepo.getFundingEvents(80),
      recentTrades: this.execRepo.getTrades({ limit: 100 }),
      equityHistory: this.portfolioRepo.getEquityHistory(200),
      monthlyReturns: this.portfolioRepo.getMonthlyReturns(this.startingEquity),
      dailyReturns: this.portfolioRepo.getDailyReturns(this.startingEquity),
      recentLogs: this.portfolioRepo.getRecentLogs(100),
      agentRuns: agentSummary.agentRuns,
      pendingProposalCount: agentSummary.pendingProposalCount,
      alertRules: [],
      customStrategies: [],
      serverTime: Date.now(),
    };
  }

  public getChartPayload(symbol: TradingSymbol, timeframe?: Timeframe): ChartPayload {
    const matchingSleeve = this.execRepo.getSleeves().find((s) => s.symbol === symbol);
    const effectiveTf =
      timeframe ??
      matchingSleeve?.timeframe ??
      (symbol === 'BTCUSDT' ? this.config.btcTimeframeOverride : '4H');
    const candles = this.marketData.getCandles(symbol, effectiveTf, 260);
    const indicators = computeSeriesIndicators(candles);
    const activePositions = this.execRepo
      .getPositions((sym) => this.marketData.getPrice(sym))
      .filter((p) => p.symbol === symbol);
    const trades = this.execRepo.getTrades({ symbol, limit: 80 });

    return {
      accountId: this.getAccountId(),
      symbol,
      timeframe: effectiveTf,
      candles,
      indicators,
      activePositions,
      trades,
    };
  }

  public markBotPaused(): void {
    this.config = { ...this.config, botPaused: true };
    this.persistConfig();
    this.onStateChanged?.();
  }

  public resetPaperLedger(initialPaperEquity: number): void {
    if (this.config.mode !== 'PAPER') {
      throw new Error('Paper ledger reset is only allowed for accounts running in PAPER mode');
    }
    this.executionService.shutdown();
    this.execRepo.clearPaperAccountData();
    this.portfolioRepo.clearEquitySnapshots();

    const now = Date.now();
    this.startingEquity = initialPaperEquity;
    this.dayStartEquity = initialPaperEquity;
    this.dayStartDate = getUtcDateString(now);
    this.config = {
      ...this.config,
      dailyDrawdownTripped: false,
      lastRebalanceAt: now,
    };

    const freshSleeves =
      this.config.preset === 'CUSTOM_STRATEGY' && this.activeCompiledSpec
        ? buildSleevesForCustomStrategy(
            this.activeCompiledSpec.spec,
            initialPaperEquity,
            this.config.tradingSymbols
          )
        : buildSleevesForPreset(
            this.config.preset,
            initialPaperEquity,
            this.config.btcTimeframeOverride,
            this.config.tradingSymbols
          );
    this.execRepo.replaceSleeves(freshSleeves);
    if (
      this.config.preset === 'CUSTOM_STRATEGY' &&
      this.activeCompiledSpec?.spec.spotCollateralOverlay?.enabled &&
      typeof this.executionService.initPaperSpotCollateral === 'function'
    ) {
      this.executionService.initPaperSpotCollateral(
        initialPaperEquity,
        this.activeCompiledSpec.spec.spotCollateralOverlay
      );
    } else if (typeof this.executionService.clearPaperSpotCollateral === 'function') {
      this.executionService.clearPaperSpotCollateral();
    }
    this.persistConfig();
    this.refreshAllSleeveIndicators();
    this.recordEquitySnapshot();
    this.log(
      'RISK',
      'PaperReset',
      `Reset PAPER ledger for "${this.accountName}" to $${initialPaperEquity.toFixed(2)} across ${freshSleeves.length} sleeves`
    );
    this.onStateChanged?.();
  }

  public shutdown(): void {
    if (this.rebalanceTimer) {
      clearInterval(this.rebalanceTimer);
      this.rebalanceTimer = null;
    }
  }
}
