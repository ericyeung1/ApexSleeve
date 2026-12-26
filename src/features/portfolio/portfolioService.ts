import crypto from 'crypto';
import type { StrategySpec } from '../../../shared/schemas/strategySpec';
import {
  SymbolSchema,
  type AgentRun,
  type BotConfig,
  type Candle,
  type ChartPayload,
  type DashboardState,
  type EngineType,
  type OrderMode,
  type PortfolioKpis,
  type PresetName,
  type SleeveState,
  type SystemLog,
  type SystemLogLevel,
  type Timeframe,
  type TradingMode,
  type TradingSymbol,
  type UpdateBotConfigInput,
} from '../../../shared/schemas/trading';
import { validateWebhookUrl } from '../alerts/alertService';
import type { ExecutionRepository } from '../execution/executionRepository';
import type { ExecutionService } from '../execution/executionService';
import { allocateFundingAcrossSleeves } from '../execution/liveExecutionMath';
import {
  timeframeToMs,
  TRACKED_SYMBOLS,
  type MarketDataService,
} from '../market-data/marketDataService';
import {
  checkDailyDrawdownBreaker,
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
import type { PortfolioRepository } from './portfolioRepository';

function getUtcDateString(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

function getNext4hCloseMs(nowMs: number): number {
  const intervalMs = 4 * 60 * 60 * 1000;
  return (Math.floor(nowMs / intervalMs) + 1) * intervalMs;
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
  private getAgentDeskSummary?: () => { agentRuns: AgentRun[]; pendingProposalCount: number };
  private rebalanceTimer: NodeJS.Timeout | null = null;
  private activeCompiledSpec: CompiledStrategySpec | null = null;
  private lastSpotRebalanceAt: number = 0;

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
        botPaused: false,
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

    const totalEq = this.getTotalEquity();
    const customSleeves = buildSleevesForCustomStrategy(spec, totalEq, supportedSymbols);

    // Keep exact spec risk parameters (1:1 parity with Strategy Lab; no silent clamping!)
    const effectiveSlMin = spec.risk.slMinPct;
    const effectiveSlMax = Math.max(effectiveSlMin + 0.1, spec.risk.slMaxPct);

    this.activeCompiledSpec = compiled;
    this.config = {
      ...this.config,
      preset: 'CUSTOM_STRATEGY',
      riskProfile: 'CUSTOM',
      activeCustomStrategyId: spec.id,
      tradingSymbols: supportedSymbols,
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

    this.execRepo.clearAllPositions();
    this.execRepo.replaceSleeves(customSleeves);

    if (spec.spotCollateralOverlay?.enabled && this.executionService) {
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

    this.onStateChanged?.();
    return { notices };
  }

  public async refreshDynamicScannerUniverse(spec: StrategySpec): Promise<TradingSymbol[]> {
    const candidates = await this.marketData.scanDynamicUniverse({
      topN: spec.universe.topN ?? 20,
      minDailyQuoteVolumeUsdt: spec.universe.minDailyQuoteVolumeUsdt ?? 10_000_000,
      minListingAgeDays: spec.universe.minListingAgeDays ?? 5,
      maxSpreadBps: spec.universe.maxSpreadBps ?? 10,
      excludeTradFi: spec.universe.excludeTradFi ?? true,
      rankBy: spec.universe.rankBy,
    });
    const scannedSymbols = candidates.map((c) => c.symbol);
    if (scannedSymbols.length === 0) return this.config.tradingSymbols;

    // Keep any currently open position symbols so active positions stay monitored until exit
    const openSymbols = this.execRepo
      .getPositions((sym) => this.marketData.getPrice(sym))
      .map((p) => p.symbol);
    const mergedSymbols = Array.from(new Set([...openSymbols, ...scannedSymbols]));

    const toLoad = Array.from(
      new Set([...mergedSymbols, spec.universe.benchmarkSymbol as TradingSymbol])
    );
    this.marketData.ensureSymbolsLoaded(toLoad, spec.universe.timeframe);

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
      `Scanned Bybit linear perps -> selected ${candidates.length} candidates -> tracking ${mergedSymbols.length} symbols (rankBy=${spec.universe.rankBy})`
    );
    this.onStateChanged?.();
    return mergedSymbols;
  }

  public deactivateCustomStrategy(fallbackPreset: PresetName = '8Sleeve_Dual'): void {
    const prevId = this.config.activeCustomStrategyId;
    this.activeCompiledSpec = null;
    this.executionService?.clearPaperSpotCollateral();
    if (this.config.preset === 'CUSTOM_STRATEGY' || prevId !== null) {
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

  public setPaused(paused: boolean): BotConfig {
    this.config = { ...this.config, botPaused: paused };
    this.persistConfig();
    this.log(
      'RISK',
      'AccountControl',
      `${paused ? 'Paused' : 'Resumed'} automated strategy execution for ${this.accountName}`
    );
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
    hooks: { onStateChanged: () => void; onLogAppended: (log: SystemLog) => void }
  ): void {
    this.executionService = executionService;
    this.onStateChanged = hooks.onStateChanged;
    this.onLogAppended = hooks.onLogAppended;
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
   * Called strictly when a confirmed closed candle arrives for (symbol, timeframe).
   */
  public async onConfirmedClosedCandle(candle: Candle): Promise<void> {
    // Refresh DYNAMIC_TOP_N universe & Spot BTC rebalance on benchmark close BEFORE sleeve checks
    // (benchmarkSymbol e.g. BTCUSDT may not itself be inside the scanned Top-N loser sleeves!)
    let isBenchmarkClose = false;
    if (this.activeCompiledSpec) {
      const spec = this.activeCompiledSpec.spec;
      const benchmarkSym = spec.universe.benchmarkSymbol || 'BTCUSDT';
      isBenchmarkClose =
        candle.symbol === benchmarkSym && candle.timeframe === spec.universe.timeframe;
      if (isBenchmarkClose && spec.universe.symbolMode === 'DYNAMIC_TOP_N') {
        try {
          await this.refreshDynamicScannerUniverse(spec);
        } catch (err) {
          this.log(
            'WARN',
            'DynamicScanner',
            `Scheduled scanner refresh failed on ${candle.symbol} close: ${err instanceof Error ? err.message : 'unknown'}`
          );
        }
      }
    }

    const sleeves = this.execRepo
      .getSleeves()
      .filter((s) => s.symbol === candle.symbol && s.timeframe === candle.timeframe);

    if (sleeves.length === 0) {
      if (isBenchmarkClose && this.activeCompiledSpec) {
        const spec = this.activeCompiledSpec.spec;
        if (
          spec.spotCollateralOverlay?.enabled &&
          isSpotRebalanceDue(
            this.lastSpotRebalanceAt ?? 0,
            candle.closeTime,
            spec.spotCollateralOverlay.rebalanceFreq
          )
        ) {
          this.lastSpotRebalanceAt = candle.closeTime;
          void this.executionService
            .rebalanceSpotCollateral(spec.spotCollateralOverlay, candle.close)
            .catch((err) => {
              this.log(
                'WARN',
                'SpotCollateral',
                `Scheduled Spot BTC rebalance failed: ${err instanceof Error ? err.message : 'unknown'}`
              );
            });
        }
        this.checkAndUpdateDrawdownBreaker();
        this.recordEquitySnapshot();
        this.onStateChanged?.();
      }
      return;
    }

    const candles = this.marketData.getCandles(candle.symbol, candle.timeframe, 280);
    const series = computeSeriesIndicators(candles);
    const latest = series.at(-1);
    if (!latest) return;

    const btcCandles = this.marketData.getCandles('BTCUSDT', candle.timeframe, 280);
    const btcLatest = computeSeriesIndicators(btcCandles).at(-1);

    for (const sleeve of sleeves) {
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
        } else if (
          (evalRes.action === 'OPEN_LONG' || evalRes.action === 'OPEN_SHORT') &&
          !currentPos
        ) {
          const openCount = this.execRepo.getPositions((sym) => this.marketData.getPrice(sym)).length;
          if (openCount >= spec.universe.maxConcurrentPositions) {
            this.log(
              'RISK',
              'StrategyEngine',
              `${sleeve.symbol}: ${spec.name} entry skipped — maxConcurrentPositions (${spec.universe.maxConcurrentPositions}) reached`
            );
            continue;
          }

          const refreshed = this.execRepo.getSleeveById(sleeve.id);
          const effectiveAtr = latest.atr14 ?? execPrice * 0.02;
          if (refreshed && (latest.atr14 !== null || evalRes.slPct !== null)) {
            await this.executionService.openSleevePosition({
              sleeve: refreshed,
              side: evalRes.action === 'OPEN_LONG' ? 'LONG' : 'SHORT',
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
          }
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
      } else if (
        (decision.action === 'OPEN_LONG' || decision.action === 'OPEN_SHORT') &&
        !currentPos &&
        latest.atr14 !== null
      ) {
        const refreshed = this.execRepo.getSleeveById(sleeve.id);
        if (refreshed) {
          await this.executionService.openSleevePosition({
            sleeve: refreshed,
            side: decision.action === 'OPEN_LONG' ? 'LONG' : 'SHORT',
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
        }
      }
    }

    // Trigger Spot BTC collateral rebalance on benchmark close (scanner already refreshed above)
    if (isBenchmarkClose && this.activeCompiledSpec) {
      const spec = this.activeCompiledSpec.spec;
      if (
        spec.spotCollateralOverlay?.enabled &&
        isSpotRebalanceDue(
          this.lastSpotRebalanceAt ?? 0,
          candle.closeTime,
          spec.spotCollateralOverlay.rebalanceFreq
        )
      ) {
        this.lastSpotRebalanceAt = candle.closeTime;
        void this.executionService
          .rebalanceSpotCollateral(spec.spotCollateralOverlay, candle.close)
          .catch((err) => {
            this.log(
              'WARN',
              'SpotCollateral',
              `Scheduled Spot BTC rebalance failed: ${err instanceof Error ? err.message : 'unknown'}`
            );
          });
      }
    }

    this.checkAndUpdateDrawdownBreaker();
    this.recordEquitySnapshot();
    this.onStateChanged?.();
  }

  public checkAndUpdateDrawdownBreaker(): void {
    const today = getUtcDateString(Date.now());
    const totalEquity = this.getTotalEquity();
    if (today !== this.dayStartDate) {
      this.dayStartDate = today;
      this.dayStartEquity = totalEquity;
      this.config.dailyDrawdownTripped = false;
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
        this.log(
          'WARN',
          'RiskBreaker',
          `Daily drawdown threshold reached (-${check.drawdownPct}% >= -${this.config.maxDailyDrawdownPct}%), but auto-flatten/entry-halt is disabled for Spot-collateral strategy.`
        );
        return;
      }
      this.config.dailyDrawdownTripped = true;
      this.persistConfig();
      this.log(
        'RISK',
        'RiskBreaker',
        `Max Daily Drawdown Breaker TRIPPED (-${check.drawdownPct}% >= -${this.config.maxDailyDrawdownPct}%). New entries paused.`
      );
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
    if (patch.discordWebhookUrl !== undefined) {
      const check = validateWebhookUrl(patch.discordWebhookUrl);
      if (!check.valid) {
        throw new Error(check.reason ?? 'Invalid webhook URL');
      }
    }

    const prevPreset = this.config.preset;
    const prevBtcTf = this.config.btcTimeframeOverride;
    const prevSymbols = this.config.tradingSymbols ?? [...TRACKED_SYMBOLS];

    let nextTradingSymbols = prevSymbols;
    if (patch.tradingSymbols) {
      const deduped: TradingSymbol[] = [];
      for (const s of patch.tradingSymbols) {
        if (!deduped.includes(s)) deduped.push(s);
      }
      if (deduped.length < 1 || deduped.length > 200) {
        throw new Error('Select between 1 and 200 trading pairs per account');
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
      this.activeCompiledSpec = null;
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
      const templateSleeves = buildSleevesForPreset(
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
    this.config = { ...this.config, dailyDrawdownTripped: false, botPaused: false };
    this.dayStartEquity = this.getTotalEquity();
    this.dayStartDate = getUtcDateString(Date.now());
    this.persistConfig();
    this.log('RISK', 'RiskBreaker', 'Daily drawdown breaker manually reset and bot resumed');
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
      if (isFirstOfMonth && differentMonth) {
        this.rebalanceSleeves('MONTHLY_AUTO');
      }

      const overlay = this.activeCompiledSpec?.spec.spotCollateralOverlay;
      if (
        overlay?.enabled &&
        isSpotRebalanceDue(this.lastSpotRebalanceAt || this.config.lastRebalanceAt, nowMs, overlay.rebalanceFreq)
      ) {
        this.lastSpotRebalanceAt = nowMs;
        void this.executionService.rebalanceSpotCollateral(overlay).catch((err) => {
          this.log(
            'WARN',
            'SpotCollateral',
            `Timer Spot BTC rebalance failed: ${err instanceof Error ? err.message : 'unknown'}`
          );
        });
      }
    }, 60 * 60 * 1000);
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
      nextCandleCloseMs: getNext4hCloseMs(Date.now()),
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

    const freshSleeves = buildSleevesForPreset(
      this.config.preset,
      initialPaperEquity,
      this.config.btcTimeframeOverride,
      this.config.tradingSymbols
    );
    this.execRepo.replaceSleeves(freshSleeves);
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
