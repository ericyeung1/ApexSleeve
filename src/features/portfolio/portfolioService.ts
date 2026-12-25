import crypto from 'crypto';
import type {
  AgentRun,
  BotConfig,
  Candle,
  ChartPayload,
  DashboardState,
  EngineType,
  PortfolioKpis,
  PresetName,
  SleeveState,
  SystemLog,
  SystemLogLevel,
  Timeframe,
  TradingMode,
  TradingSymbol,
  UpdateBotConfigInput,
} from '../../../shared/schemas/trading';
import { validateWebhookUrl } from '../alerts/alertService';
import type { ExecutionRepository } from '../execution/executionRepository';
import type { ExecutionService } from '../execution/executionService';
import { allocateFundingAcrossSleeves } from '../execution/liveExecutionMath';
import { TRACKED_SYMBOLS, type MarketDataService } from '../market-data/marketDataService';
import { checkDailyDrawdownBreaker } from '../risk/riskMath';
import {
  computeSeriesIndicators,
  evaluateSleeveSignal,
} from '../strategy-engine/indicators';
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
  btcTimeframe: Timeframe
): SleeveState[] {
  const specs: Array<{ symbol: TradingSymbol; engine: EngineType }> = [];
  for (const symbol of TRACKED_SYMBOLS) {
    specs.push({ symbol, engine: 'KELTNER_BREAKOUT' });
    if (preset === '8Sleeve_Dual') {
      specs.push({ symbol, engine: 'SUPERTREND_EMA200' });
    }
  }

  const perSleeve = Number((totalEquity / specs.length).toFixed(2));
  return specs.map(({ symbol, engine }) => {
    const shortEngine = engine === 'KELTNER_BREAKOUT' ? 'KELTNER' : 'SUPERTREND';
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
    };
  });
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

  constructor(
    private readonly portfolioRepo: PortfolioRepository,
    private readonly execRepo: ExecutionRepository,
    private readonly marketData: MarketDataService,
    private readonly initialEnv: {
      mode: TradingMode;
      initialPaperEquity: number;
      discordWebhookUrl: string;
      telegramEnabled: boolean;
      hasBybitCredentials: boolean;
    }
  ) {
    const existing = this.portfolioRepo.getStoredConfig();
    if (existing) {
      this.config = existing.config;
      this.dayStartEquity = existing.dayStartEquity;
      this.dayStartDate = existing.dayStartDate;
      this.startingEquity = existing.startingEquity;
    } else {
      const now = Date.now();
      this.startingEquity = initialEnv.initialPaperEquity;
      this.dayStartEquity = initialEnv.initialPaperEquity;
      this.dayStartDate = getUtcDateString(now);
      this.config = {
        mode: initialEnv.mode,
        preset: '8Sleeve_Dual',
        riskProfile: 'BALANCED',
        riskPerTradePct: 6,
        maxLeverage: 5,
        slAtrMultiplier: 2.0,
        slMinDistancePct: 1.5,
        slMaxDistancePct: 12.0,
        tpRMultiple: 3.0,
        useTrailingAtrStop: false,
        trailingAtrMultiplier: 2.5,
        orderMode: 'POST_ONLY_LIMIT',
        postOnlyTimeoutSec: 20,
        postOnlyFallback: 'MARKET',
        chaseMaxAttempts: 4,
        chaseIntervalSec: 5,
        chaseMaxDriftBps: 25,
        twapSlices: 4,
        twapIntervalSec: 15,
        btcTimeframeOverride: '4H',
        maxDailyDrawdownPct: 10,
        maxGrossLeverageCap: 6,
        botPaused: false,
        dailyDrawdownTripped: false,
        lastRebalanceAt: now,
        discordWebhookUrl: initialEnv.discordWebhookUrl,
        telegramEnabled: initialEnv.telegramEnabled,
      };
      this.persistConfig();
    }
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
    let sleeves = this.execRepo.getSleeves();
    if (sleeves.length === 0) {
      sleeves = buildSleevesForPreset(
        this.config.preset,
        this.startingEquity,
        this.config.btcTimeframeOverride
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

  public refreshAllSleeveIndicators(): void {
    const sleeves = this.execRepo.getSleeves();
    for (const s of sleeves) {
      const candles = this.marketData.getCandles(s.symbol, s.timeframe, 260);
      const series = computeSeriesIndicators(candles);
      const latest = series.at(-1);
      if (!latest) continue;
      this.execRepo.updateSleeve({
        ...s,
        ema20: latest.ema20,
        atr14: latest.atr14,
        keltnerUpper: latest.keltnerUpper,
        keltnerLower: latest.keltnerLower,
        supertrendValue: latest.supertrendValue,
        supertrendDir: latest.supertrendDir,
        ema200: latest.ema200,
        rawSignal: s.engine === 'KELTNER_BREAKOUT' ? latest.rawSignalA : latest.rawSignalB,
      });
    }
  }

  /**
   * Called strictly when a confirmed closed candle arrives for (symbol, timeframe).
   */
  public async onConfirmedClosedCandle(candle: Candle): Promise<void> {
    const sleeves = this.execRepo
      .getSleeves()
      .filter((s) => s.symbol === candle.symbol && s.timeframe === candle.timeframe);

    if (sleeves.length === 0) return;

    const series = computeSeriesIndicators(
      this.marketData.getCandles(candle.symbol, candle.timeframe, 260)
    );
    const latest = series.at(-1);
    if (!latest) return;

    for (const sleeve of sleeves) {
      const currentPos = this.execRepo.getPositionBySleeveId(sleeve.id);
      const decision = evaluateSleeveSignal(
        sleeve.engine,
        latest,
        currentPos?.side ?? null,
        sleeve.lockoutDirection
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
        supertrendValue: latest.supertrendValue,
        supertrendDir: latest.supertrendDir,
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
          });
        }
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

    let nextConfig: BotConfig = {
      ...this.config,
      ...patch,
    };

    if (patch.riskProfile === 'BALANCED') {
      nextConfig = { ...nextConfig, riskPerTradePct: 6, maxLeverage: 5 };
    } else if (patch.riskProfile === 'AGGRESSIVE') {
      nextConfig = { ...nextConfig, riskPerTradePct: 10, maxLeverage: 8 };
    }

    if (nextConfig.slMinDistancePct >= nextConfig.slMaxDistancePct) {
      throw new Error('SL minimum distance must be less than maximum distance');
    }

    this.config = nextConfig;

    if (patch.preset && patch.preset !== prevPreset) {
      const totalEq = this.getTotalEquity();
      const newSleeves = buildSleevesForPreset(
        nextConfig.preset,
        totalEq,
        nextConfig.btcTimeframeOverride
      );
      this.execRepo.clearAllPositions();
      this.execRepo.replaceSleeves(newSleeves);
      this.refreshAllSleeveIndicators();
      this.log('INFO', 'Strategy', `Switched active preset to ${nextConfig.preset} (${newSleeves.length} sleeves)`);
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
    if (targetMode !== 'PAPER' && !this.initialEnv.hasBybitCredentials) {
      throw new Error(
        `Cannot switch to ${targetMode}: BYBIT_API_KEY and BYBIT_API_SECRET must be configured in server environment`
      );
    }

    this.config = { ...this.config, mode: targetMode };
    this.persistConfig();
    await this.marketData.bootstrap(targetMode);
    await this.executionService.reconcileWithExchange();
    this.log('RISK', 'ModeSwitch', `Switched trading environment to ${targetMode}`);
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
      const now = new Date();
      const last = new Date(this.config.lastRebalanceAt);
      const isFirstOfMonth = now.getUTCDate() === 1;
      const differentMonth =
        now.getUTCFullYear() !== last.getUTCFullYear() ||
        now.getUTCMonth() !== last.getUTCMonth();
      if (isFirstOfMonth && differentMonth) {
        this.rebalanceSleeves('MONTHLY_AUTO');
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
      recentLogs: this.portfolioRepo.getRecentLogs(100),
      agentRuns: agentSummary.agentRuns,
      pendingProposalCount: agentSummary.pendingProposalCount,
      serverTime: Date.now(),
    };
  }

  public getChartPayload(symbol: TradingSymbol, timeframe?: Timeframe): ChartPayload {
    const effectiveTf =
      timeframe ?? (symbol === 'BTCUSDT' ? this.config.btcTimeframeOverride : '4H');
    const candles = this.marketData.getCandles(symbol, effectiveTf, 260);
    const indicators = computeSeriesIndicators(candles);
    const activePositions = this.execRepo
      .getPositions((sym) => this.marketData.getPrice(sym))
      .filter((p) => p.symbol === symbol);
    const trades = this.execRepo.getTrades({ symbol, limit: 80 });

    return {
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

  public shutdown(): void {
    if (this.rebalanceTimer) {
      clearInterval(this.rebalanceTimer);
      this.rebalanceTimer = null;
    }
  }
}
