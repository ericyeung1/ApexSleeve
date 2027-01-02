import crypto from 'crypto';
import type {
  AccountPortfolioRefreshResult,
  BotConfig,
  ExecutionStats,
  ExitReason,
  FundingEvent,
  NetSymbolExposure,
  OrderMode,
  OrderRecord,
  OrderStatus,
  Position,
  PositionSide,
  SleeveState,
  StrategyActionCategory,
  StrategyActionOutcome,
  TradeRecord,
  TradingSymbol,
  WalletSnapshot,
} from '../../../shared/schemas/trading';
import {
  computeBybitPositionSyncPlan,
  normalizeWalletCoinHoldings,
} from '../accounts/portfolioSyncMath';
import type {
  SpotCollateralOverlay,
  StrategySizingMode,
} from '../../../shared/schemas/strategySpec';
import { getStepDecimals } from '../../../shared/utils/math';
import type { AlertService } from '../alerts/alertService';
import {
  isBybitSymbolUnavailableError,
  roundDownToStep,
  type BybitPositionSnapshot,
  type BybitPrivateExecutionEvent,
  type BybitPrivateOrderEvent,
  type BybitV5Client,
  type BybitWalletBalance,
} from '../market-data/bybitClient';
import { TRACKED_SYMBOLS, type MarketDataService } from '../market-data/marketDataService';
import {
  calculatePositionSize,
  calculateStopsAndTargets,
  checkGrossLeverageCap,
  computeSpotCollateralRebalance,
  executeKillSwitchSequence,
  roundToTickSize,
  shouldTriggerLockout,
  updateTrailingAtrStop,
  type KillSwitchReport,
} from '../risk/riskMath';
import type { ExecutionRepository } from './executionRepository';
import {
  aggregateExecutionStats,
  allocateFundingAcrossSleeves,
  applyOrderFillUpdate,
  classifyPrivateExecution,
  computeNetSymbolExposure,
  computeSlippageMetrics,
  evaluateOrderbookChaseStep,
  evaluatePostOnlyTimeout,
  planNetSymbolExecution,
  planOrphanExchangeSweep,
  planTwapSlices,
  type ExchangePositionLite,
} from './liveExecutionMath';

const BYBIT_MAKER_FEE_RATE = 0.0002; // 0.02%
const BYBIT_TAKER_FEE_RATE = 0.00055; // 0.055%
const TRAIL_PUSH_THROTTLE_MS = 5000;

function isExplicitPostOnlyRejection(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /post[\s_-]*only|ec_postonly|would immediately match|immediately execute|110009|110093|170193/i.test(
    msg
  );
}

function getEffectiveProtectiveStop(
  pos: Pick<Position, 'side' | 'stopLoss' | 'trailingStopPrice'>
): number {
  if (pos.trailingStopPrice === null || !Number.isFinite(pos.trailingStopPrice) || pos.trailingStopPrice <= 0) {
    return pos.stopLoss;
  }
  return pos.side === 'LONG'
    ? Math.max(pos.stopLoss, pos.trailingStopPrice)
    : Math.min(pos.stopLoss, pos.trailingStopPrice);
}

interface PendingPostOnlyContext {
  orderId: string;
  sleeve: SleeveState;
  side: PositionSide;
  bybitSide: 'Buy' | 'Sell';
  stopLoss: number;
  takeProfit: number | null;
  trailingStopPrice: number | null;
  slDistance: number;
  effectiveLeverage: number;
  slTriggerBy: 'MarkPrice' | 'LastPrice' | 'IndexPrice';
  tpOrderType: 'Market' | 'Limit';
  tpLimitPrice?: number;
  attachPartialTpsl: boolean;
  needsNetStopResync: boolean;
  reduceOnly: boolean;
  benchmarkPrice: number;
  currentLimitPrice: number;
  isChase: boolean;
  chaseAttempts: number;
  timer: NodeJS.Timeout;
  chaseIntervalTimer?: NodeJS.Timeout;
}

interface ActiveTwapSession {
  parentOrderId: string;
  sleeve: SleeveState;
  side: PositionSide;
  bybitSide: 'Buy' | 'Sell';
  slices: number[];
  nextSliceIdx: number;
  filledQty: number;
  weightedPriceNum: number;
  benchmarkPrice: number;
  stopLoss: number;
  takeProfit: number | null;
  trailingStopPrice: number | null;
  slDistance: number;
  effectiveLeverage: number;
  slTriggerBy: 'MarkPrice' | 'LastPrice' | 'IndexPrice';
  tpOrderType: 'Market' | 'Limit';
  tpLimitPrice?: number;
  attachPartialTpsl: boolean;
  needsNetStopResync: boolean;
  reduceOnly: boolean;
  timer: NodeJS.Timeout | null;
}

export interface HardenedKillSwitchReport extends KillSwitchReport {
  orphanPositionsSwept: number;
}

export interface ReconciliationSummary {
  reconciledCount: number;
  repairedStops: number;
  driftSymbols: TradingSymbol[];
  walletSynced: boolean;
}

function mapBybitOrderStatus(status: string): OrderStatus {
  switch (status) {
    case 'Filled':
      return 'FILLED';
    case 'PartiallyFilled':
      return 'PARTIALLY_FILLED';
    case 'Cancelled':
    case 'PartiallyFilledCanceled':
    case 'Deactivated':
      return 'CANCELLED';
    case 'Rejected':
      return 'REJECTED';
    default:
      return 'PENDING';
  }
}

export class ExecutionService {
  private readonly liveExchangePositions = new Map<TradingSymbol, ExchangePositionLite>();
  private readonly pendingPostOnly = new Map<string, PendingPostOnlyContext>();
  private readonly activeTwapSessions = new Map<string, ActiveTwapSession>();
  private readonly lastTrailPushAt = new Map<string, number>();
  private readonly handledStopTriggerOrders = new Map<
    string,
    {
      sleeveId: string;
      expectedQty: number;
      filledQty: number;
      weightedPriceSum: number;
      totalFee: number;
      completed: boolean;
      updatedAt: number;
    }
  >();
  private paperSpotOverlay: {
    enabled: boolean;
    symbol: TradingSymbol;
    btcQty: number;
    usdtCash: number;
    targetWeight: number;
    btcHaircutPct: number;
    usdtBorrowAprPct: number;
    spotFeeBps: number;
    lastRebalanceAt: number;
    lastBorrowAccrualAt: number;
    lastFundingSettleAt: number;
  } | null = null;
  private persistedLastSpotRebalanceAt: number = 0;
  private reentryLockoutResolver: () => boolean = () => true;
  private defaultTpOrderTypeResolver: () => 'Market' | 'Limit' = () => 'Limit';
  private defaultMarginModeResolver: () => 'CROSS' | 'ISOLATED' = () => 'ISOLATED';
  private onStateChanged?: () => void;
  private onActionRecorded?: (event: {
    category: StrategyActionCategory;
    actionType: string;
    outcome: StrategyActionOutcome;
    symbol?: string | null;
    side?: PositionSide | null;
    summary: string;
    details?: Record<string, unknown> | null;
  }) => void;

  constructor(
    private readonly execRepo: ExecutionRepository,
    private readonly marketData: MarketDataService,
    private readonly bybit: BybitV5Client,
    private readonly alerts: AlertService,
    private readonly getConfig: () => BotConfig,
    private readonly getTotalEquity: () => number,
    private readonly log: (
      level: 'INFO' | 'WARN' | 'ERROR' | 'TRADE' | 'RISK',
      component: string,
      message: string,
      meta?: Record<string, unknown>
    ) => void
  ) {
    this.hydratePersistedSpotOverlay();
  }

  private hydratePersistedSpotOverlay(): void {
    try {
      const saved = this.execRepo.getSpotOverlayState();
      if (!saved) return;
      this.persistedLastSpotRebalanceAt = saved.lastSpotRebalanceAt || 0;
      if (saved.enabled && (saved.paperBtcQty > 0 || saved.paperUsdtCash !== 0)) {
        this.paperSpotOverlay = {
          enabled: true,
          symbol: saved.symbol,
          btcQty: saved.paperBtcQty,
          usdtCash: saved.paperUsdtCash,
          targetWeight: saved.targetWeight,
          btcHaircutPct: saved.btcHaircutPct,
          usdtBorrowAprPct: saved.usdtBorrowAprPct,
          spotFeeBps: saved.spotFeeBps,
          lastRebalanceAt: saved.lastSpotRebalanceAt,
          lastBorrowAccrualAt: saved.lastBorrowAccrualAt,
          lastFundingSettleAt: saved.lastFundingSettleAt,
        };
      }
    } catch {
      // Ignore during legacy/in-memory DB bootstrap before migration
    }
  }

  private persistSpotOverlayState(override?: {
    enabled: boolean;
    symbol: TradingSymbol;
    targetWeight: number;
    btcHaircutPct: number;
    usdtBorrowAprPct: number;
    spotFeeBps: number;
    paperBtcQty: number;
    paperUsdtCash: number;
    lastSpotRebalanceAt: number;
    lastBorrowAccrualAt: number;
    lastFundingSettleAt: number;
  }): void {
    const state =
      override ??
      (this.paperSpotOverlay
        ? {
            enabled: this.paperSpotOverlay.enabled,
            symbol: this.paperSpotOverlay.symbol,
            targetWeight: this.paperSpotOverlay.targetWeight,
            btcHaircutPct: this.paperSpotOverlay.btcHaircutPct,
            usdtBorrowAprPct: this.paperSpotOverlay.usdtBorrowAprPct,
            spotFeeBps: this.paperSpotOverlay.spotFeeBps,
            paperBtcQty: this.paperSpotOverlay.btcQty,
            paperUsdtCash: this.paperSpotOverlay.usdtCash,
            lastSpotRebalanceAt: this.paperSpotOverlay.lastRebalanceAt,
            lastBorrowAccrualAt: this.paperSpotOverlay.lastBorrowAccrualAt,
            lastFundingSettleAt: this.paperSpotOverlay.lastFundingSettleAt,
          }
        : null);
    if (!state) return;
    try {
      this.execRepo.saveSpotOverlayState({ ...state, updatedAt: Date.now() });
    } catch {
      // Ignore if test mock repo does not back SQLite table
    }
  }

  public setReentryLockoutResolver(resolver: () => boolean): void {
    this.reentryLockoutResolver = resolver;
  }

  public setDefaultTpOrderTypeResolver(resolver: () => 'Market' | 'Limit'): void {
    this.defaultTpOrderTypeResolver = resolver;
  }

  public setDefaultMarginModeResolver(resolver: () => 'CROSS' | 'ISOLATED'): void {
    this.defaultMarginModeResolver = resolver;
  }

  private hasInFlightOrderForSleeve(sleeveId: string): boolean {
    for (const ctx of this.pendingPostOnly.values()) {
      if (ctx.sleeve.id === sleeveId) return true;
    }
    for (const twap of this.activeTwapSessions.values()) {
      if (twap.sleeve.id === sleeveId) return true;
    }
    return false;
  }

  public getPersistedLastSpotRebalanceAt(): number {
    return this.paperSpotOverlay?.lastRebalanceAt || this.persistedLastSpotRebalanceAt;
  }

  public recordSpotRebalanceTimestamp(timestamp: number, overlay?: SpotCollateralOverlay): void {
    this.persistedLastSpotRebalanceAt = timestamp;
    if (this.paperSpotOverlay) {
      this.paperSpotOverlay.lastRebalanceAt = timestamp;
      this.persistSpotOverlayState();
      return;
    }
    if (overlay) {
      const existing = this.execRepo.getSpotOverlayState();
      this.persistSpotOverlayState({
        enabled: overlay.enabled,
        symbol: overlay.symbol,
        targetWeight: overlay.targetWeight,
        btcHaircutPct: overlay.btcHaircutPct ?? 5.0,
        usdtBorrowAprPct: overlay.usdtBorrowAprPct ?? 12.0,
        spotFeeBps: overlay.spotFeeBps ?? 10.0,
        paperBtcQty: existing?.paperBtcQty ?? 0,
        paperUsdtCash: existing?.paperUsdtCash ?? 0,
        lastSpotRebalanceAt: timestamp,
        lastBorrowAccrualAt: existing?.lastBorrowAccrualAt ?? timestamp,
        lastFundingSettleAt: existing?.lastFundingSettleAt ?? timestamp,
      });
    }
  }

  public getPaperSpotOverlayEquityUsdt(): number | null {
    if (this.getConfig().mode !== 'PAPER' || !this.paperSpotOverlay?.enabled) {
      return null;
    }
    const btcPrice = this.marketData.getPrice(this.paperSpotOverlay.symbol);
    const btcValueUsdt = this.paperSpotOverlay.btcQty * btcPrice;
    const positions = this.execRepo.getPositions((sym) => this.marketData.getPrice(sym));
    const unrealized = positions.reduce((s, p) => s + p.unrealizedPnl, 0);
    return Number((btcValueUsdt + this.paperSpotOverlay.usdtCash + unrealized).toFixed(2));
  }

  public setStateChangeListener(listener: () => void): void {
    this.onStateChanged = listener;
  }

  public setActionRecorder(
    recorder: (event: {
      category: StrategyActionCategory;
      actionType: string;
      outcome: StrategyActionOutcome;
      symbol?: string | null;
      side?: PositionSide | null;
      summary: string;
      details?: Record<string, unknown> | null;
    }) => void
  ): void {
    this.onActionRecorded = recorder;
  }

  public getBybitClient(): BybitV5Client {
    return this.bybit;
  }

  public getActiveAlgoCount(): number {
    return this.pendingPostOnly.size + this.activeTwapSessions.size;
  }

  public getExecutionStats(): ExecutionStats {
    const fills = this.execRepo.getRecentFills(500);
    return aggregateExecutionStats(
      fills,
      this.getActiveAlgoCount(),
      BYBIT_MAKER_FEE_RATE,
      BYBIT_TAKER_FEE_RATE
    );
  }

  public getNetSymbolExposures(): NetSymbolExposure[] {
    const config = this.getConfig();
    const virtualPositions = this.execRepo.getPositions((sym) => this.marketData.getPrice(sym));
    const symbolSet = new Set<TradingSymbol>(
      config.tradingSymbols?.length ? config.tradingSymbols : TRACKED_SYMBOLS
    );
    for (const p of virtualPositions) symbolSet.add(p.symbol);
    for (const sym of this.liveExchangePositions.keys()) symbolSet.add(sym);
    return Array.from(symbolSet).map((symbol) => {
      const inst = this.marketData.getInstrument(symbol);
      return computeNetSymbolExposure({
        symbol,
        mode: config.mode,
        qtyStep: inst.qtyStep,
        virtualPositions,
        exchangePosition: this.liveExchangePositions.get(symbol) ?? null,
      });
    });
  }

  public initPaperSpotCollateral(
    totalEquityUsdt: number,
    overlay: SpotCollateralOverlay,
    btcPriceOverride?: number
  ): void {
    if (!overlay.enabled) {
      this.paperSpotOverlay = null;
      this.execRepo.clearSpotOverlayState();
      return;
    }
    const now = Date.now();
    const btcPrice = btcPriceOverride ?? this.marketData.getPrice(overlay.symbol);
    const safePrice = btcPrice > 0 ? btcPrice : 60_000;
    const feeRate = Math.max(0, (overlay.spotFeeBps ?? 10.0) / 10_000);
    const targetBtcUsd = totalEquityUsdt * overlay.targetWeight;
    const btcQty = Number((targetBtcUsd / (safePrice * (1 + feeRate))).toFixed(6));
    const spentUsdt = btcQty * safePrice * (1 + feeRate);
    const usdtCash = Number((totalEquityUsdt - spentUsdt).toFixed(2));
    this.paperSpotOverlay = {
      enabled: true,
      symbol: overlay.symbol,
      btcQty,
      usdtCash,
      targetWeight: overlay.targetWeight,
      btcHaircutPct: overlay.btcHaircutPct ?? 5.0,
      usdtBorrowAprPct: overlay.usdtBorrowAprPct ?? 12.0,
      spotFeeBps: overlay.spotFeeBps ?? 10.0,
      lastRebalanceAt: now,
      lastBorrowAccrualAt: now,
      lastFundingSettleAt: now,
    };
    this.persistedLastSpotRebalanceAt = now;
    this.persistSpotOverlayState();
    this.execRepo.saveWalletSnapshot(this.getWalletSnapshot());
  }

  public syncPaperSpotOverlayConfig(overlay: SpotCollateralOverlay | undefined): void {
    if (!overlay?.enabled) return;
    if (this.paperSpotOverlay) {
      this.paperSpotOverlay.symbol = overlay.symbol;
      this.paperSpotOverlay.targetWeight = overlay.targetWeight;
      this.paperSpotOverlay.btcHaircutPct = overlay.btcHaircutPct ?? 5.0;
      this.paperSpotOverlay.usdtBorrowAprPct = overlay.usdtBorrowAprPct ?? 12.0;
      this.paperSpotOverlay.spotFeeBps = overlay.spotFeeBps ?? 10.0;
      this.persistSpotOverlayState();
    }
  }

  public accruePaperOverlayBorrowInterest(nowMs: number = Date.now()): number {
    if (this.getConfig().mode !== 'PAPER' || !this.paperSpotOverlay?.enabled) return 0;
    const ledger = this.paperSpotOverlay;
    if (ledger.usdtCash >= 0 || ledger.usdtBorrowAprPct <= 0) {
      ledger.lastBorrowAccrualAt = Math.max(ledger.lastBorrowAccrualAt, nowMs);
      this.persistSpotOverlayState();
      return 0;
    }
    const prevAt = ledger.lastBorrowAccrualAt > 0 ? ledger.lastBorrowAccrualAt : nowMs;
    const elapsedDays = Math.max(0, (nowMs - prevAt) / (24 * 60 * 60 * 1000));
    if (elapsedDays <= 1e-6) return 0;
    const interest = Number(
      (Math.abs(ledger.usdtCash) * (ledger.usdtBorrowAprPct / 100 / 365) * elapsedDays).toFixed(4)
    );
    ledger.usdtCash = Number((ledger.usdtCash - interest).toFixed(4));
    ledger.lastBorrowAccrualAt = nowMs;
    this.persistSpotOverlayState();
    this.execRepo.saveWalletSnapshot(this.getWalletSnapshot());
    if (interest > 0.001) {
      this.log(
        'INFO',
        'SpotCollateral',
        `[PAPER] Accrued USDT borrow interest: -$${interest.toFixed(4)} (${ledger.usdtBorrowAprPct}% APR over ${elapsedDays.toFixed(2)}d)`
      );
    }
    return interest;
  }

  public async settlePaperFundingThrough(barCloseTime: number): Promise<number> {
    if (this.getConfig().mode !== 'PAPER') return 0;
    const openPositions = this.execRepo.getPositions((sym) => this.marketData.getPrice(sym));
    if (openPositions.length === 0) {
      if (this.paperSpotOverlay) {
        this.paperSpotOverlay.lastFundingSettleAt = Math.max(
          this.paperSpotOverlay.lastFundingSettleAt,
          barCloseTime
        );
        this.persistSpotOverlayState();
      }
      return 0;
    }

    const bySymbol = new Map<TradingSymbol, Position[]>();
    for (const p of openPositions) {
      const list = bySymbol.get(p.symbol) ?? [];
      list.push(p);
      bySymbol.set(p.symbol, list);
    }

    let totalSettledUsdt = 0;
    for (const [symbol, positions] of bySymbol.entries()) {
      const earliestOpen = Math.min(...positions.map((p) => p.openedAt));
      const startTime = Math.max(earliestOpen, barCloseTime - 48 * 3600 * 1000);
      const points = await this.marketData.fetchFundingHistoryRange(symbol, startTime, barCloseTime, 200);
      const snap = this.marketData.getFundingSnapshot(symbol);
      const intervalHr = snap?.fundingIntervalHour ?? positions[0]?.fundingIntervalHour ?? 8;
      const markPrice = this.marketData.getPrice(symbol) || positions[0]?.markPrice || 0;
      if (markPrice <= 0) continue;

      for (const evt of points) {
        if (evt.fundingTime > barCloseTime) continue;
        const eligible = positions.filter((p) => p.openedAt <= evt.fundingTime);
        if (eligible.length === 0) continue;

        for (const pos of eligible) {
          const execId = `paper-fund-${pos.sleeveId}-${evt.fundingTime}`;
          if (this.execRepo.hasExecId(execId)) continue;
          const notional = pos.qty * markPrice;
          // Positive fundingRate: LONG pays (-), SHORT receives (+)
          const signedCashflow = Number(
            (pos.side === 'LONG' ? -notional * evt.fundingRate : notional * evt.fundingRate).toFixed(4)
          );
          const inserted = this.execRepo.recordFundingEvent({
            id: crypto.randomUUID(),
            execId,
            symbol,
            side: pos.side,
            positionQty: pos.qty,
            fundingRate: evt.fundingRate,
            feeUsdt: signedCashflow,
            allocatedSleeves: [{ sleeveId: pos.sleeveId, feeUsdt: signedCashflow }],
            timestamp: evt.fundingTime,
          });
          if (!inserted) continue;

          this.execRepo.incrementPositionFunding(pos.sleeveId, signedCashflow, intervalHr);
          const sleeve = this.execRepo.getSleeveById(pos.sleeveId);
          if (sleeve) {
            this.execRepo.updateSleeve({
              ...sleeve,
              allocatedEquity: Number(Math.max(100, sleeve.allocatedEquity + signedCashflow).toFixed(2)),
              realizedPnl: Number((sleeve.realizedPnl + signedCashflow).toFixed(2)),
            });
          }
          if (this.paperSpotOverlay?.enabled) {
            this.paperSpotOverlay.usdtCash = Number(
              (this.paperSpotOverlay.usdtCash + signedCashflow).toFixed(4)
            );
          }
          totalSettledUsdt += signedCashflow;
        }
      }
    }

    if (this.paperSpotOverlay) {
      this.paperSpotOverlay.lastFundingSettleAt = Math.max(
        this.paperSpotOverlay.lastFundingSettleAt,
        barCloseTime
      );
      this.persistSpotOverlayState();
      this.execRepo.saveWalletSnapshot(this.getWalletSnapshot());
    }
    return Number(totalSettledUsdt.toFixed(4));
  }

  public clearPaperSpotCollateral(): void {
    this.paperSpotOverlay = null;
    this.execRepo.clearSpotOverlayState();
  }

  public getPaperSpotOverlayState() {
    return this.paperSpotOverlay ? { ...this.paperSpotOverlay } : null;
  }

  public async rebalanceSpotCollateral(
    overlay: SpotCollateralOverlay,
    btcPriceOverride?: number
  ): Promise<{
    action: 'BUY_BTC' | 'SELL_BTC' | 'HOLD';
    tradeUsdt: number;
    tradeBtcQty: number;
    newTotalEquityUsdt: number;
    reason: string;
  }> {
    const config = this.getConfig();
    const btcPrice = btcPriceOverride ?? this.marketData.getPrice(overlay.symbol);
    if (!overlay.enabled || !Number.isFinite(btcPrice) || btcPrice <= 0) {
      return {
        action: 'HOLD',
        tradeUsdt: 0,
        tradeBtcQty: 0,
        newTotalEquityUsdt: this.getTotalEquity(),
        reason: 'Spot collateral overlay inactive or invalid BTC price',
      };
    }

    const spotFeeBps = overlay.spotFeeBps ?? 10.0;
    const btcCollateralRatio = Math.max(0.1, Math.min(1, 1 - (overlay.btcHaircutPct ?? 5.0) / 100));

    if (config.mode !== 'PAPER') {
      const [wallet, spotInst] = await Promise.all([
        this.bybit.fetchWalletBalance(btcCollateralRatio),
        this.bybit.fetchSpotInstrumentInfo(overlay.symbol),
      ]);
      const spotBtcQty = wallet.btcSpotQty ?? 0;
      const usdtCashBalance = (wallet.usdtWalletBalance ?? 0) - (wallet.usdtBorrowBalance ?? 0);
      const plan = computeSpotCollateralRebalance({
        spotBtcQty,
        btcPrice,
        usdtCashBalance,
        targetWeight: overlay.targetWeight,
        spotFeeBps,
      });

      const orderLinkId = `spot-rebal-${Date.now().toString(36)}`;
      let executedAction: 'BUY_BTC' | 'SELL_BTC' | 'HOLD' = plan.action;
      let executedUsdt = plan.tradeNotionalUsdt;
      let executedBtc = plan.tradeBtcQty;
      let summary = 'No rebalance needed (within threshold)';

      if (plan.action === 'BUY_BTC' && plan.tradeNotionalUsdt > 0) {
        // Reserve a small fee + market slippage buffer so targetWeight=1.0 never triggers 170131 Insufficient Balance on Demo/Live
        const usdtCoin = wallet.coins?.find((c) => c.coin.toUpperCase() === 'USDT');
        const freeUsdt = Math.max(
          0,
          Math.min(
            wallet.availableBalanceUsdt,
            usdtCoin && usdtCoin.walletBalance > 0 ? usdtCoin.walletBalance : wallet.availableBalanceUsdt
          )
        );
        const feeBuffer = Math.max(0.0025, (spotFeeBps / 10_000) * 2);
        const maxSafeBuyUsdt = freeUsdt > 0 ? freeUsdt * (1 - feeBuffer) : plan.tradeNotionalUsdt;
        const clampedUsdt = Math.min(plan.tradeNotionalUsdt, maxSafeBuyUsdt, spotInst.maxOrderAmt);
        const roundedBuyUsdt = roundDownToStep(clampedUsdt, spotInst.quotePrecision);

        if (roundedBuyUsdt < spotInst.minOrderAmt) {
          executedAction = 'HOLD';
          executedUsdt = 0;
          executedBtc = 0;
          summary = `Skipped BUY_BTC: rounded notional $${roundedBuyUsdt.toFixed(2)} below spot minOrderAmt $${spotInst.minOrderAmt}`;
        } else {
          await this.bybit.placeSpotMarketOrder({
            symbol: overlay.symbol,
            side: 'Buy',
            qty: roundedBuyUsdt,
            marketUnit: 'quoteCoin',
            qtyPrecisionStep: spotInst.quotePrecision,
            orderLinkId,
          });
          executedUsdt = roundedBuyUsdt;
          executedBtc = Number((roundedBuyUsdt / btcPrice).toFixed(6));
          summary = `BUY_BTC ${executedBtc} BTC (~$${executedUsdt.toFixed(2)})`;
        }
      } else if (plan.action === 'SELL_BTC' && plan.tradeBtcQty > 0) {
        const clampedBtc = Math.min(plan.tradeBtcQty, spotBtcQty);
        const roundedSellBtc = roundDownToStep(clampedBtc, spotInst.basePrecision);
        const estNotional = roundedSellBtc * btcPrice;

        if (roundedSellBtc < spotInst.minOrderQty || estNotional < spotInst.minOrderAmt) {
          executedAction = 'HOLD';
          executedUsdt = 0;
          executedBtc = 0;
          summary = `Skipped SELL_BTC: rounded qty ${roundedSellBtc} BTC (~$${estNotional.toFixed(2)}) below spot minimum`;
        } else {
          await this.bybit.placeSpotMarketOrder({
            symbol: overlay.symbol,
            side: 'Sell',
            qty: roundedSellBtc,
            marketUnit: 'baseCoin',
            qtyPrecisionStep: spotInst.basePrecision,
            orderLinkId,
          });
          executedBtc = roundedSellBtc;
          executedUsdt = Number(estNotional.toFixed(2));
          summary = `SELL_BTC ${executedBtc} BTC (~$${executedUsdt.toFixed(2)})`;
        }
      }

      this.recordSpotRebalanceTimestamp(Date.now(), overlay);
      if (executedAction !== 'HOLD') {
        const refreshed = await this.bybit.fetchWalletBalance(btcCollateralRatio);
        this.handlePrivateWallet(refreshed);
        this.log('TRADE', 'SpotCollateral', `${overlay.symbol} rebalance (${executedAction}): ${summary}`);
        this.onActionRecorded?.({
          category: 'REBALANCE',
          actionType: 'SPOT_COLLATERAL_REBALANCE',
          outcome: 'EXECUTED',
          symbol: overlay.symbol,
          side: executedAction === 'BUY_BTC' ? 'LONG' : 'SHORT',
          summary: `Spot collateral ${summary}`,
          details: {
            action: executedAction,
            tradeUsdt: executedUsdt,
            tradeBtcQty: executedBtc,
            targetWeight: overlay.targetWeight,
            totalEquityUsdt: plan.totalEquityUsdt,
          },
        });
      }
      return {
        action: executedAction,
        tradeUsdt: executedUsdt,
        tradeBtcQty: executedBtc,
        newTotalEquityUsdt: plan.totalEquityUsdt,
        reason: summary,
      };
    }

    if (!this.paperSpotOverlay) {
      this.initPaperSpotCollateral(this.getTotalEquity(), overlay, btcPrice);
    } else {
      this.syncPaperSpotOverlayConfig(overlay);
    }
    const ledger = this.paperSpotOverlay!;
    const plan = computeSpotCollateralRebalance({
      spotBtcQty: ledger.btcQty,
      btcPrice,
      usdtCashBalance: ledger.usdtCash,
      targetWeight: overlay.targetWeight,
      spotFeeBps,
    });
    const summary =
      plan.action === 'HOLD'
        ? 'No rebalance needed (within threshold)'
        : `${plan.action} ${plan.tradeBtcQty} BTC (~$${plan.tradeNotionalUsdt.toFixed(2)}, fee $${plan.feeUsdt.toFixed(2)})`;
    const now = Date.now();
    if (plan.action !== 'HOLD') {
      ledger.btcQty = plan.newSpotBtcQty;
      ledger.usdtCash = plan.newUsdtCashBalance;
      ledger.lastRebalanceAt = now;
      this.persistedLastSpotRebalanceAt = now;
      this.persistSpotOverlayState();
      this.execRepo.saveWalletSnapshot(this.getWalletSnapshot());
      this.log('TRADE', 'SpotCollateral', `[PAPER] ${overlay.symbol} rebalance (${plan.action}): ${summary}`);
      this.onActionRecorded?.({
        category: 'REBALANCE',
        actionType: 'SPOT_COLLATERAL_REBALANCE',
        outcome: 'EXECUTED',
        symbol: overlay.symbol,
        side: plan.action === 'BUY_BTC' ? 'LONG' : 'SHORT',
        summary: `[PAPER] Spot collateral ${summary}`,
        details: {
          action: plan.action,
          tradeUsdt: plan.tradeNotionalUsdt,
          tradeBtcQty: plan.tradeBtcQty,
          targetWeight: overlay.targetWeight,
          totalEquityUsdt: plan.totalEquityUsdt,
        },
      });
      this.onStateChanged?.();
    } else {
      ledger.lastRebalanceAt = now;
      this.persistedLastSpotRebalanceAt = now;
      this.persistSpotOverlayState();
    }
    return {
      action: plan.action,
      tradeUsdt: plan.tradeNotionalUsdt,
      tradeBtcQty: plan.tradeBtcQty,
      newTotalEquityUsdt: plan.totalEquityUsdt,
      reason: summary,
    };
  }

  public getWalletSnapshot(): WalletSnapshot {
    const config = this.getConfig();
    const cumulativeFunding = this.execRepo.getCumulativeFundingUsdt();
    if (config.mode !== 'PAPER') {
      const stored = this.execRepo.getWalletSnapshot();
      if (stored && stored.source === 'BYBIT_UNIFIED') {
        return {
          ...stored,
          cumulativeFundingUsdt: cumulativeFunding,
        };
      }
    }

    const positions = this.execRepo.getPositions((sym) => this.marketData.getPrice(sym));
    const totalEquity = this.getTotalEquity();
    const usedMargin = positions.reduce((sum, p) => sum + p.marginUsdt, 0);
    const grossNotional = positions.reduce((sum, p) => sum + p.notionalUsdt, 0);
    // Conservative Bybit tier-1 maintenance margin proxy (0.5% of gross notional) for Paper mode telemetry
    const estMaintMargin = Number((grossNotional * 0.005).toFixed(2));
    if (this.paperSpotOverlay?.enabled) {
      const btcPrice = this.marketData.getPrice(this.paperSpotOverlay.symbol);
      const btcValueUsdt = Number((this.paperSpotOverlay.btcQty * btcPrice).toFixed(2));
      const unrealized = positions.reduce((s, p) => s + p.unrealizedPnl, 0);
      const collateralRatio = Number(
        Math.max(0.1, Math.min(1, 1 - this.paperSpotOverlay.btcHaircutPct / 100)).toFixed(4)
      );
      const overlayEquity = Number(
        (btcValueUsdt + this.paperSpotOverlay.usdtCash + unrealized).toFixed(2)
      );
      const marginBalance = Number(
        (btcValueUsdt * collateralRatio + this.paperSpotOverlay.usdtCash + unrealized).toFixed(2)
      );
      const usdtBorrow = Number(Math.max(0, -this.paperSpotOverlay.usdtCash).toFixed(2));
      const usdtWallet = Number(Math.max(0, this.paperSpotOverlay.usdtCash).toFixed(2));
      const imRatePct =
        marginBalance > 0 ? Number(Math.min(500, (usedMargin / marginBalance) * 100).toFixed(2)) : 0;
      const mmRatePct =
        marginBalance > 0 ? Number(Math.min(500, (estMaintMargin / marginBalance) * 100).toFixed(2)) : 0;
      return {
        source: 'PAPER_LEDGER',
        totalEquityUsdt: overlayEquity,
        availableBalanceUsdt: Number(Math.max(0, marginBalance - usedMargin).toFixed(2)),
        totalMarginBalanceUsdt: marginBalance,
        cumulativeFundingUsdt: cumulativeFunding,
        btcSpotQty: this.paperSpotOverlay.btcQty,
        btcSpotValueUsdt: btcValueUsdt,
        collateralValueRatio: collateralRatio,
        usdtWalletBalance: usdtWallet,
        usdtBorrowBalance: usdtBorrow,
        estimatedBorrowAprPct: usdtBorrow > 0 ? this.paperSpotOverlay.usdtBorrowAprPct : 0,
        accountImRatePct: imRatePct,
        accountMmRatePct: mmRatePct,
        totalMaintenanceMarginUsdt: estMaintMargin,
        updatedAt: Date.now(),
      };
    }

    const imRatePct =
      totalEquity > 0 ? Number(Math.min(500, (usedMargin / totalEquity) * 100).toFixed(2)) : 0;
    const mmRatePct =
      totalEquity > 0 ? Number(Math.min(500, (estMaintMargin / totalEquity) * 100).toFixed(2)) : 0;

    return {
      source: 'PAPER_LEDGER',
      totalEquityUsdt: totalEquity,
      availableBalanceUsdt: Number(Math.max(0, totalEquity - usedMargin).toFixed(2)),
      totalMarginBalanceUsdt: totalEquity,
      cumulativeFundingUsdt: cumulativeFunding,
      accountImRatePct: imRatePct,
      accountMmRatePct: mmRatePct,
      totalMaintenanceMarginUsdt: estMaintMargin,
      updatedAt: Date.now(),
    };
  }

  public async sendDeskAlert(
    category: 'TRADE_OPEN' | 'SL_TP_HIT' | 'ERROR' | 'KILL_SWITCH' | 'RISK' | 'DAILY_DIGEST',
    title: string,
    details: string
  ): Promise<void> {
    await this.alerts.sendAlert(category, title, details);
  }

  /**
   * Enforces live UTA maintenance margin / borrow auto-deleverage and Bybit delisting guardrails.
   */
  public async enforceUtaAndDelistingGuardrails(
    overlay?: SpotCollateralOverlay
  ): Promise<{
    delistingClosed: TradingSymbol[];
    autoDeleveraged: TradingSymbol[];
    borrowRebalanced: boolean;
  }> {
    const config = this.getConfig();
    const delistingClosed: TradingSymbol[] = [];
    const autoDeleveraged: TradingSymbol[] = [];
    let borrowRebalanced = false;
    const now = Date.now();

    const openPositions = this.execRepo.getPositions((sym) => this.marketData.getPrice(sym));

    // 1. Delisting Guard: force-close any open position scheduled for Bybit settlement/delisting within delistingGuardHours
    const guardHours = config.delistingGuardHours ?? 48;
    if (guardHours > 0) {
      for (const pos of openPositions) {
        const hoursLeft = this.marketData.getHoursUntilDelisting(pos.symbol, now);
        if (hoursLeft !== null && hoursLeft <= guardHours) {
          this.log(
            'RISK',
            'DelistingGuard',
            `${pos.symbol} scheduled for delivery/delisting in ${Math.max(0, hoursLeft).toFixed(1)}h (<= ${guardHours}h guard) — force-closing ${pos.side} position`
          );
          const exitPrice = this.marketData.getPrice(pos.symbol);
          await this.closeSleevePosition({
            position: pos,
            exitPrice,
            reason: 'DELISTING_GUARD',
            timestamp: now,
          });
          delistingClosed.push(pos.symbol);
          this.onActionRecorded?.({
            category: 'RISK',
            actionType: 'DELISTING_GUARD_CLOSE',
            outcome: 'EXECUTED',
            symbol: pos.symbol,
            side: pos.side,
            summary: `Delisting guard closed ${pos.side} ${pos.symbol} (${Math.max(0, hoursLeft).toFixed(1)}h to settlement)`,
            details: { sleeveId: pos.sleeveId, exitPrice, hoursLeft: Number(hoursLeft.toFixed(1)), guardHours },
          });
          void this.alerts.sendAlert(
            'RISK',
            `Delisting Guard Closed ${pos.symbol}`,
            `Closed ${pos.side} ${pos.qty} ${pos.symbol} (${Math.max(0, hoursLeft).toFixed(1)}h until Bybit delivery/delisting).`
          );
        }
      }
    }

    if (config.autoDeleverageEnabled === false) {
      return { delistingClosed, autoDeleveraged, borrowRebalanced };
    }

    // 2. UTA Maintenance Margin Rate (MMR) Auto-Deleverage Ladder
    const wallet = this.getWalletSnapshot();
    const maxMmRatePct = config.utaMaxMmRatePct ?? 65;
    if (
      wallet.accountMmRatePct !== null &&
      wallet.accountMmRatePct !== undefined &&
      wallet.accountMmRatePct >= maxMmRatePct
    ) {
      const remainingPositions = this.execRepo
        .getPositions((sym) => this.marketData.getPrice(sym))
        .sort((a, b) => a.unrealizedPnl - b.unrealizedPnl); // worst performer first
      const worst = remainingPositions[0];
      if (worst) {
        this.log(
          'RISK',
          'UtaGuardrail',
          `UTA MMR ${wallet.accountMmRatePct.toFixed(1)}% >= ${maxMmRatePct}% threshold — auto-deleveraging worst position ${worst.symbol} (${worst.side}, uPnL ${worst.unrealizedPnl.toFixed(2)} USDT)`
        );
        const exitPrice = this.marketData.getPrice(worst.symbol);
        await this.closeSleevePosition({
          position: worst,
          exitPrice,
          reason: 'AUTO_DELEVERAGE',
          timestamp: now,
        });
        autoDeleveraged.push(worst.symbol);
        this.onActionRecorded?.({
          category: 'RISK',
          actionType: 'UTA_AUTO_DELEVERAGE',
          outcome: 'EXECUTED',
          symbol: worst.symbol,
          side: worst.side,
          summary: `UTA MMR ${wallet.accountMmRatePct.toFixed(1)}% >= ${maxMmRatePct}% — auto-deleveraged ${worst.symbol} (${worst.side})`,
          details: { sleeveId: worst.sleeveId, exitPrice, mmRatePct: wallet.accountMmRatePct, maxMmRatePct, uPnl: worst.unrealizedPnl },
        });
        void this.alerts.sendAlert(
          'RISK',
          `UTA Auto-Deleverage Triggered (${wallet.accountMmRatePct.toFixed(1)}% MMR)`,
          `Closed worst open slot ${worst.symbol} (${worst.side}, uPnL $${worst.unrealizedPnl.toFixed(2)}) because UTA MMR reached ${wallet.accountMmRatePct.toFixed(1)}% (limit ${maxMmRatePct}%).`
        );
      }
    }

    // 3. UTA USDT Borrow Cap Auto-Trim (sells Spot BTC to clear excess negative USDT borrow)
    const maxBorrowUsdt = config.utaMaxBorrowUsdt ?? 0;
    const currentBorrow = wallet.usdtBorrowBalance ?? 0;
    if (maxBorrowUsdt > 0 && currentBorrow > maxBorrowUsdt && overlay?.enabled) {
      this.log(
        'RISK',
        'UtaGuardrail',
        `USDT borrow $${currentBorrow.toFixed(2)} exceeds cap $${maxBorrowUsdt.toFixed(2)} — triggering emergency Spot ${overlay.symbol} rebalance to repay borrow`
      );
      try {
        const rebal = await this.rebalanceSpotCollateral(overlay);
        if (rebal.action !== 'HOLD') {
          borrowRebalanced = true;
          void this.alerts.sendAlert(
            'RISK',
            `UTA Borrow Cap Rebalance (${overlay.symbol})`,
            `USDT borrow reached $${currentBorrow.toFixed(2)} (cap $${maxBorrowUsdt.toFixed(2)}). Executed ${rebal.reason}.`
          );
        }
      } catch (err) {
        this.log(
          'WARN',
          'UtaGuardrail',
          `Emergency borrow-cap Spot rebalance failed: ${err instanceof Error ? err.message : 'unknown'}`
        );
      }
    }

    return { delistingClosed, autoDeleveraged, borrowRebalanced };
  }

  public async openSleevePosition(params: {
    sleeve: SleeveState;
    side: PositionSide;
    entryPrice: number;
    atr14: number;
    timestamp: number;
    isReplay?: boolean;
    slDistanceOverride?: number | null;
    tpRMultipleOverride?: number | null;
    isolatedMarginCapPct?: number | null;
    combinedPlannedSlCapPct?: number | null;
    marginMode?: 'CROSS' | 'ISOLATED';
    sizingMode?: StrategySizingMode;
    slotNotionalPct?: number | null;
    slTriggerBy?: 'MarkPrice' | 'LastPrice' | 'IndexPrice';
    tpOrderType?: 'Market' | 'Limit';
  }): Promise<Position | null> {
    const config = this.getConfig();
    const {
      sleeve,
      side,
      entryPrice,
      atr14,
      timestamp,
      isReplay = false,
      slDistanceOverride,
      tpRMultipleOverride,
      isolatedMarginCapPct,
      combinedPlannedSlCapPct,
      marginMode,
      sizingMode = 'RISK_PCT',
      slotNotionalPct = null,
      slTriggerBy = 'MarkPrice',
      tpOrderType,
    } = params;

    if (!isReplay && (config.botPaused || config.dailyDrawdownTripped || !sleeve.enabled)) {
      return null;
    }

    if (!isReplay) {
      const existingPos = this.execRepo.getPositionBySleeveId(sleeve.id);
      if (existingPos) {
        this.log(
          'WARN',
          'Execution',
          `Skipped duplicate entry for ${sleeve.id}: position already open (${existingPos.side} ${existingPos.qty} ${existingPos.symbol})`
        );
        return null;
      }
      if (this.hasInFlightOrderForSleeve(sleeve.id)) {
        this.log(
          'WARN',
          'Execution',
          `Skipped duplicate entry for ${sleeve.id}: pending Post-Only or TWAP order already in flight`
        );
        return null;
      }
    }

    const instrument = this.marketData.getInstrument(sleeve.symbol);
    const effectiveTpR =
      tpRMultipleOverride !== undefined ? tpRMultipleOverride : config.tpRMultiple;
    const effectiveTpOrderType: 'Market' | 'Limit' =
      tpOrderType ?? (sizingMode === 'FIXED_NOTIONAL_PCT' || marginMode === 'CROSS' ? 'Limit' : 'Market');

    const stops = calculateStopsAndTargets({
      side,
      entryPrice,
      atr14,
      slAtrMultiplier: config.slAtrMultiplier,
      slMinDistancePct: config.slMinDistancePct,
      slMaxDistancePct: config.slMaxDistancePct,
      slDistanceOverride,
      tpRMultiple: effectiveTpR,
      useTrailingAtrStop: config.useTrailingAtrStop,
      trailingAtrMultiplier: config.trailingAtrMultiplier,
      tickSize: instrument.tickSize,
    });

    const totalAccountEquity = this.getTotalEquity();
    const sizing = calculatePositionSize({
      sleeveEquity: sleeve.allocatedEquity,
      entryPrice,
      slDistance: stops.slDistance,
      riskPerTradePct: config.riskPerTradePct,
      maxLeverage: config.maxLeverage,
      instrument,
      isolatedMarginCapPct,
      combinedPlannedSlCapPct,
      totalAccountEquity,
      sizingMode,
      slotNotionalPct,
    });

    if (sizing.rejectedReason || sizing.qty <= 0) {
      if (!isReplay) {
        this.log(
          'RISK',
          'Execution',
          `Skipped ${sleeve.id} ${side}: ${sizing.rejectedReason ?? 'qty is 0'}`
        );
      }
      return null;
    }

    const openPositions = this.execRepo.getPositions((sym) => this.marketData.getPrice(sym));
    const currentGrossNotional = openPositions.reduce((acc, p) => acc + p.notionalUsdt, 0);
    const totalEquity = this.getTotalEquity();
    // Use haircut-adjusted UTA collateral equity when spot overlay / unified margin balance is lower than raw equity
    const walletSnap = this.getWalletSnapshot();
    const collateralEquityForCap =
      walletSnap.totalMarginBalanceUsdt > 0
        ? Math.min(totalEquity, walletSnap.totalMarginBalanceUsdt)
        : totalEquity;
    const capCheck = checkGrossLeverageCap(
      collateralEquityForCap,
      currentGrossNotional,
      sizing.notionalUsdt,
      config.maxGrossLeverageCap
    );
    if (!capCheck.allowed) {
      if (!isReplay) {
        this.log(
          'RISK',
          'RiskBreaker',
          `Blocked ${sleeve.id} ${side}: projected gross leverage ${capCheck.projectedGrossLeverage}x exceeds cap ${config.maxGrossLeverageCap}x (collateral equity $${collateralEquityForCap.toFixed(2)})`
        );
      }
      return null;
    }

    const symbolPositions = openPositions.filter((p) => p.symbol === sleeve.symbol);
    const netPlan = planNetSymbolExecution({
      existingSymbolPositions: symbolPositions,
      targetSleeveId: sleeve.id,
      intent: 'OPEN',
      side,
      qty: sizing.qty,
      qtyStep: instrument.qtyStep,
    });

    const roundedEntry = roundToTickSize(entryPrice, instrument.tickSize);
    const liveQuote = this.marketData.getOrderbook(sleeve.symbol);
    if (!isReplay) {
      const delistGuardHours = config.delistingGuardHours ?? 48;
      if (delistGuardHours > 0) {
        const hoursLeft = this.marketData.getHoursUntilDelisting(sleeve.symbol, timestamp);
        if (hoursLeft !== null && hoursLeft <= delistGuardHours) {
          this.log(
            'RISK',
            'DelistingGuard',
            `Blocked ${sleeve.id} ${side}: ${sleeve.symbol} has scheduled delivery/delisting in ${Math.max(0, hoursLeft).toFixed(1)}h (<= ${delistGuardHours}h guard)`
          );
          return null;
        }
      }
      const maxSpreadBps = config.maxEntrySpreadBps ?? 50;
      if (maxSpreadBps > 0 && liveQuote.spreadBps > maxSpreadBps) {
        this.log(
          'RISK',
          'SpreadGuard',
          `Blocked ${sleeve.id} ${side}: live L1 spread ${liveQuote.spreadBps.toFixed(1)} bps exceeds maxEntrySpreadBps (${maxSpreadBps} bps)`
        );
        return null;
      }
    }
    const benchmarkPrice = isReplay ? roundedEntry : liveQuote.midPrice || roundedEntry;
    const orderId = crypto.randomUUID();
    const orderLinkId = `as-${orderId.replace(/-/g, '').slice(0, 28)}`;
    const isPostOnly =
      config.orderMode === 'POST_ONLY_LIMIT' || config.orderMode === 'POST_ONLY_CHASE';
    const isChase = config.orderMode === 'POST_ONLY_CHASE';
    const isTwap = config.orderMode === 'TWAP_SLICE';

    // LIVE EXCHANGE PATH (TESTNET / DEMO / MAINNET)
    if (!isReplay && config.mode !== 'PAPER') {
      if (netPlan.action === 'NO_OP' || !netPlan.bybitSide) {
        return null;
      }

      try {
        // Set exchange symbol leverage to strategy maxLeverage (capped by instrument maxLeverage)
        // so UTA Cross margin holds all concurrent slots comfortably under BTC collateral haircut.
        const exchangeTargetLeverage = Math.max(
          1,
          Math.min(
            instrument.maxLeverage,
            Math.floor(Math.max(config.maxLeverage, Math.ceil(sizing.effectiveLeverage)))
          )
        );
        await this.bybit.ensureMarginModeAndLeverage(
          sleeve.symbol,
          exchangeTargetLeverage,
          marginMode ?? 'ISOLATED'
        );

        // TWAP SLICED EXECUTION (Live Testnet/Mainnet)
        if (isTwap) {
          const slices = planTwapSlices({
            totalQty: netPlan.orderQty,
            requestedSlices: config.twapSlices,
            minOrderQty: instrument.minOrderQty,
            qtyStep: instrument.qtyStep,
          });
          if (slices.length > 1) {
            await this.startTwapExecution({
              parentOrderId: orderId,
              sleeve,
              side,
              bybitSide: netPlan.bybitSide,
              slices,
              benchmarkPrice,
              stopLoss: stops.stopLoss,
              takeProfit: stops.takeProfit,
              trailingStopPrice: stops.trailingStopPrice,
              slDistance: stops.slDistance,
              effectiveLeverage: sizing.effectiveLeverage,
              slTriggerBy,
              tpOrderType: effectiveTpOrderType,
              tpLimitPrice:
                netPlan.attachPartialTpsl && effectiveTpOrderType === 'Limit' && stops.takeProfit !== null
                  ? stops.takeProfit
                  : undefined,
              attachPartialTpsl: netPlan.attachPartialTpsl,
              needsNetStopResync: netPlan.needsNetStopResync,
              reduceOnly: netPlan.reduceOnly,
              intervalMs: config.twapIntervalSec * 1000,
            });
            return null;
          }
        }

        if (isPostOnly) {
          const bboAnchor = side === 'LONG' ? liveQuote.bidPrice : liveQuote.askPrice;
          const limitPrice = isChase
            ? roundToTickSize(
                side === 'LONG'
                  ? Math.min(bboAnchor, liveQuote.askPrice - instrument.tickSize)
                  : Math.max(bboAnchor, liveQuote.bidPrice + instrument.tickSize),
                instrument.tickSize
              )
            : side === 'LONG'
              ? roundToTickSize(roundedEntry - instrument.tickSize, instrument.tickSize)
              : roundToTickSize(roundedEntry + instrument.tickSize, instrument.tickSize);
          const timeoutSec = isChase
            ? Math.max(config.postOnlyTimeoutSec, config.chaseMaxAttempts * config.chaseIntervalSec + 4)
            : config.postOnlyTimeoutSec;
          const expiresAt = timestamp + timeoutSec * 1000;

          const placed = await this.bybit.placeOrder({
            symbol: sleeve.symbol,
            side: netPlan.bybitSide,
            orderType: 'Limit',
            qty: netPlan.orderQty,
            price: limitPrice,
            stopLoss: netPlan.attachPartialTpsl ? stops.stopLoss : undefined,
            takeProfit: netPlan.attachPartialTpsl ? stops.takeProfit : undefined,
            slTriggerBy,
            tpOrderType: effectiveTpOrderType,
            tpLimitPrice:
              netPlan.attachPartialTpsl && effectiveTpOrderType === 'Limit' && stops.takeProfit !== null
                ? stops.takeProfit
                : undefined,
            tpslMode: 'Partial',
            reduceOnly: netPlan.reduceOnly,
            postOnly: true,
            orderLinkId,
          });

          this.execRepo.recordOrder({
            id: orderId,
            sleeveId: sleeve.id,
            symbol: sleeve.symbol,
            side,
            orderType: config.orderMode,
            qty: netPlan.orderQty,
            filledQty: 0,
            remainingQty: netPlan.orderQty,
            price: limitPrice,
            avgFillPrice: null,
            stopLoss: stops.stopLoss,
            takeProfit: stops.takeProfit,
            tpslMode: 'PARTIAL',
            reduceOnly: netPlan.reduceOnly,
            status: 'PENDING',
            exchangeOrderId: placed.orderId,
            orderLinkId,
            expiresAt,
            benchmarkPrice,
            chaseAttempts: 0,
            timestamp,
          });

          this.log(
            'TRADE',
            'Execution',
            `Placed ${isChase ? 'Post-Only Chase' : 'Post-Only Limit'} ${sleeve.id} ${side} ${netPlan.orderQty} ${sleeve.symbol} @ ${limitPrice} (bench ${benchmarkPrice}; ${netPlan.reason})`
          );

          this.schedulePostOnlyWatcher({
            orderId,
            sleeve,
            side,
            bybitSide: netPlan.bybitSide,
            stopLoss: stops.stopLoss,
            takeProfit: stops.takeProfit,
            trailingStopPrice: stops.trailingStopPrice,
            slDistance: stops.slDistance,
            effectiveLeverage: sizing.effectiveLeverage,
            slTriggerBy,
            tpOrderType: effectiveTpOrderType,
            tpLimitPrice:
              netPlan.attachPartialTpsl && effectiveTpOrderType === 'Limit' && stops.takeProfit !== null
                ? stops.takeProfit
                : undefined,
            attachPartialTpsl: netPlan.attachPartialTpsl,
            needsNetStopResync: netPlan.needsNetStopResync,
            reduceOnly: netPlan.reduceOnly,
            benchmarkPrice,
            currentLimitPrice: limitPrice,
            isChase,
            chaseAttempts: 0,
            timeoutMs: timeoutSec * 1000,
          });

          this.onStateChanged?.();
          return null;
        }

        // Immediate MARKET live order with Partial TP/SL
        const placed = await this.bybit.placeOrder({
          symbol: sleeve.symbol,
          side: netPlan.bybitSide,
          orderType: 'Market',
          qty: netPlan.orderQty,
          stopLoss: netPlan.attachPartialTpsl ? stops.stopLoss : undefined,
          takeProfit: netPlan.attachPartialTpsl ? stops.takeProfit : undefined,
          slTriggerBy,
          tpOrderType: effectiveTpOrderType,
          tpLimitPrice:
            netPlan.attachPartialTpsl && effectiveTpOrderType === 'Limit' && stops.takeProfit !== null
              ? stops.takeProfit
              : undefined,
          tpslMode: 'Partial',
          reduceOnly: netPlan.reduceOnly,
          orderLinkId,
        });

        const position = this.finalizeFilledPosition({
          orderId,
          exchangeOrderId: placed.orderId,
          orderLinkId,
          sleeve,
          side,
          qty: netPlan.orderQty,
          fillPrice: roundedEntry,
          benchmarkPrice,
          stopLoss: stops.stopLoss,
          takeProfit: stops.takeProfit,
          trailingStopPrice: stops.trailingStopPrice,
          slDistance: stops.slDistance,
          effectiveLeverage: sizing.effectiveLeverage,
          orderType: 'MARKET',
          isMaker: false,
          reduceOnly: netPlan.reduceOnly,
          timestamp,
          isReplay: false,
        });

        if (netPlan.needsNetStopResync) {
          await this.resyncSymbolPartialStops(sleeve.symbol);
        }
        return position;
      } catch (err) {
        if (config.mode === 'DEMO' && isBybitSymbolUnavailableError(err)) {
          this.log(
            'WARN',
            'Execution',
            `[DEMO] Skipping ${sleeve.symbol} (${sleeve.id}): symbol unavailable or rejected on Bybit Demo (${
              err instanceof Error ? err.message : 'unavailable'
            })`
          );
          return null;
        }
        if (isPostOnly && config.postOnlyFallback === 'MARKET') {
          let confirmedSafeForMarketFallback = false;
          try {
            const realtimeOrders = await this.bybit.fetchRealtimeOrders({
              symbol: sleeve.symbol,
              orderLinkId,
            });
            const existing = realtimeOrders.find((o) => o.orderLinkId === orderLinkId);
            if (!existing) {
              confirmedSafeForMarketFallback = true;
            } else {
              const mappedStatus = mapBybitOrderStatus(existing.orderStatus);
              if (
                (mappedStatus === 'CANCELLED' || mappedStatus === 'REJECTED') &&
                existing.cumExecQty <= 0
              ) {
                confirmedSafeForMarketFallback = true;
              } else if (
                mappedStatus === 'FILLED' ||
                (existing.cumExecQty > 0 && existing.leavesQty <= 0)
              ) {
                const fillQty = existing.cumExecQty > 0 ? existing.cumExecQty : netPlan.orderQty;
                const fillPrice = existing.avgPrice ?? existing.price ?? roundedEntry;
                this.log(
                  'WARN',
                  'Execution',
                  `Post-Only placeOrder threw for ${sleeve.id}, but exchange realtime query confirmed order ${existing.orderId} already FILLED (qty=${fillQty}); aborting Market fallback`
                );
                const position = this.finalizeFilledPosition({
                  orderId,
                  exchangeOrderId: existing.orderId,
                  orderLinkId,
                  sleeve,
                  side,
                  qty: fillQty,
                  fillPrice,
                  benchmarkPrice,
                  stopLoss: stops.stopLoss,
                  takeProfit: stops.takeProfit,
                  trailingStopPrice: stops.trailingStopPrice,
                  slDistance: stops.slDistance,
                  effectiveLeverage: sizing.effectiveLeverage,
                  orderType: config.orderMode,
                  isMaker: true,
                  reduceOnly: netPlan.reduceOnly,
                  timestamp,
                  isReplay: false,
                });
                if (netPlan.needsNetStopResync) {
                  await this.resyncSymbolPartialStops(sleeve.symbol);
                }
                return position;
              } else {
                const restingPrice = existing.price ?? roundedEntry;
                const timeoutSec = isChase
                  ? Math.max(
                      config.postOnlyTimeoutSec,
                      config.chaseMaxAttempts * config.chaseIntervalSec + 4
                    )
                  : config.postOnlyTimeoutSec;
                this.log(
                  'WARN',
                  'Execution',
                  `Post-Only placeOrder threw for ${sleeve.id}, but exchange realtime query confirmed order ${existing.orderId} is ${existing.orderStatus}; tracking existing order and aborting Market fallback`
                );
                this.execRepo.recordOrder({
                  id: orderId,
                  sleeveId: sleeve.id,
                  symbol: sleeve.symbol,
                  side,
                  orderType: config.orderMode,
                  qty: existing.qty || netPlan.orderQty,
                  filledQty: existing.cumExecQty,
                  remainingQty: existing.leavesQty || Math.max(0, netPlan.orderQty - existing.cumExecQty),
                  price: restingPrice,
                  avgFillPrice: existing.avgPrice,
                  stopLoss: stops.stopLoss,
                  takeProfit: stops.takeProfit,
                  tpslMode: 'PARTIAL',
                  reduceOnly: netPlan.reduceOnly,
                  status: mappedStatus,
                  exchangeOrderId: existing.orderId,
                  orderLinkId,
                  expiresAt: timestamp + timeoutSec * 1000,
                  benchmarkPrice,
                  chaseAttempts: 0,
                  timestamp,
                });
                this.schedulePostOnlyWatcher({
                  orderId,
                  sleeve,
                  side,
                  bybitSide: netPlan.bybitSide,
                  stopLoss: stops.stopLoss,
                  takeProfit: stops.takeProfit,
                  trailingStopPrice: stops.trailingStopPrice,
                  slDistance: stops.slDistance,
                  effectiveLeverage: sizing.effectiveLeverage,
                  slTriggerBy,
                  tpOrderType: effectiveTpOrderType,
                  tpLimitPrice:
                    netPlan.attachPartialTpsl && effectiveTpOrderType === 'Limit' && stops.takeProfit !== null
                      ? stops.takeProfit
                      : undefined,
                  attachPartialTpsl: netPlan.attachPartialTpsl,
                  needsNetStopResync: netPlan.needsNetStopResync,
                  reduceOnly: netPlan.reduceOnly,
                  benchmarkPrice,
                  currentLimitPrice: restingPrice,
                  isChase,
                  chaseAttempts: 0,
                  timeoutMs: timeoutSec * 1000,
                });
                this.onStateChanged?.();
                return null;
              }
            }
          } catch (verifyErr) {
            if (isExplicitPostOnlyRejection(err)) {
              confirmedSafeForMarketFallback = true;
            } else {
              this.log(
                'ERROR',
                'Execution',
                `Aborted Post-Only Market fallback for ${sleeve.id}: unable to verify orderLinkId=${orderLinkId} on exchange (${
                  verifyErr instanceof Error ? verifyErr.message : 'unknown'
                })`
              );
              void this.alerts.sendAlert(
                'ERROR',
                `Post-Only Fallback Aborted (${sleeve.symbol})`,
                `${sleeve.id} ${side} order status unverified after error; skipped Market fallback to prevent duplicate exposure.`
              );
              return null;
            }
          }

          if (confirmedSafeForMarketFallback) {
            try {
              const fallbackLink = `${orderLinkId.slice(0, 26)}-mk`;
              const fallback = await this.bybit.placeOrder({
                symbol: sleeve.symbol,
                side: netPlan.bybitSide,
                orderType: 'Market',
                qty: netPlan.orderQty,
                stopLoss: netPlan.attachPartialTpsl ? stops.stopLoss : undefined,
                takeProfit: netPlan.attachPartialTpsl ? stops.takeProfit : undefined,
                slTriggerBy,
                tpOrderType: effectiveTpOrderType,
                tpLimitPrice:
                  netPlan.attachPartialTpsl && effectiveTpOrderType === 'Limit' && stops.takeProfit !== null
                    ? stops.takeProfit
                    : undefined,
                tpslMode: 'Partial',
                reduceOnly: netPlan.reduceOnly,
                orderLinkId: fallbackLink,
              });
              const position = this.finalizeFilledPosition({
                orderId,
                exchangeOrderId: fallback.orderId,
                orderLinkId: fallbackLink,
                sleeve,
                side,
                qty: netPlan.orderQty,
                fillPrice: roundedEntry,
                benchmarkPrice,
                stopLoss: stops.stopLoss,
                takeProfit: stops.takeProfit,
                trailingStopPrice: stops.trailingStopPrice,
                slDistance: stops.slDistance,
                effectiveLeverage: sizing.effectiveLeverage,
                orderType: config.orderMode,
                statusOverride: 'FALLBACK_MARKET',
                isMaker: false,
                reduceOnly: netPlan.reduceOnly,
                timestamp,
                isReplay: false,
              });
              if (netPlan.needsNetStopResync) {
                await this.resyncSymbolPartialStops(sleeve.symbol);
              }
              return position;
            } catch (fallbackErr) {
              this.log(
                'ERROR',
                'Execution',
                `Post-Only fallback Market order failed for ${sleeve.id}: ${
                  fallbackErr instanceof Error ? fallbackErr.message : 'unknown error'
                }`
              );
              return null;
            }
          }
        }

        this.execRepo.recordOrder({
          id: orderId,
          sleeveId: sleeve.id,
          symbol: sleeve.symbol,
          side,
          orderType: config.orderMode,
          qty: netPlan.orderQty,
          filledQty: 0,
          remainingQty: netPlan.orderQty,
          price: roundedEntry,
          avgFillPrice: null,
          stopLoss: stops.stopLoss,
          takeProfit: stops.takeProfit,
          tpslMode: 'PARTIAL',
          reduceOnly: netPlan.reduceOnly,
          status: 'REJECTED',
          exchangeOrderId: `rej-${orderId.slice(0, 8)}`,
          orderLinkId,
          benchmarkPrice,
          timestamp,
        });

        this.log(
          'ERROR',
          'Execution',
          `Bybit order placement failed for ${sleeve.id}: ${
            err instanceof Error ? err.message : 'unknown error'
          }`
        );
        void this.alerts.sendAlert(
          'ERROR',
          `Order Failed (${sleeve.symbol})`,
          `${sleeve.id} ${side} qty=${sizing.qty}`
        );
        return null;
      }
    }

    // PAPER / WARMUP REPLAY PATH — realistic L1 slippage & maker/chase attribution
    const halfSpreadRatio = Math.max(0.00005, (liveQuote.spreadBps / 10_000) * 0.5);
    let simulatedFillPrice = roundedEntry;
    let simulatedChaseAttempts = 0;
    let simulatedIsMaker = isPostOnly;

    if (config.orderMode === 'MARKET') {
      // Crosses half spread + minor market impact
      const impact = halfSpreadRatio * 1.45;
      simulatedFillPrice = roundToTickSize(
        side === 'LONG' ? benchmarkPrice * (1 + impact) : benchmarkPrice * (1 - impact),
        instrument.tickSize
      );
      simulatedIsMaker = false;
    } else if (config.orderMode === 'POST_ONLY_CHASE') {
      // Passive BBO fill with occasional 1-2 re-pegs
      simulatedChaseAttempts = isReplay ? ((timestamp / 1000) % 3 === 0 ? 2 : 1) : 1;
      const improvement = halfSpreadRatio * 0.7;
      simulatedFillPrice = roundToTickSize(
        side === 'LONG' ? benchmarkPrice * (1 - improvement) : benchmarkPrice * (1 + improvement),
        instrument.tickSize
      );
      simulatedIsMaker = true;
    } else if (config.orderMode === 'POST_ONLY_LIMIT') {
      const improvement = halfSpreadRatio * 0.55;
      simulatedFillPrice = roundToTickSize(
        side === 'LONG' ? benchmarkPrice * (1 - improvement) : benchmarkPrice * (1 + improvement),
        instrument.tickSize
      );
      simulatedIsMaker = true;
    } else if (config.orderMode === 'TWAP_SLICE') {
      const twapImpact = halfSpreadRatio * 0.65;
      simulatedFillPrice = roundToTickSize(
        side === 'LONG' ? benchmarkPrice * (1 + twapImpact) : benchmarkPrice * (1 - twapImpact),
        instrument.tickSize
      );
      simulatedIsMaker = false;
    }

    return this.finalizeFilledPosition({
      orderId,
      exchangeOrderId: `paper-${orderId.slice(0, 8)}`,
      orderLinkId,
      sleeve,
      side,
      qty: sizing.qty,
      fillPrice: simulatedFillPrice,
      benchmarkPrice,
      stopLoss: stops.stopLoss,
      takeProfit: stops.takeProfit,
      trailingStopPrice: stops.trailingStopPrice,
      slDistance: stops.slDistance,
      effectiveLeverage: sizing.effectiveLeverage,
      orderType: config.orderMode,
      isMaker: simulatedIsMaker,
      chaseAttempts: simulatedChaseAttempts,
      sliceIndex: isTwap ? 1 : null,
      sliceTotal: isTwap ? config.twapSlices : null,
      reduceOnly: netPlan.reduceOnly,
      timestamp,
      isReplay,
    });
  }

  private async startTwapExecution(
    params: Omit<ActiveTwapSession, 'nextSliceIdx' | 'filledQty' | 'weightedPriceNum' | 'timer'> & {
      intervalMs: number;
    }
  ): Promise<void> {
    const totalQty = params.slices.reduce((a, b) => a + b, 0);
    const session: ActiveTwapSession = {
      ...params,
      nextSliceIdx: 0,
      filledQty: 0,
      weightedPriceNum: 0,
      timer: null,
    };
    this.activeTwapSessions.set(params.parentOrderId, session);

    this.execRepo.recordOrder({
      id: params.parentOrderId,
      sleeveId: params.sleeve.id,
      symbol: params.sleeve.symbol,
      side: params.side,
      orderType: 'TWAP_SLICE',
      qty: totalQty,
      filledQty: 0,
      remainingQty: totalQty,
      price: params.benchmarkPrice,
      avgFillPrice: null,
      stopLoss: params.stopLoss,
      takeProfit: params.takeProfit,
      tpslMode: 'PARTIAL',
      reduceOnly: params.reduceOnly,
      status: 'PENDING',
      exchangeOrderId: `twap-${params.parentOrderId.slice(0, 8)}`,
      orderLinkId: `twap-${params.parentOrderId.replace(/-/g, '').slice(0, 24)}`,
      benchmarkPrice: params.benchmarkPrice,
      sliceIndex: 0,
      sliceTotal: params.slices.length,
      timestamp: Date.now(),
    });

    this.log(
      'TRADE',
      'TWAP',
      `Started TWAP execution for ${params.sleeve.id} ${params.side} ${totalQty} ${params.sleeve.symbol} (${params.slices.length} slices @ ${Math.round(params.intervalMs / 1000)}s)`
    );

    const runNextSlice = async (): Promise<void> => {
      const active = this.activeTwapSessions.get(params.parentOrderId);
      if (!active) return;

      const sliceIdx = active.nextSliceIdx;
      const sliceQty = active.slices[sliceIdx];
      if (sliceQty === undefined) {
        this.activeTwapSessions.delete(params.parentOrderId);
        return;
      }

      const inst = this.marketData.getInstrument(active.sleeve.symbol);
      const quote = this.marketData.getOrderbook(active.sleeve.symbol);
      const execPrice = roundToTickSize(
        active.side === 'LONG' ? quote.askPrice : quote.bidPrice,
        inst.tickSize
      );
      const sliceLink = `tw-${params.parentOrderId.replace(/-/g, '').slice(0, 20)}-s${sliceIdx + 1}`;
      const isLast = sliceIdx === active.slices.length - 1;

      try {
        const res = await this.bybit.placeOrder({
          symbol: active.sleeve.symbol,
          side: active.bybitSide,
          orderType: 'Market',
          qty: sliceQty,
          stopLoss: isLast && active.attachPartialTpsl ? active.stopLoss : undefined,
          takeProfit: isLast && active.attachPartialTpsl ? active.takeProfit : undefined,
          slTriggerBy: isLast && active.attachPartialTpsl ? active.slTriggerBy : undefined,
          tpOrderType: isLast && active.attachPartialTpsl ? active.tpOrderType : undefined,
          tpLimitPrice: isLast && active.attachPartialTpsl ? active.tpLimitPrice : undefined,
          tpslMode: 'Partial',
          reduceOnly: active.reduceOnly,
          orderLinkId: sliceLink,
        });

        active.filledQty = Number((active.filledQty + sliceQty).toFixed(8));
        active.weightedPriceNum += sliceQty * execPrice;
        active.nextSliceIdx += 1;

        const avgFillPrice = Number((active.weightedPriceNum / active.filledQty).toFixed(6));
        const slip = computeSlippageMetrics({
          side: active.side,
          benchmarkPrice: active.benchmarkPrice,
          fillPrice: avgFillPrice,
          qty: active.filledQty,
        });

        this.execRepo.updateOrderState(params.parentOrderId, {
          status: isLast ? 'FILLED' : 'PARTIALLY_FILLED',
          filledQty: active.filledQty,
          remainingQty: Math.max(0, Number((totalQty - active.filledQty).toFixed(8))),
          avgFillPrice,
          exchangeOrderId: res.orderId,
          slippageBps: slip.slippageBps,
          slippageUsdt: slip.slippageUsdt,
        });

        if (isLast) {
          this.activeTwapSessions.delete(params.parentOrderId);
          this.finalizeFilledPosition({
            orderId: params.parentOrderId,
            exchangeOrderId: res.orderId,
            orderLinkId: sliceLink,
            sleeve: active.sleeve,
            side: active.side,
            qty: active.filledQty,
            fillPrice: avgFillPrice,
            benchmarkPrice: active.benchmarkPrice,
            stopLoss: active.stopLoss,
            takeProfit: active.takeProfit,
            trailingStopPrice: active.trailingStopPrice,
            slDistance: active.slDistance,
            effectiveLeverage: active.effectiveLeverage,
            orderType: 'TWAP_SLICE',
            isMaker: false,
            sliceIndex: active.slices.length,
            sliceTotal: active.slices.length,
            reduceOnly: active.reduceOnly,
            timestamp: Date.now(),
            isReplay: false,
          });
          // Resync full filled qty stop-loss on Bybit so earlier slices are also covered (not only the final 1/N slice)
          if (active.needsNetStopResync || (active.attachPartialTpsl && active.slices.length > 1)) {
            await this.resyncSymbolPartialStops(active.sleeve.symbol);
          }
        } else {
          this.log(
            'TRADE',
            'TWAP',
            `Executed slice ${sliceIdx + 1}/${active.slices.length} for ${active.sleeve.id} (${sliceQty} ${active.sleeve.symbol} @ ${execPrice})`
          );
          active.timer = setTimeout(() => {
            void runNextSlice();
          }, params.intervalMs);
          active.timer.unref();
          this.onStateChanged?.();
        }
      } catch (err) {
        this.activeTwapSessions.delete(params.parentOrderId);
        this.execRepo.updateOrderState(params.parentOrderId, {
          status: active.filledQty > 0 ? 'PARTIALLY_FILLED' : 'REJECTED',
          remainingQty: 0,
        });
        this.log(
          'ERROR',
          'TWAP',
          `TWAP slice ${sliceIdx + 1} failed for ${active.sleeve.id}: ${
            err instanceof Error ? err.message : 'unknown'
          }`
        );
        // Protect already-filled partial TWAP exposure instead of leaving it orphaned without a stop-loss
        if (active.filledQty > 0) {
          const avgFillPrice = Number((active.weightedPriceNum / active.filledQty).toFixed(6));
          const partialOrder = this.execRepo.getOrderById(params.parentOrderId);
          this.finalizeFilledPosition({
            orderId: params.parentOrderId,
            exchangeOrderId: partialOrder?.exchangeOrderId ?? `twap-${params.parentOrderId.slice(0, 8)}`,
            orderLinkId: partialOrder?.orderLinkId ?? sliceLink,
            sleeve: active.sleeve,
            side: active.side,
            qty: active.filledQty,
            fillPrice: avgFillPrice,
            benchmarkPrice: active.benchmarkPrice,
            stopLoss: active.stopLoss,
            takeProfit: active.takeProfit,
            trailingStopPrice: active.trailingStopPrice,
            slDistance: active.slDistance,
            effectiveLeverage: active.effectiveLeverage,
            orderType: 'TWAP_SLICE',
            statusOverride: 'PARTIALLY_FILLED',
            isMaker: false,
            sliceIndex: active.nextSliceIdx,
            sliceTotal: active.slices.length,
            reduceOnly: active.reduceOnly,
            timestamp: Date.now(),
            isReplay: false,
          });
          await this.resyncSymbolPartialStops(active.sleeve.symbol);
        }
        this.onStateChanged?.();
      }
    };

    await runNextSlice();
  }

  private finalizeFilledPosition(params: {
    orderId: string;
    exchangeOrderId: string;
    orderLinkId: string;
    sleeve: SleeveState;
    side: PositionSide;
    qty: number;
    fillPrice: number;
    benchmarkPrice?: number | null;
    stopLoss: number;
    takeProfit: number | null;
    trailingStopPrice: number | null;
    slDistance: number;
    effectiveLeverage: number;
    orderType: OrderMode;
    statusOverride?: OrderStatus;
    isMaker: boolean;
    chaseAttempts?: number;
    sliceIndex?: number | null;
    sliceTotal?: number | null;
    reduceOnly: boolean;
    feeUsdtOverride?: number;
    execId?: string | null;
    timestamp: number;
    isReplay: boolean;
  }): Position {
    const notionalUsdt = Number((params.qty * params.fillPrice).toFixed(2));
    const marginUsdt = Number((notionalUsdt / Math.max(1, params.effectiveLeverage)).toFixed(2));
    const entryFee =
      params.feeUsdtOverride ??
      Number(
        (notionalUsdt * (params.isMaker ? BYBIT_MAKER_FEE_RATE : BYBIT_TAKER_FEE_RATE)).toFixed(4)
      );

    const existingOrder = this.execRepo.getOrderById(params.orderId);
    const benchmarkPrice = params.benchmarkPrice ?? existingOrder?.benchmarkPrice ?? params.fillPrice;
    const chaseAttempts = params.chaseAttempts ?? existingOrder?.chaseAttempts ?? 0;
    const slippage = computeSlippageMetrics({
      side: params.side,
      benchmarkPrice,
      fillPrice: params.fillPrice,
      qty: params.qty,
    });

    if (!existingOrder) {
      this.execRepo.recordOrder({
        id: params.orderId,
        sleeveId: params.sleeve.id,
        symbol: params.sleeve.symbol,
        side: params.side,
        orderType: params.orderType,
        qty: params.qty,
        filledQty: params.qty,
        remainingQty: 0,
        price: params.fillPrice,
        avgFillPrice: params.fillPrice,
        stopLoss: params.stopLoss,
        takeProfit: params.takeProfit,
        tpslMode: 'PARTIAL',
        reduceOnly: params.reduceOnly,
        status: params.statusOverride ?? 'FILLED',
        exchangeOrderId: params.exchangeOrderId,
        orderLinkId: params.orderLinkId,
        benchmarkPrice,
        slippageBps: slippage.slippageBps,
        slippageUsdt: slippage.slippageUsdt,
        chaseAttempts,
        sliceIndex: params.sliceIndex ?? null,
        sliceTotal: params.sliceTotal ?? null,
        timestamp: params.timestamp,
      });
    } else {
      this.execRepo.updateOrderState(params.orderId, {
        status: params.statusOverride ?? 'FILLED',
        filledQty: params.qty,
        remainingQty: 0,
        avgFillPrice: params.fillPrice,
        exchangeOrderId: params.exchangeOrderId,
        benchmarkPrice,
        slippageBps: slippage.slippageBps,
        slippageUsdt: slippage.slippageUsdt,
        chaseAttempts,
      });
    }

    const existingFillSummary = this.execRepo.getOrderFillSummary(params.orderId);
    if (existingFillSummary.count === 0) {
      this.execRepo.recordFill({
        id: crypto.randomUUID(),
        execId: params.execId ?? null,
        orderId: params.orderId,
        sleeveId: params.sleeve.id,
        symbol: params.sleeve.symbol,
        side: params.side,
        qty: params.qty,
        fillPrice: params.fillPrice,
        benchmarkPrice,
        slippageBps: slippage.slippageBps,
        slippageUsdt: slippage.slippageUsdt,
        feeUsdt: entryFee,
        isMaker: params.isMaker,
        algoType: params.orderType,
        chaseAttempts,
        filledAt: params.timestamp,
      });
    }

    const position: Position = {
      id: crypto.randomUUID(),
      sleeveId: params.sleeve.id,
      symbol: params.sleeve.symbol,
      engine: params.sleeve.engine,
      side: params.side,
      qty: params.qty,
      entryPrice: params.fillPrice,
      markPrice: params.fillPrice,
      stopLoss: params.stopLoss,
      takeProfit: params.takeProfit,
      trailingStopPrice: params.trailingStopPrice,
      leverage: Number(params.effectiveLeverage.toFixed(2)),
      notionalUsdt,
      marginUsdt,
      unrealizedPnl: 0,
      unrealizedPnlPct: 0,
      slDistancePct: Number((params.slDistance * 100).toFixed(2)),
      exchangeOrderId: params.exchangeOrderId,
      openedAt: params.timestamp,
    };

    this.execRepo.upsertPosition(position);
    const latest = this.execRepo.getSleeveById(params.sleeve.id) ?? params.sleeve;
    this.execRepo.updateSleeve({
      ...latest,
      currentSide: params.side,
    });

    if (!params.isReplay) {
      this.log(
        'TRADE',
        'Execution',
        `Opened ${params.sleeve.id} ${params.side} ${params.qty} ${params.sleeve.symbol} @ ${params.fillPrice} (Slip: ${slippage.slippageBps >= 0 ? '+' : ''}${slippage.slippageBps} bps, Algo: ${params.orderType}, Lev: ${position.leverage}x)`,
        {
          sleeveId: params.sleeve.id,
          side: params.side,
          qty: params.qty,
          entryPrice: params.fillPrice,
          slippageBps: slippage.slippageBps,
          chaseAttempts,
        }
      );
      void this.alerts.sendAlert(
        'TRADE_OPEN',
        `${params.sleeve.symbol} ${params.side} Opened (${params.sleeve.engine})`,
        `Qty: ${params.qty} @ ${params.fillPrice} | Slip: ${slippage.slippageBps} bps | SL: ${params.stopLoss}`
      );
      this.onStateChanged?.();
    }

    return position;
  }

  private schedulePostOnlyWatcher(
    params: Omit<PendingPostOnlyContext, 'timer' | 'chaseIntervalTimer'> & { timeoutMs: number }
  ): void {
    const config = this.getConfig();
    const timer = setTimeout(() => {
      void this.handlePostOnlyTimeout(params.orderId);
    }, params.timeoutMs);
    timer.unref();

    const ctx: PendingPostOnlyContext = { ...params, timer };

    if (params.isChase) {
      const chaseIntervalTimer = setInterval(() => {
        void this.handleOrderbookChaseTick(params.orderId);
      }, config.chaseIntervalSec * 1000);
      chaseIntervalTimer.unref();
      ctx.chaseIntervalTimer = chaseIntervalTimer;
    }

    this.pendingPostOnly.set(params.orderId, ctx);
  }

  private clearPostOnlyWatcher(orderId: string): PendingPostOnlyContext | null {
    const ctx = this.pendingPostOnly.get(orderId) ?? null;
    if (ctx) {
      clearTimeout(ctx.timer);
      if (ctx.chaseIntervalTimer) {
        clearInterval(ctx.chaseIntervalTimer);
      }
      this.pendingPostOnly.delete(orderId);
    }
    return ctx;
  }

  private async handleOrderbookChaseTick(orderId: string): Promise<void> {
    const ctx = this.pendingPostOnly.get(orderId);
    if (!ctx) return;

    const order = this.execRepo.getOrderById(orderId);
    if (!order || order.status === 'FILLED' || order.status === 'CANCELLED' || order.status === 'REJECTED') {
      this.clearPostOnlyWatcher(orderId);
      return;
    }

    const config = this.getConfig();
    const inst = this.marketData.getInstrument(order.symbol);
    const quote = this.marketData.getOrderbook(order.symbol);

    const decision = evaluateOrderbookChaseStep({
      side: ctx.side,
      currentLimitPrice: ctx.currentLimitPrice,
      bestBid: quote.bidPrice,
      bestAsk: quote.askPrice,
      benchmarkPrice: ctx.benchmarkPrice,
      tickSize: inst.tickSize,
      chaseAttempts: ctx.chaseAttempts,
      maxAttempts: config.chaseMaxAttempts,
      maxDriftBps: config.chaseMaxDriftBps,
    });

    if (decision.action === 'HOLD') {
      return;
    }

    if (decision.action === 'FALLBACK') {
      this.log(
        'INFO',
        'OrderbookChase',
        `${order.sleeveId} chase triggered fallback: ${decision.reason}`
      );
      await this.handlePostOnlyTimeout(orderId);
      return;
    }

    // AMEND resting Post-Only Limit order in place on Bybit V5 (Testnet / Mainnet)
    try {
      await this.bybit.amendOrder({
        symbol: order.symbol,
        orderId: order.exchangeOrderId,
        price: decision.targetPrice,
      });
      ctx.chaseAttempts += 1;
      ctx.currentLimitPrice = decision.targetPrice;
      this.execRepo.updateOrderState(order.id, {
        price: decision.targetPrice,
        chaseAttempts: ctx.chaseAttempts,
      });
      this.log(
        'TRADE',
        'OrderbookChase',
        `Amended ${order.sleeveId} ${ctx.side} Post-Only limit -> ${decision.targetPrice} (attempt ${ctx.chaseAttempts}/${config.chaseMaxAttempts}, drift ${decision.driftBps} bps)`
      );
      this.onStateChanged?.();
    } catch (err) {
      this.log(
        'WARN',
        'OrderbookChase',
        `Bybit order amend skipped for ${order.sleeveId}: ${
          err instanceof Error ? err.message : 'unknown'
        }`
      );
    }
  }

  private async handlePostOnlyTimeout(orderId: string): Promise<void> {
    const ctx = this.clearPostOnlyWatcher(orderId);
    if (!ctx) return;

    const config = this.getConfig();
    const order = this.execRepo.getOrderById(orderId);
    if (!order || order.status === 'FILLED' || order.status === 'CANCELLED' || order.status === 'REJECTED') {
      return;
    }

    const inst = this.marketData.getInstrument(order.symbol);

    // Sync exact fill progress from Bybit REST before cancelling
    let currentOrder = order;
    try {
      const liveOrders = await this.bybit.fetchRealtimeOrders({
        symbol: order.symbol,
        orderId: order.exchangeOrderId,
      });
      const live = liveOrders[0];
      if (live) {
        const mappedStatus = mapBybitOrderStatus(live.orderStatus);
        this.execRepo.updateOrderState(order.id, {
          status: mappedStatus,
          filledQty: live.cumExecQty,
          remainingQty: live.leavesQty,
          avgFillPrice: live.avgPrice ?? order.avgFillPrice,
        });
        currentOrder = this.execRepo.getOrderById(order.id) ?? order;
      }
    } catch {
      // Proceed with local tracked remaining qty
    }

    const decision = evaluatePostOnlyTimeout({
      status: currentOrder.status,
      remainingQty: currentOrder.remainingQty,
      minOrderQty: inst.minOrderQty,
      qtyStep: inst.qtyStep,
      fallbackPolicy: config.postOnlyFallback,
    });

    if (decision.action === 'NONE') {
      return;
    }

    let cancelFailed = false;
    try {
      await this.bybit.cancelOrder({
        symbol: currentOrder.symbol,
        orderId: currentOrder.exchangeOrderId,
      });
    } catch {
      cancelFailed = true;
    }

    // Re-verify exchange fill state after cancel (prevents double-fill if order filled in flight before cancel)
    if (cancelFailed || decision.action === 'CANCEL_AND_MARKET_FALLBACK') {
      try {
        const postCancelOrders = await this.bybit.fetchRealtimeOrders({
          symbol: currentOrder.symbol,
          orderId: currentOrder.exchangeOrderId,
        });
        const liveAfterCancel = postCancelOrders[0];
        if (liveAfterCancel) {
          const mappedAfter = mapBybitOrderStatus(liveAfterCancel.orderStatus);
          this.execRepo.updateOrderState(currentOrder.id, {
            status: mappedAfter,
            filledQty: liveAfterCancel.cumExecQty,
            remainingQty: liveAfterCancel.leavesQty,
            avgFillPrice: liveAfterCancel.avgPrice ?? currentOrder.avgFillPrice,
          });
          currentOrder = this.execRepo.getOrderById(currentOrder.id) ?? currentOrder;
          if (mappedAfter === 'FILLED' || (liveAfterCancel.cumExecQty >= currentOrder.qty - inst.qtyStep * 0.5 && liveAfterCancel.leavesQty <= 0)) {
            const fillPrice =
              liveAfterCancel.avgPrice ??
              currentOrder.avgFillPrice ??
              currentOrder.price ??
              this.marketData.getPrice(currentOrder.symbol);
            this.finalizeFilledPosition({
              orderId: currentOrder.id,
              exchangeOrderId: currentOrder.exchangeOrderId,
              orderLinkId: currentOrder.orderLinkId,
              sleeve: ctx.sleeve,
              side: ctx.side,
              qty: liveAfterCancel.cumExecQty > 0 ? liveAfterCancel.cumExecQty : currentOrder.qty,
              fillPrice,
              benchmarkPrice: ctx.benchmarkPrice,
              stopLoss: ctx.stopLoss,
              takeProfit: ctx.takeProfit,
              trailingStopPrice: ctx.trailingStopPrice,
              slDistance: ctx.slDistance,
              effectiveLeverage: ctx.effectiveLeverage,
              orderType: ctx.isChase ? 'POST_ONLY_CHASE' : 'POST_ONLY_LIMIT',
              isMaker: true,
              chaseAttempts: ctx.chaseAttempts,
              reduceOnly: ctx.reduceOnly,
              timestamp: Date.now(),
              isReplay: false,
            });
            if (ctx.needsNetStopResync) {
              await this.resyncSymbolPartialStops(currentOrder.symbol);
            }
            this.onStateChanged?.();
            return;
          }
        }
      } catch {
        if (cancelFailed && decision.action === 'CANCEL_AND_MARKET_FALLBACK') {
          this.log(
            'WARN',
            'PostOnly',
            `Aborted Post-Only timeout Market fallback for ${currentOrder.sleeveId}: cancel failed and order status could not be verified`
          );
          this.onStateChanged?.();
          return;
        }
      }
    }

    const updatedDecision = evaluatePostOnlyTimeout({
      status: currentOrder.status === 'CANCELLED' ? 'PARTIALLY_FILLED' : currentOrder.status,
      remainingQty: Math.max(0, currentOrder.qty - currentOrder.filledQty),
      minOrderQty: inst.minOrderQty,
      qtyStep: inst.qtyStep,
      fallbackPolicy: config.postOnlyFallback,
    });

    if (updatedDecision.action === 'CANCEL_ONLY' || decision.action === 'CANCEL_ONLY') {
      this.execRepo.updateOrderState(currentOrder.id, {
        status: currentOrder.filledQty > 0 ? 'FILLED' : 'CANCELLED',
        remainingQty: 0,
      });
      this.log(
        'INFO',
        'PostOnly',
        `Post-Only limit timed out for ${currentOrder.sleeveId} (filled=${currentOrder.filledQty}/${currentOrder.qty}); remainder cancelled`
      );
      if (currentOrder.filledQty >= inst.minOrderQty && currentOrder.avgFillPrice) {
        this.finalizeFilledPosition({
          orderId: currentOrder.id,
          exchangeOrderId: currentOrder.exchangeOrderId,
          orderLinkId: currentOrder.orderLinkId,
          sleeve: ctx.sleeve,
          side: ctx.side,
          qty: currentOrder.filledQty,
          fillPrice: currentOrder.avgFillPrice,
          benchmarkPrice: ctx.benchmarkPrice,
          stopLoss: ctx.stopLoss,
          takeProfit: ctx.takeProfit,
          trailingStopPrice: ctx.trailingStopPrice,
          slDistance: ctx.slDistance,
          effectiveLeverage: ctx.effectiveLeverage,
          orderType: ctx.isChase ? 'POST_ONLY_CHASE' : 'POST_ONLY_LIMIT',
          isMaker: true,
          chaseAttempts: ctx.chaseAttempts,
          reduceOnly: ctx.reduceOnly,
          timestamp: Date.now(),
          isReplay: false,
        });
        if (ctx.needsNetStopResync) {
          await this.resyncSymbolPartialStops(currentOrder.symbol);
        }
      }
      this.onStateChanged?.();
      return;
    }

    // CANCEL_AND_MARKET_FALLBACK for the exact remaining unfilled quantity
    const effectiveFallbackQty =
      updatedDecision.action === 'CANCEL_AND_MARKET_FALLBACK'
        ? updatedDecision.fallbackQty
        : decision.fallbackQty;
    try {
      const fallbackLink = `${currentOrder.orderLinkId.slice(0, 26)}-fb`;
      const fallbackRes = await this.bybit.placeOrder({
        symbol: currentOrder.symbol,
        side: ctx.bybitSide,
        orderType: 'Market',
        qty: effectiveFallbackQty,
        stopLoss: ctx.attachPartialTpsl ? ctx.stopLoss : undefined,
        takeProfit: ctx.attachPartialTpsl ? ctx.takeProfit : undefined,
        slTriggerBy: ctx.attachPartialTpsl ? ctx.slTriggerBy : undefined,
        tpOrderType: ctx.attachPartialTpsl ? ctx.tpOrderType : undefined,
        tpLimitPrice: ctx.attachPartialTpsl ? ctx.tpLimitPrice : undefined,
        tpslMode: 'Partial',
        reduceOnly: ctx.reduceOnly,
        orderLinkId: fallbackLink,
      });

      const marketPrice = roundToTickSize(this.marketData.getPrice(currentOrder.symbol), inst.tickSize);
      const merged = applyOrderFillUpdate(
        {
          qty: currentOrder.qty,
          filledQty: currentOrder.filledQty,
          remainingQty: effectiveFallbackQty,
          avgFillPrice: currentOrder.avgFillPrice,
          status: currentOrder.status,
        },
        effectiveFallbackQty,
        marketPrice,
        inst.qtyStep
      );

      this.finalizeFilledPosition({
        orderId: currentOrder.id,
        exchangeOrderId: fallbackRes.orderId,
        orderLinkId: fallbackLink,
        sleeve: ctx.sleeve,
        side: ctx.side,
        qty: merged.filledQty,
        fillPrice: merged.avgFillPrice ?? marketPrice,
        benchmarkPrice: ctx.benchmarkPrice,
        stopLoss: ctx.stopLoss,
        takeProfit: ctx.takeProfit,
        trailingStopPrice: ctx.trailingStopPrice,
        slDistance: ctx.slDistance,
        effectiveLeverage: ctx.effectiveLeverage,
        orderType: ctx.isChase ? 'POST_ONLY_CHASE' : 'POST_ONLY_LIMIT',
        statusOverride: 'FALLBACK_MARKET',
        isMaker: false,
        chaseAttempts: ctx.chaseAttempts,
        reduceOnly: ctx.reduceOnly,
        timestamp: Date.now(),
        isReplay: false,
      });

      this.log(
        'TRADE',
        'PostOnly',
        `Post-Only timed out for ${currentOrder.sleeveId}: cancelled remainder & executed MARKET fallback for ${decision.fallbackQty} ${currentOrder.symbol}`
      );
      if (ctx.needsNetStopResync) {
        await this.resyncSymbolPartialStops(currentOrder.symbol);
      }
    } catch (err) {
      this.execRepo.updateOrderState(currentOrder.id, { status: 'CANCELLED', remainingQty: 0 });
      this.log(
        'ERROR',
        'PostOnly',
        `Post-Only timeout Market fallback failed for ${currentOrder.sleeveId}: ${
          err instanceof Error ? err.message : 'unknown'
        }`
      );
      this.onStateChanged?.();
    }
  }

  public async cancelPendingOrder(orderId: string): Promise<OrderRecord> {
    const order = this.execRepo.getOrderById(orderId);
    if (!order) {
      throw new Error(`Order ${orderId} not found`);
    }
    if (order.status !== 'PENDING' && order.status !== 'PARTIALLY_FILLED') {
      throw new Error(`Order ${orderId} is already ${order.status}`);
    }

    this.clearPostOnlyWatcher(order.id);
    const activeTwap = this.activeTwapSessions.get(order.id);
    if (activeTwap) {
      if (activeTwap.timer) {
        clearTimeout(activeTwap.timer);
      }
      this.activeTwapSessions.delete(order.id);
    }
    if (this.getConfig().mode !== 'PAPER' && !activeTwap) {
      await this.bybit.cancelOrder({
        symbol: order.symbol,
        orderId: order.exchangeOrderId,
      });
    }

    if (activeTwap && activeTwap.filledQty > 0) {
      const avgFillPrice =
        activeTwap.weightedPriceNum > 0
          ? Number((activeTwap.weightedPriceNum / activeTwap.filledQty).toFixed(6))
          : (order.avgFillPrice ?? activeTwap.benchmarkPrice);
      this.finalizeFilledPosition({
        orderId: order.id,
        exchangeOrderId: order.exchangeOrderId,
        orderLinkId: order.orderLinkId,
        sleeve: activeTwap.sleeve,
        side: activeTwap.side,
        qty: activeTwap.filledQty,
        fillPrice: avgFillPrice,
        benchmarkPrice: activeTwap.benchmarkPrice,
        stopLoss: activeTwap.stopLoss,
        takeProfit: activeTwap.takeProfit,
        trailingStopPrice: activeTwap.trailingStopPrice,
        slDistance: activeTwap.slDistance,
        effectiveLeverage: activeTwap.effectiveLeverage,
        orderType: 'TWAP_SLICE',
        statusOverride: 'CANCELLED',
        isMaker: false,
        sliceIndex: activeTwap.nextSliceIdx,
        sliceTotal: activeTwap.slices.length,
        reduceOnly: activeTwap.reduceOnly,
        timestamp: Date.now(),
        isReplay: false,
      });
      if (this.getConfig().mode !== 'PAPER') {
        await this.resyncSymbolPartialStops(activeTwap.sleeve.symbol);
        await this.reconcileWithExchange().catch((err) => {
          this.log(
            'WARN',
            'TWAP',
            `Post-cancel exchange reconcile failed for ${activeTwap.sleeve.symbol}: ${
              err instanceof Error ? err.message : 'unknown'
            }`
          );
        });
      }
      this.log(
        'WARN',
        'Execution',
        `Cancelled remaining TWAP order ${order.id.slice(0, 8)} (${order.symbol}); finalized & protected filled exposure (${activeTwap.filledQty} @ ${avgFillPrice})`
      );
      this.onStateChanged?.();
      return this.execRepo.getOrderById(order.id) ?? order;
    }

    this.execRepo.updateOrderState(order.id, {
      status: 'CANCELLED',
      remainingQty: 0,
    });
    this.log('INFO', 'Execution', `Cancelled pending order ${order.id.slice(0, 8)} (${order.symbol})`);
    this.onStateChanged?.();
    return this.execRepo.getOrderById(order.id) ?? order;
  }

  public async closeSleevePosition(params: {
    position: Position;
    exitPrice: number;
    reason: ExitReason;
    timestamp: number;
    isReplay?: boolean;
    skipExchangeOrder?: boolean;
    actualExitFeeUsdt?: number;
  }): Promise<TradeRecord> {
    const {
      position,
      exitPrice,
      reason,
      timestamp,
      isReplay = false,
      skipExchangeOrder = false,
      actualExitFeeUsdt,
    } = params;
    const config = this.getConfig();
    const instrument = this.marketData.getInstrument(position.symbol);
    const roundedExit = roundToTickSize(exitPrice, instrument.tickSize);

    const openSymbolPositions = this.execRepo
      .getPositions((sym) => this.marketData.getPrice(sym))
      .filter((p) => p.symbol === position.symbol);
    const closePlan = planNetSymbolExecution({
      existingSymbolPositions: openSymbolPositions,
      targetSleeveId: position.sleeveId,
      intent: 'CLOSE',
      side: position.side,
      qty: position.qty,
      qtyStep: instrument.qtyStep,
    });

    const closeOrderId = crypto.randomUUID();
    const closeLinkId = `cls-${closeOrderId.replace(/-/g, '').slice(0, 26)}`;
    let exchangeOrderId = `paper-${closeOrderId.slice(0, 8)}`;

    if (!isReplay && !skipExchangeOrder && config.mode !== 'PAPER' && closePlan.bybitSide) {
      try {
        const res = await this.bybit.placeOrder({
          symbol: position.symbol,
          side: closePlan.bybitSide,
          orderType: 'Market',
          qty: closePlan.orderQty,
          reduceOnly: closePlan.reduceOnly,
          orderLinkId: closeLinkId,
        });
        exchangeOrderId = res.orderId;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'unknown';
        this.log(
          'ERROR',
          'Execution',
          `Bybit close order failed for ${position.sleeveId} (${position.symbol} ${position.side} qty=${closePlan.orderQty}): ${msg}`
        );
        void this.alerts.sendAlert(
          'ERROR',
          `Close Order Failed (${position.symbol})`,
          `${position.sleeveId} ${position.side} close (${reason}) failed: ${msg}. Position remains tracked for retry/reconciliation.`
        );
        throw err;
      }
    }

    if (!isReplay) {
      this.execRepo.recordOrder({
        id: closeOrderId,
        sleeveId: position.sleeveId,
        symbol: position.symbol,
        side: position.side === 'LONG' ? 'SHORT' : 'LONG',
        orderType: 'MARKET',
        qty: position.qty,
        filledQty: position.qty,
        remainingQty: 0,
        price: roundedExit,
        avgFillPrice: roundedExit,
        stopLoss: null,
        takeProfit: null,
        tpslMode: 'PARTIAL',
        stopOrderType:
          reason === 'STOP_LOSS'
            ? 'StopLoss'
            : reason === 'TAKE_PROFIT'
              ? 'TakeProfit'
              : reason === 'TRAILING_STOP'
                ? 'TrailingStop'
                : null,
        reduceOnly: closePlan.reduceOnly,
        status: 'FILLED',
        exchangeOrderId,
        orderLinkId: closeLinkId,
        timestamp,
      });
    }

    const priceDiff =
      position.side === 'LONG'
        ? roundedExit - position.entryPrice
        : position.entryPrice - roundedExit;
    const grossPnl = Number((priceDiff * position.qty).toFixed(2));
    const entryFeeRate =
      config.orderMode === 'POST_ONLY_LIMIT' || config.orderMode === 'POST_ONLY_CHASE'
        ? BYBIT_MAKER_FEE_RATE
        : BYBIT_TAKER_FEE_RATE;
    const exitFeeRate =
      reason === 'TAKE_PROFIT' ? BYBIT_MAKER_FEE_RATE : BYBIT_TAKER_FEE_RATE;
    const estimatedFees =
      position.notionalUsdt * entryFeeRate + position.qty * roundedExit * exitFeeRate;
    const fees = Number(
      (actualExitFeeUsdt !== undefined
        ? position.notionalUsdt * entryFeeRate + Math.abs(actualExitFeeUsdt)
        : estimatedFees
      ).toFixed(2)
    );
    const netPnl = Number((grossPnl - fees).toFixed(2));

    const riskPriceDist = Math.abs(position.entryPrice - position.stopLoss);
    const rMultiple =
      riskPriceDist > 0 ? Number((priceDiff / riskPriceDist).toFixed(2)) : 0;

    const trade: TradeRecord = {
      id: crypto.randomUUID(),
      sleeveId: position.sleeveId,
      symbol: position.symbol,
      engine: position.engine,
      side: position.side,
      qty: position.qty,
      entryPrice: position.entryPrice,
      exitPrice: roundedExit,
      stopLoss: position.stopLoss,
      takeProfit: position.takeProfit,
      rMultiple,
      grossPnl,
      fees,
      netPnl,
      exitReason: reason,
      orderType: config.orderMode,
      openedAt: position.openedAt,
      closedAt: timestamp,
    };

    this.execRepo.insertTrade(trade);
    this.execRepo.deletePositionBySleeveId(position.sleeveId);

    const sleeve = this.execRepo.getSleeveById(position.sleeveId);
    if (sleeve) {
      const allowLockout = this.reentryLockoutResolver();
      const triggersLockout = allowLockout && shouldTriggerLockout(reason);
      this.execRepo.updateSleeve({
        ...sleeve,
        allocatedEquity: Number(Math.max(100, sleeve.allocatedEquity + netPnl).toFixed(2)),
        realizedPnl: Number((sleeve.realizedPnl + netPnl).toFixed(2)),
        currentSide: null,
        lockoutDirection: triggersLockout ? position.side : sleeve.lockoutDirection,
        lockoutReason: triggersLockout ? reason : sleeve.lockoutReason,
      });
    }

    if (config.mode === 'PAPER' && this.paperSpotOverlay?.enabled) {
      this.paperSpotOverlay.usdtCash = Number((this.paperSpotOverlay.usdtCash + netPnl).toFixed(2));
      this.persistSpotOverlayState();
      this.execRepo.saveWalletSnapshot(this.getWalletSnapshot());
    }

    if (!isReplay && !skipExchangeOrder && config.mode !== 'PAPER' && closePlan.needsNetStopResync) {
      await this.resyncSymbolPartialStops(position.symbol);
    }

    if (!isReplay) {
      this.log(
        reason === 'STOP_LOSS' || reason === 'KILL_SWITCH' ? 'RISK' : 'TRADE',
        'Execution',
        `Closed ${position.sleeveId} ${position.side} @ ${roundedExit} via ${reason} | Net PnL: ${
          netPnl >= 0 ? '+' : ''
        }$${netPnl.toFixed(2)} (${rMultiple >= 0 ? '+' : ''}${rMultiple}R)`,
        { tradeId: trade.id, reason, netPnl, rMultiple }
      );
      if (reason === 'STOP_LOSS' || reason === 'TAKE_PROFIT' || reason === 'TRAILING_STOP') {
        void this.alerts.sendAlert(
          'SL_TP_HIT',
          `${position.symbol} ${reason} (${position.sleeveId})`,
          `Exit: ${roundedExit} | Net PnL: $${netPnl.toFixed(2)} (${rMultiple}R)`
        );
      }
      this.onStateChanged?.();
    }

    return trade;
  }

  /**
   * Synchronizes Partial TP/SL orders for all surviving sleeves on a shared symbol in live modes.
   */
  private async resyncSymbolPartialStops(symbol: TradingSymbol): Promise<void> {
    if (this.getConfig().mode === 'PAPER') return;
    const remaining = this.execRepo
      .getPositions((sym) => this.marketData.getPrice(sym))
      .filter((p) => p.symbol === symbol);
    const tpOrderType = this.defaultTpOrderTypeResolver();
    for (const pos of remaining) {
      const activeStop = getEffectiveProtectiveStop(pos);
      if (!Number.isFinite(activeStop) || activeStop <= 0) {
        continue;
      }
      try {
        await this.bybit.setTradingStop(symbol, activeStop, pos.takeProfit, {
          tpslMode: 'Partial',
          size: pos.qty,
          slTriggerBy: 'MarkPrice',
          tpOrderType: pos.takeProfit !== null ? tpOrderType : undefined,
          tpLimitPrice: pos.takeProfit !== null && tpOrderType === 'Limit' ? pos.takeProfit : undefined,
        });
      } catch (err) {
        this.log(
          'WARN',
          'Reconciler',
          `Partial stop resync warning for ${pos.sleeveId}: ${
            err instanceof Error ? err.message : 'unknown'
          }`
        );
      }
    }
  }

  /**
   * Private WS handlers — keep SQLite virtual sleeve ledger, active orders, funding ledger,
   * and Unified Account wallet strictly synchronized with Bybit V5 exchange events.
   */
  public handlePrivateOrder(ev: BybitPrivateOrderEvent): void {
    const order = this.execRepo.getOrderByExchangeOrLinkId(ev.orderId, ev.orderLinkId);
    if (!order) return;

    const status = mapBybitOrderStatus(ev.orderStatus);
    this.execRepo.updateOrderState(order.id, {
      status,
      filledQty: ev.cumExecQty,
      remainingQty: ev.leavesQty,
      avgFillPrice: ev.avgPrice ?? order.avgFillPrice,
      stopOrderType: ev.stopOrderType || order.stopOrderType,
    });

    if (status === 'FILLED' || status === 'CANCELLED' || status === 'REJECTED') {
      const ctx = this.clearPostOnlyWatcher(order.id);
      if (ctx && status === 'FILLED' && ev.cumExecQty > 0) {
        const fillPrice = ev.avgPrice ?? order.price ?? this.marketData.getPrice(order.symbol);
        this.finalizeFilledPosition({
          orderId: order.id,
          exchangeOrderId: ev.orderId,
          orderLinkId: order.orderLinkId,
          sleeve: ctx.sleeve,
          side: ctx.side,
          qty: ev.cumExecQty,
          fillPrice,
          stopLoss: ctx.stopLoss,
          takeProfit: ctx.takeProfit,
          trailingStopPrice: ctx.trailingStopPrice,
          slDistance: ctx.slDistance,
          effectiveLeverage: ctx.effectiveLeverage,
          orderType: order.orderType,
          isMaker:
            order.orderType === 'POST_ONLY_LIMIT' ||
            order.orderType === 'POST_ONLY_CHASE',
          reduceOnly: ctx.reduceOnly,
          timestamp: ev.updatedTime,
          isReplay: false,
          benchmarkPrice: ctx.benchmarkPrice,
          chaseAttempts: ctx.chaseAttempts,
        });
        if (ctx.needsNetStopResync) {
          void this.resyncSymbolPartialStops(order.symbol);
        }
      }
    }

    this.onStateChanged?.();
  }

  public async handlePrivateExecution(ev: BybitPrivateExecutionEvent): Promise<void> {
    if (ev.execId && this.execRepo.hasExecId(ev.execId)) {
      return; // Strictly idempotent against WS replays & reconnects
    }

    const classified = classifyPrivateExecution({
      execType: ev.execType,
      stopOrderType: ev.stopOrderType,
    });

    if (classified.kind === 'FUNDING') {
      const openSymbolPositions = this.execRepo
        .getPositions((sym) => this.marketData.getPrice(sym))
        .filter((p) => p.symbol === ev.symbol);

      // Bybit reports positive execFee as a cost paid; negate so negative = paid, positive = earned
      const signedFundingUsdt = Number((-ev.execFee).toFixed(4));
      const allocations = allocateFundingAcrossSleeves(openSymbolPositions, signedFundingUsdt);

      const fundingEvent: FundingEvent = {
        id: crypto.randomUUID(),
        execId: ev.execId || `fund-${ev.symbol}-${ev.execTime}`,
        symbol: ev.symbol,
        side: ev.side === 'Buy' ? 'LONG' : 'SHORT',
        positionQty: ev.execQty,
        fundingRate: ev.feeRate,
        feeUsdt: signedFundingUsdt,
        allocatedSleeves: allocations,
        timestamp: ev.execTime,
      };

      const inserted = this.execRepo.recordFundingEvent(fundingEvent);
      if (inserted) {
        const fundingSnap = this.marketData.getFundingSnapshot(ev.symbol);
        const intervalHr = fundingSnap?.fundingIntervalHour ?? 8;
        for (const alloc of allocations) {
          this.execRepo.incrementPositionFunding(
            alloc.sleeveId,
            alloc.feeUsdt,
            intervalHr
          );
          const sleeve = this.execRepo.getSleeveById(alloc.sleeveId);
          if (sleeve) {
            this.execRepo.updateSleeve({
              ...sleeve,
              allocatedEquity: Number(Math.max(100, sleeve.allocatedEquity + alloc.feeUsdt).toFixed(2)),
              realizedPnl: Number((sleeve.realizedPnl + alloc.feeUsdt).toFixed(2)),
            });
          }
        }
        this.log(
          'INFO',
          'Funding',
          `${ev.symbol} ${intervalHr}H funding settled: ${signedFundingUsdt >= 0 ? '+' : ''}$${signedFundingUsdt.toFixed(4)} across ${allocations.length} sleeve(s)`
        );
        this.onStateChanged?.();
      }
      return;
    }

    if (classified.kind === 'STOP_TRIGGER' && classified.exitReason) {
      const now = Date.now();
      for (const [k, rec] of this.handledStopTriggerOrders.entries()) {
        if (now - rec.updatedAt > 10 * 60_000) {
          this.handledStopTriggerOrders.delete(k);
        }
      }

      const stopOrderKey = ev.orderId || '';
      const trackedStop = stopOrderKey ? this.handledStopTriggerOrders.get(stopOrderKey) : undefined;
      if (trackedStop?.completed) {
        // Multi-fill stop execution already closed its matched sleeve; do not erroneously close a sibling sleeve
        return;
      }

      const openSymbolPositions = this.execRepo
        .getPositions((sym) => this.marketData.getPrice(sym))
        .filter((p) => p.symbol === ev.symbol);

      // Match closing side (Sell closes LONG, Buy closes SHORT) and closest sleeve qty/stop price
      const closingPosSide: PositionSide = ev.side === 'Sell' ? 'LONG' : 'SHORT';
      let matched: Position | undefined;
      if (trackedStop) {
        matched = openSymbolPositions.find((p) => p.sleeveId === trackedStop.sleeveId);
      } else {
        const candidates = openSymbolPositions
          .filter((p) => p.side === closingPosSide)
          .sort((a, b) => Math.abs(a.qty - ev.execQty) - Math.abs(b.qty - ev.execQty));
        matched = candidates[0];
      }

      if (matched) {
        this.execRepo.recordFill({
          id: crypto.randomUUID(),
          execId: ev.execId || null,
          orderId: ev.orderId,
          sleeveId: matched.sleeveId,
          symbol: ev.symbol,
          side: closingPosSide,
          qty: ev.execQty,
          fillPrice: ev.execPrice,
          feeUsdt: Math.abs(ev.execFee),
          isMaker: ev.isMaker,
          filledAt: ev.execTime,
        });

        const prevFilled = trackedStop?.filledQty ?? 0;
        const prevWeighted = trackedStop?.weightedPriceSum ?? 0;
        const prevFee = trackedStop?.totalFee ?? 0;
        const nextFilled = prevFilled + Math.max(0, ev.execQty);
        const nextWeighted = prevWeighted + Math.max(0, ev.execQty) * ev.execPrice;
        const nextFee = prevFee + Math.abs(ev.execFee);
        const expectedQty = trackedStop?.expectedQty ?? matched.qty;
        const isComplete =
          ev.execQty <= 0 ||
          nextFilled >= expectedQty * 0.995 ||
          ev.closedSize >= expectedQty * 0.995;

        if (stopOrderKey) {
          this.handledStopTriggerOrders.set(stopOrderKey, {
            sleeveId: matched.sleeveId,
            expectedQty,
            filledQty: nextFilled,
            weightedPriceSum: nextWeighted,
            totalFee: nextFee,
            completed: isComplete,
            updatedAt: now,
          });
        }

        if (isComplete) {
          const vwapExit = nextFilled > 0 ? nextWeighted / nextFilled : ev.execPrice;
          await this.closeSleevePosition({
            position: matched,
            exitPrice: vwapExit,
            reason: classified.exitReason,
            timestamp: ev.execTime,
            skipExchangeOrder: true,
            actualExitFeeUsdt: nextFee,
          });
        }
      }
      return;
    }

    // Standard TRADE execution: update order fill progress & record actual fill
    const order = this.execRepo.getOrderByExchangeOrLinkId(ev.orderId, ev.orderLinkId);
    if (!order) return;

    const inst = this.marketData.getInstrument(ev.symbol);
    const benchmarkPrice = order.benchmarkPrice ?? order.price ?? ev.execPrice;
    const fillSlip = computeSlippageMetrics({
      side: order.side,
      benchmarkPrice,
      fillPrice: ev.execPrice,
      qty: ev.execQty,
    });

    const wasAlreadyFinalized =
      order.status === 'FILLED' || order.status === 'FALLBACK_MARKET';
    const existingFillSummary = this.execRepo.getOrderFillSummary(order.id);

    if (wasAlreadyFinalized) {
      let recordedSplit = false;
      if (existingFillSummary.syntheticCount > 0) {
        // Replace synthetic fill (exec_id=NULL) created during live Market/privateOrder finalize
        // with the authoritative exchange execution carrying execId & actual fee/price.
        this.execRepo.deleteSyntheticFillsForOrder(order.id);
        this.execRepo.recordFill({
          id: crypto.randomUUID(),
          execId: ev.execId || null,
          orderId: order.id,
          sleeveId: order.sleeveId,
          symbol: ev.symbol,
          side: order.side,
          qty: ev.execQty,
          fillPrice: ev.execPrice,
          benchmarkPrice,
          slippageBps: fillSlip.slippageBps,
          slippageUsdt: fillSlip.slippageUsdt,
          feeUsdt: Math.abs(ev.execFee),
          isMaker: ev.isMaker,
          algoType: order.orderType,
          chaseAttempts: order.chaseAttempts,
          filledAt: ev.execTime,
        });
        recordedSplit = true;
      } else if (
        ev.execId &&
        existingFillSummary.totalQty < order.qty - inst.qtyStep * 0.5
      ) {
        // Additional partial execution split for an already-finalized order
        recordedSplit = this.execRepo.recordFill({
          id: crypto.randomUUID(),
          execId: ev.execId,
          orderId: order.id,
          sleeveId: order.sleeveId,
          symbol: ev.symbol,
          side: order.side,
          qty: ev.execQty,
          fillPrice: ev.execPrice,
          benchmarkPrice,
          slippageBps: fillSlip.slippageBps,
          slippageUsdt: fillSlip.slippageUsdt,
          feeUsdt: Math.abs(ev.execFee),
          isMaker: ev.isMaker,
          algoType: order.orderType,
          chaseAttempts: order.chaseAttempts,
          filledAt: ev.execTime,
        });
      }
      if (recordedSplit) {
        const updatedSummary = this.execRepo.getOrderFillSummary(order.id);
        const weightedAvgFillPrice =
          updatedSummary.totalQty > 0
            ? updatedSummary.totalNotional / updatedSummary.totalQty
            : ev.execPrice;
        const aggSlip = computeSlippageMetrics({
          side: order.side,
          benchmarkPrice,
          fillPrice: weightedAvgFillPrice,
          qty: updatedSummary.totalQty > 0 ? updatedSummary.totalQty : order.filledQty,
        });
        this.execRepo.updateOrderState(order.id, {
          avgFillPrice: weightedAvgFillPrice,
          slippageBps: aggSlip.slippageBps,
          slippageUsdt: aggSlip.slippageUsdt,
        });
      }
      this.onStateChanged?.();
      return;
    }

    const updatedFill = applyOrderFillUpdate(
      {
        qty: order.qty,
        filledQty: order.filledQty,
        remainingQty: order.remainingQty,
        avgFillPrice: order.avgFillPrice,
        status: order.status,
      },
      ev.execQty,
      ev.execPrice,
      inst.qtyStep
    );

    if (existingFillSummary.syntheticCount > 0) {
      this.execRepo.deleteSyntheticFillsForOrder(order.id);
    }
    this.execRepo.recordFill({
      id: crypto.randomUUID(),
      execId: ev.execId || null,
      orderId: order.id,
      sleeveId: order.sleeveId,
      symbol: ev.symbol,
      side: order.side,
      qty: ev.execQty,
      fillPrice: ev.execPrice,
      benchmarkPrice,
      slippageBps: fillSlip.slippageBps,
      slippageUsdt: fillSlip.slippageUsdt,
      feeUsdt: Math.abs(ev.execFee),
      isMaker: ev.isMaker,
      algoType: order.orderType,
      chaseAttempts: order.chaseAttempts,
      filledAt: ev.execTime,
    });

    this.execRepo.updateOrderState(order.id, {
      status: updatedFill.status,
      filledQty: updatedFill.filledQty,
      remainingQty: updatedFill.remainingQty,
      avgFillPrice: updatedFill.avgFillPrice,
      slippageBps: fillSlip.slippageBps,
      slippageUsdt: fillSlip.slippageUsdt,
    });

    if (updatedFill.status === 'FILLED') {
      const ctx = this.clearPostOnlyWatcher(order.id);
      if (ctx) {
        this.finalizeFilledPosition({
          orderId: order.id,
          exchangeOrderId: ev.orderId,
          orderLinkId: order.orderLinkId,
          sleeve: ctx.sleeve,
          side: ctx.side,
          qty: updatedFill.filledQty,
          fillPrice: updatedFill.avgFillPrice ?? ev.execPrice,
          stopLoss: ctx.stopLoss,
          takeProfit: ctx.takeProfit,
          trailingStopPrice: ctx.trailingStopPrice,
          slDistance: ctx.slDistance,
          effectiveLeverage: ctx.effectiveLeverage,
          orderType: order.orderType,
          isMaker: ev.isMaker,
          reduceOnly: ctx.reduceOnly,
          feeUsdtOverride: Math.abs(ev.execFee),
          execId: ev.execId || null,
          timestamp: ev.execTime,
          isReplay: false,
        });
        if (ctx.needsNetStopResync) {
          await this.resyncSymbolPartialStops(ev.symbol);
        }
      }
    }

    this.onStateChanged?.();
  }

  public handlePrivatePosition(pos: BybitPositionSnapshot): void {
    const prev = this.liveExchangePositions.get(pos.symbol);
    this.liveExchangePositions.set(pos.symbol, {
      symbol: pos.symbol,
      side: pos.side,
      size: pos.size,
      avgPrice: pos.avgPrice,
      stopLoss: pos.stopLoss,
      takeProfit: pos.takeProfit,
      conditionalStopCount: prev?.conditionalStopCount ?? (pos.stopLoss ? 1 : 0),
    });
    this.onStateChanged?.();
  }

  public handlePrivateWallet(wallet: BybitWalletBalance): void {
    const prev = this.execRepo.getWalletSnapshot();
    const normalizedCoins = normalizeWalletCoinHoldings(wallet.coins);
    let resolvedCoins = prev?.coins;
    if (wallet.isPartial && normalizedCoins.length > 0 && prev?.coins && prev.coins.length > 0) {
      const merged = new Map(prev.coins.map((c) => [c.coin.toUpperCase(), c]));
      for (const coin of normalizedCoins) {
        merged.set(coin.coin.toUpperCase(), coin);
      }
      resolvedCoins = normalizeWalletCoinHoldings(Array.from(merged.values()));
    } else if (normalizedCoins.length > 0) {
      resolvedCoins = normalizedCoins;
    }
    const resolvedBtcSpotQty =
      wallet.btcSpotQty !== undefined ? wallet.btcSpotQty : prev?.btcSpotQty;
    const resolvedBtcSpotValueUsdt =
      wallet.btcSpotValueUsdt !== undefined ? wallet.btcSpotValueUsdt : prev?.btcSpotValueUsdt;
    const resolvedUsdtWalletBalance =
      wallet.usdtWalletBalance !== undefined ? wallet.usdtWalletBalance : prev?.usdtWalletBalance;
    const resolvedUsdtBorrowBalance =
      wallet.usdtBorrowBalance !== undefined ? wallet.usdtBorrowBalance : prev?.usdtBorrowBalance;
    const resolvedCollateralRatio =
      wallet.collateralValueRatio !== undefined && wallet.collateralValueRatio !== null
        ? wallet.collateralValueRatio
        : (prev?.collateralValueRatio ?? null);
    const resolvedBorrowApr =
      wallet.estimatedBorrowAprPct !== undefined && wallet.estimatedBorrowAprPct !== null
        ? wallet.estimatedBorrowAprPct
        : (prev?.estimatedBorrowAprPct ?? null);
    const resolvedImRate =
      wallet.accountImRatePct !== undefined && wallet.accountImRatePct !== null
        ? wallet.accountImRatePct
        : (prev?.accountImRatePct ?? null);
    const resolvedMmRate =
      wallet.accountMmRatePct !== undefined && wallet.accountMmRatePct !== null
        ? wallet.accountMmRatePct
        : (prev?.accountMmRatePct ?? null);
    const resolvedMaintMargin =
      wallet.totalMaintenanceMarginUsdt !== undefined && wallet.totalMaintenanceMarginUsdt !== null
        ? wallet.totalMaintenanceMarginUsdt
        : (prev?.totalMaintenanceMarginUsdt ?? null);
    this.execRepo.saveWalletSnapshot({
      source: 'BYBIT_UNIFIED',
      totalEquityUsdt: wallet.totalEquityUsdt,
      availableBalanceUsdt: wallet.availableBalanceUsdt,
      totalMarginBalanceUsdt: wallet.totalMarginBalanceUsdt,
      cumulativeFundingUsdt: this.execRepo.getCumulativeFundingUsdt(),
      coins: resolvedCoins,
      btcSpotQty: resolvedBtcSpotQty,
      btcSpotValueUsdt: resolvedBtcSpotValueUsdt,
      collateralValueRatio: resolvedCollateralRatio,
      usdtWalletBalance: resolvedUsdtWalletBalance,
      usdtBorrowBalance: resolvedUsdtBorrowBalance,
      estimatedBorrowAprPct: resolvedBorrowApr,
      accountImRatePct: resolvedImRate,
      accountMmRatePct: resolvedMmRate,
      totalMaintenanceMarginUsdt: resolvedMaintMargin,
      updatedAt: wallet.timestamp,
    });
    this.onStateChanged?.();
  }

  /**
   * Monitors real-time ticker prices against open positions:
   * - Updates Trailing ATR stop monotonically AND pushes live updates to Bybit V5 in TESTNET/MAINNET
   * - Simulates SL/TP/Trailing hits in PAPER mode
   */
  public async evaluateLiveStops(symbol: TradingSymbol, price: number): Promise<boolean> {
    const config = this.getConfig();
    const positions = this.execRepo
      .getPositions((sym) => (sym === symbol ? price : this.marketData.getPrice(sym)))
      .filter((p) => p.symbol === symbol);

    let changed = false;
    const instrument = this.marketData.getInstrument(symbol);

    for (const pos of positions) {
      if (pos.trailingStopPrice !== null) {
        const sleeve = this.execRepo.getSleeveById(pos.sleeveId);
        const atr = sleeve?.atr14 ?? pos.entryPrice * 0.02;
        const nextTrail = updateTrailingAtrStop(
          pos.side,
          price,
          atr,
          config.trailingAtrMultiplier,
          pos.trailingStopPrice,
          instrument.tickSize
        );
        if (nextTrail !== pos.trailingStopPrice) {
          const prevEffectiveStop = getEffectiveProtectiveStop(pos);
          this.execRepo.upsertPosition({ ...pos, markPrice: price, trailingStopPrice: nextTrail });
          pos.trailingStopPrice = nextTrail;
          const nextEffectiveStop = getEffectiveProtectiveStop(pos);

          // Push updated Trailing ATR stop to Bybit V5 only once it strictly tightens beyond the hard stop-loss
          const strictlyTighter =
            pos.side === 'LONG'
              ? nextEffectiveStop > prevEffectiveStop
              : nextEffectiveStop < prevEffectiveStop;
          if (config.mode !== 'PAPER' && strictlyTighter) {
            const now = Date.now();
            const lastPush = this.lastTrailPushAt.get(pos.sleeveId) ?? 0;
            if (now - lastPush >= TRAIL_PUSH_THROTTLE_MS) {
              this.lastTrailPushAt.set(pos.sleeveId, now);
              try {
                await this.bybit.setTradingStop(pos.symbol, nextEffectiveStop, pos.takeProfit, {
                  tpslMode: 'Partial',
                  size: pos.qty,
                  slTriggerBy: 'MarkPrice',
                });
                this.log(
                  'TRADE',
                  'TrailingStop',
                  `Ratcheted live Bybit Partial trailing stop for ${pos.sleeveId} (${pos.symbol}) -> ${nextEffectiveStop}`
                );
              } catch (err) {
                this.log(
                  'WARN',
                  'TrailingStop',
                  `Failed to push live trailing stop for ${pos.sleeveId}: ${
                    err instanceof Error ? err.message : 'unknown'
                  }`
                );
              }
            }
          }
        }
      }

      if (config.mode !== 'PAPER') {
        continue;
      }

      const slHit = pos.side === 'LONG' ? price <= pos.stopLoss : price >= pos.stopLoss;
      const trailHit =
        pos.trailingStopPrice !== null &&
        (pos.side === 'LONG' ? price <= pos.trailingStopPrice : price >= pos.trailingStopPrice);
      const tpHit =
        pos.takeProfit !== null &&
        (pos.side === 'LONG' ? price >= pos.takeProfit : price <= pos.takeProfit);

      if (slHit) {
        await this.closeSleevePosition({
          position: pos,
          exitPrice: pos.stopLoss,
          reason: 'STOP_LOSS',
          timestamp: Date.now(),
        });
        this.onActionRecorded?.({
          category: 'EXIT',
          actionType: 'STOP_LOSS_HIT',
          outcome: 'EXECUTED',
          symbol: pos.symbol,
          side: pos.side,
          summary: `Stop-loss triggered on ${pos.side} ${pos.symbol} @ ${pos.stopLoss} (entry ${pos.entryPrice})`,
          details: { sleeveId: pos.sleeveId, entryPrice: pos.entryPrice, exitPrice: pos.stopLoss, qty: pos.qty },
        });
        changed = true;
      } else if (trailHit && pos.trailingStopPrice !== null) {
        await this.closeSleevePosition({
          position: pos,
          exitPrice: pos.trailingStopPrice,
          reason: 'TRAILING_STOP',
          timestamp: Date.now(),
        });
        this.onActionRecorded?.({
          category: 'EXIT',
          actionType: 'TRAILING_STOP_HIT',
          outcome: 'EXECUTED',
          symbol: pos.symbol,
          side: pos.side,
          summary: `Trailing stop triggered on ${pos.side} ${pos.symbol} @ ${pos.trailingStopPrice} (entry ${pos.entryPrice})`,
          details: { sleeveId: pos.sleeveId, entryPrice: pos.entryPrice, exitPrice: pos.trailingStopPrice, qty: pos.qty },
        });
        changed = true;
      } else if (tpHit && pos.takeProfit !== null) {
        await this.closeSleevePosition({
          position: pos,
          exitPrice: pos.takeProfit,
          reason: 'TAKE_PROFIT',
          timestamp: Date.now(),
        });
        this.onActionRecorded?.({
          category: 'EXIT',
          actionType: 'TAKE_PROFIT_HIT',
          outcome: 'EXECUTED',
          symbol: pos.symbol,
          side: pos.side,
          summary: `Take-profit triggered on ${pos.side} ${pos.symbol} @ ${pos.takeProfit} (entry ${pos.entryPrice})`,
          details: { sleeveId: pos.sleeveId, entryPrice: pos.entryPrice, exitPrice: pos.takeProfit, qty: pos.qty },
        });
        changed = true;
      }
    }

    return changed;
  }

  /**
   * Applies a deterministic position synchronization plan to SQLite positions & sleeve states.
   */
  private applyPositionSyncPlan(
    remotePositions: readonly BybitPositionSnapshot[],
    accountName: string
  ): { imported: number; updated: number; closed: number; active: number } {
    const localPositions = this.execRepo.getPositions((sym) => this.marketData.getPrice(sym));
    const sleeves = this.execRepo.getSleeves();
    const plan = computeBybitPositionSyncPlan({
      remotePositions,
      localPositions,
      sleeves,
      accountId: this.execRepo.getAccountId(),
      accountName,
      nowMs: Date.now(),
    });

    for (const delId of plan.toDeleteSleeveIds) {
      this.execRepo.deletePositionBySleeveId(delId);
    }
    for (const pos of plan.toUpsert) {
      this.execRepo.upsertPosition(pos);
    }
    for (const upd of plan.sleeveSideUpdates) {
      const sleeve = this.execRepo.getSleeveById(upd.sleeveId);
      if (sleeve && sleeve.currentSide !== upd.currentSide) {
        this.execRepo.updateSleeve({ ...sleeve, currentSide: upd.currentSide });
      }
    }

    return {
      imported: plan.importedCount,
      updated: plan.updatedCount,
      closed: plan.closedCount,
      active: plan.activeRemoteCount,
    };
  }

  /**
   * Non-destructive live portfolio pull from Bybit V5:
   * - Syncs server clock, pulls Unified Trading Account wallet balance & coin holdings
   * - Pulls live open linear perpetual positions & stop orders and updates local SQLite positions
   * - Never mutates or places orders/stops on Bybit during a read-only refresh
   */
  public async pullPortfolioFromBybit(opts?: {
    accountName?: string;
  }): Promise<AccountPortfolioRefreshResult> {
    const started = Date.now();
    const config = this.getConfig();
    const accountId = this.execRepo.getAccountId();
    const accountName = opts?.accountName ?? accountId;

    if (config.mode === 'PAPER') {
      const localPositions = this.execRepo.getPositions((sym) => this.marketData.getPrice(sym));
      const sleeves = this.execRepo.getSleeves();
      const posBySleeve = new Map(localPositions.map((p) => [p.sleeveId, p]));
      let repaired = 0;
      for (const s of sleeves) {
        const expectedSide = posBySleeve.get(s.id)?.side ?? null;
        if (s.currentSide !== expectedSide) {
          this.execRepo.updateSleeve({ ...s, currentSide: expectedSide });
          repaired += 1;
        }
      }
      const wallet = this.getWalletSnapshot();
      this.execRepo.saveWalletSnapshot(wallet);
      const syncedAt = Date.now();
      return {
        ok: true,
        accountId,
        accountName,
        mode: config.mode,
        walletSynced: true,
        positionsSynced: true,
        totalEquityUsdt: wallet.totalEquityUsdt,
        availableBalanceUsdt: wallet.availableBalanceUsdt,
        openPositionCount: localPositions.length,
        importedPositions: 0,
        updatedPositions: repaired,
        closedPositions: 0,
        coinCount: wallet.coins?.length ?? 0,
        latencyMs: Math.max(1, syncedAt - started),
        syncedAt,
        message: `Refreshed PAPER ledger ($${wallet.totalEquityUsdt.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}, ${localPositions.length} open position${localPositions.length === 1 ? '' : 's'})`,
      };
    }

    if (!this.bybit.hasCredentials()) {
      const syncedAt = Date.now();
      return {
        ok: false,
        accountId,
        accountName,
        mode: config.mode,
        walletSynced: false,
        positionsSynced: false,
        totalEquityUsdt: null,
        availableBalanceUsdt: null,
        openPositionCount: this.execRepo.getPositions().length,
        importedPositions: 0,
        updatedPositions: 0,
        closedPositions: 0,
        coinCount: 0,
        latencyMs: Math.max(1, syncedAt - started),
        syncedAt,
        message: `No Bybit API credentials configured for ${accountName} (${config.mode}).`,
      };
    }

    await this.bybit.syncServerTime().catch(() => undefined);

    let walletSynced = false;
    let positionsSynced = false;
    let totalEquityUsdt: number | null = null;
    let availableBalanceUsdt: number | null = null;
    let coinCount = 0;
    let importedPositions = 0;
    let updatedPositions = 0;
    let closedPositions = 0;
    const errors: string[] = [];

    const [walletOutcome, collateralOutcome, positionsOutcome, stopOrdersOutcome] =
      await Promise.allSettled([
        this.bybit.fetchWalletBalance(),
        this.bybit.fetchSpotCollateralInfo('BTC'),
        this.bybit.fetchOpenPositions(),
        this.bybit.fetchRealtimeOrders({ orderFilter: 'StopOrder' }),
      ]);

    if (walletOutcome.status === 'fulfilled') {
      const wallet = walletOutcome.value;
      if (collateralOutcome.status === 'fulfilled' && collateralOutcome.value) {
        if (wallet.collateralValueRatio === undefined || wallet.collateralValueRatio === null) {
          wallet.collateralValueRatio = collateralOutcome.value.collateralRatio;
        }
        if (wallet.estimatedBorrowAprPct === undefined || wallet.estimatedBorrowAprPct === null) {
          wallet.estimatedBorrowAprPct = collateralOutcome.value.estimatedBorrowAprPct;
        }
      }
      this.handlePrivateWallet(wallet);
      walletSynced = true;
      totalEquityUsdt = wallet.totalEquityUsdt;
      availableBalanceUsdt = wallet.availableBalanceUsdt;
      coinCount = normalizeWalletCoinHoldings(wallet.coins).length;
    } else {
      const msg =
        walletOutcome.reason instanceof Error
          ? walletOutcome.reason.message
          : 'Failed to fetch Bybit wallet balance';
      errors.push(`Wallet: ${msg}`);
    }

    if (positionsOutcome.status === 'fulfilled') {
      const remotePositions = positionsOutcome.value;
      const stopOrders =
        stopOrdersOutcome.status === 'fulfilled' ? stopOrdersOutcome.value : [];

      const discoveredSymbols = remotePositions
        .map((p) => p.symbol)
        .filter((sym) => /^[A-Z0-9]{2,20}USDT$/.test(sym));
      if (discoveredSymbols.length > 0) {
        this.marketData.ensureSymbolsLoaded(discoveredSymbols);
      }

      const stopsBySymbol = new Map<TradingSymbol, number>();
      for (const ord of stopOrders) {
        if (
          ord.stopOrderType === 'StopLoss' ||
          ord.stopOrderType === 'PartialStopLoss' ||
          ord.stopOrderType === 'TrailingStop'
        ) {
          stopsBySymbol.set(ord.symbol, (stopsBySymbol.get(ord.symbol) ?? 0) + 1);
        }
      }

      this.liveExchangePositions.clear();
      for (const remote of remotePositions) {
        const stopCount =
          (stopsBySymbol.get(remote.symbol) ?? 0) +
          (remote.stopLoss && remote.stopLoss > 0 ? 1 : 0);
        this.liveExchangePositions.set(remote.symbol, {
          symbol: remote.symbol,
          side: remote.side,
          size: remote.size,
          avgPrice: remote.avgPrice,
          stopLoss: remote.stopLoss,
          takeProfit: remote.takeProfit,
          conditionalStopCount: stopCount,
        });
      }

      const syncStats = this.applyPositionSyncPlan(remotePositions, accountName);
      importedPositions = syncStats.imported;
      updatedPositions = syncStats.updated;
      closedPositions = syncStats.closed;
      positionsSynced = true;
    } else {
      const msg =
        positionsOutcome.reason instanceof Error
          ? positionsOutcome.reason.message
          : 'Failed to fetch Bybit open positions';
      errors.push(`Positions: ${msg}`);
    }

    const syncedAt = Date.now();
    const latencyMs = Math.max(1, syncedAt - started);
    const openPositionCount = this.execRepo.getPositions().length;
    const ok = walletSynced && positionsSynced;

    if (!ok) {
      return {
        ok: false,
        accountId,
        accountName,
        mode: config.mode,
        walletSynced,
        positionsSynced,
        totalEquityUsdt,
        availableBalanceUsdt,
        openPositionCount,
        importedPositions,
        updatedPositions,
        closedPositions,
        coinCount,
        latencyMs,
        syncedAt,
        message: errors.join(' | ') || `Failed to sync Bybit ${config.mode} portfolio.`,
      };
    }

    const deltaParts: string[] = [];
    if (importedPositions > 0) deltaParts.push(`${importedPositions} imported`);
    if (updatedPositions > 0) deltaParts.push(`${updatedPositions} updated`);
    if (closedPositions > 0) deltaParts.push(`${closedPositions} closed`);
    const deltaSuffix = deltaParts.length > 0 ? ` (${deltaParts.join(', ')})` : '';
    const eqDisplay = (totalEquityUsdt ?? 0).toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });

    return {
      ok: true,
      accountId,
      accountName,
      mode: config.mode,
      walletSynced,
      positionsSynced,
      totalEquityUsdt,
      availableBalanceUsdt,
      openPositionCount,
      importedPositions,
      updatedPositions,
      closedPositions,
      coinCount,
      latencyMs,
      syncedAt,
      message: `Synced Bybit ${config.mode} portfolio: $${eqDisplay} equity, ${openPositionCount} open position${openPositionCount === 1 ? '' : 's'}${deltaSuffix}, ${coinCount} asset${coinCount === 1 ? '' : 's'} (${latencyMs}ms)`,
    };
  }

  /**
   * Startup / post-reconnect crash reconciliation:
   * - Syncs Unified Account wallet balance from Bybit V5
   * - Fetches live Bybit open positions and active conditional/TP-SL stop orders
   * - Synchronizes local SQLite positions with Bybit live positions
   * - Repairs any live exchange position missing exchange-native SL/TP protection via Partial TP/SL
   * - Flags net virtual-vs-exchange quantity drift per symbol
   */
  public async reconcileWithExchange(): Promise<ReconciliationSummary> {
    const config = this.getConfig();
    const localPositions = this.execRepo.getPositions((sym) => this.marketData.getPrice(sym));

    if (config.mode === 'PAPER') {
      const sleeves = this.execRepo.getSleeves();
      const posBySleeve = new Map(localPositions.map((p) => [p.sleeveId, p]));
      let fixed = 0;
      for (const s of sleeves) {
        const expectedSide = posBySleeve.get(s.id)?.side ?? null;
        if (s.currentSide !== expectedSide) {
          this.execRepo.updateSleeve({ ...s, currentSide: expectedSide });
          fixed += 1;
        }
      }
      this.execRepo.saveWalletSnapshot(this.getWalletSnapshot());
      this.log(
        'INFO',
        'Reconciler',
        `Verified virtual sleeve ledger in PAPER mode (${localPositions.length} active positions, ${fixed} state repairs)`
      );
      return { reconciledCount: localPositions.length, repairedStops: fixed, driftSymbols: [], walletSynced: true };
    }

    let walletSynced = false;
    try {
      const [wallet, btcCollateral] = await Promise.all([
        this.bybit.fetchWalletBalance(),
        this.bybit.fetchSpotCollateralInfo('BTC').catch(() => null),
      ]);
      if (btcCollateral && wallet.collateralValueRatio === undefined) {
        wallet.collateralValueRatio = btcCollateral.collateralRatio;
      }
      this.handlePrivateWallet(wallet);
      walletSynced = true;
    } catch (err) {
      this.log(
        'WARN',
        'Reconciler',
        `Unified wallet balance sync skipped: ${err instanceof Error ? err.message : 'unreachable'}`
      );
    }

    try {
      const [remotePositions, stopOrders] = await Promise.all([
        this.bybit.fetchOpenPositions(),
        this.bybit.fetchRealtimeOrders({ orderFilter: 'StopOrder' }).catch(() => []),
      ]);

      const discoveredSymbols = remotePositions
        .map((p) => p.symbol)
        .filter((sym) => /^[A-Z0-9]{2,20}USDT$/.test(sym));
      if (discoveredSymbols.length > 0) {
        this.marketData.ensureSymbolsLoaded(discoveredSymbols);
      }

      const stopsBySymbol = new Map<TradingSymbol, number>();
      for (const ord of stopOrders) {
        if (
          ord.stopOrderType === 'StopLoss' ||
          ord.stopOrderType === 'PartialStopLoss' ||
          ord.stopOrderType === 'TrailingStop'
        ) {
          stopsBySymbol.set(ord.symbol, (stopsBySymbol.get(ord.symbol) ?? 0) + 1);
        }
      }

      this.liveExchangePositions.clear();
      let repairedStops = 0;

      for (const remote of remotePositions) {
        const stopCount =
          (stopsBySymbol.get(remote.symbol) ?? 0) + (remote.stopLoss && remote.stopLoss > 0 ? 1 : 0);

        this.liveExchangePositions.set(remote.symbol, {
          symbol: remote.symbol,
          side: remote.side,
          size: remote.size,
          avgPrice: remote.avgPrice,
          stopLoss: remote.stopLoss,
          takeProfit: remote.takeProfit,
          conditionalStopCount: stopCount,
        });

        if (stopCount === 0) {
          const matchingLocals = localPositions.filter((p) => p.symbol === remote.symbol);
          const tpOrderType = this.defaultTpOrderTypeResolver();
          if (matchingLocals.length > 0) {
            for (const local of matchingLocals) {
              const activeStop = getEffectiveProtectiveStop(local);
              if (!Number.isFinite(activeStop) || activeStop <= 0) {
                continue;
              }
              await this.bybit.setTradingStop(
                remote.symbol,
                activeStop,
                local.takeProfit,
                {
                  tpslMode: 'Partial',
                  size: local.qty,
                  slTriggerBy: 'MarkPrice',
                  tpOrderType: local.takeProfit !== null ? tpOrderType : undefined,
                  tpLimitPrice:
                    local.takeProfit !== null && tpOrderType === 'Limit' ? local.takeProfit : undefined,
                }
              );
              repairedStops += 1;
            }
          } else {
            const fallbackSl =
              remote.side === 'Buy' ? remote.avgPrice * 0.96 : remote.avgPrice * 1.04;
            const inst = this.marketData.getInstrument(remote.symbol);
            await this.bybit.setTradingStop(
              remote.symbol,
              roundToTickSize(fallbackSl, inst.tickSize),
              null,
              { tpslMode: 'Full', slTriggerBy: 'MarkPrice' }
            );
            repairedStops += 1;
          }
        }
      }

      this.applyPositionSyncPlan(remotePositions, this.execRepo.getAccountId());

      const exposures = this.getNetSymbolExposures();
      const driftSymbols = exposures
        .filter((e) => e.status === 'DRIFT_DETECTED')
        .map((e) => e.symbol);

      if (driftSymbols.length > 0) {
        this.log(
          'RISK',
          'Reconciler',
          `Net exposure drift detected on ${driftSymbols.join(', ')} — inspect Risk & Logs or Overview`
        );
      }

      this.log(
        'INFO',
        'Reconciler',
        `Bybit V5 reconciliation complete: ${remotePositions.length} live exchange positions, ${repairedStops} stops repaired, ${driftSymbols.length} drift alerts`
      );
      return {
        reconciledCount: remotePositions.length,
        repairedStops,
        driftSymbols,
        walletSynced,
      };
    } catch (err) {
      this.log(
        'WARN',
        'Reconciler',
        `Exchange reconciliation skipped: ${err instanceof Error ? err.message : 'unreachable'}`
      );
      return {
        reconciledCount: localPositions.length,
        repairedStops: 0,
        driftSymbols: [],
        walletSynced,
      };
    }
  }

  public async triggerGlobalKillSwitch(onPauseBot: () => void): Promise<HardenedKillSwitchReport> {
    const config = this.getConfig();
    let orphanPositionsSwept = 0;

    // Clear any in-flight Post-Only chase or TWAP slice timers immediately
    for (const orderId of Array.from(this.pendingPostOnly.keys())) {
      this.clearPostOnlyWatcher(orderId);
    }
    for (const session of this.activeTwapSessions.values()) {
      if (session.timer) clearTimeout(session.timer);
    }
    this.activeTwapSessions.clear();

    const baseReport = await executeKillSwitchSequence({
      cancelAllOpenOrders: async () => {
        if (config.mode !== 'PAPER') {
          await this.bybit.cancelAllOrders();
        }
        return this.execRepo.cancelOpenOrdersInDb();
      },
      closeAllOpenPositionsReduceOnly: async () => {
        const positions = this.execRepo.getPositions((sym) => this.marketData.getPrice(sym));
        let closedCount = 0;
        for (const pos of positions) {
          try {
            await this.closeSleevePosition({
              position: pos,
              exitPrice: this.marketData.getPrice(pos.symbol),
              reason: 'KILL_SWITCH',
              timestamp: Date.now(),
            });
            closedCount += 1;
          } catch (err) {
            this.log(
              'ERROR',
              'KillSwitch',
              `Failed to close sleeve ${pos.sleeveId} (${pos.symbol}) during kill switch: ${
                err instanceof Error ? err.message : 'unknown'
              }`
            );
          }
        }

        // Sweep any remaining live/orphaned positions directly on Bybit V5
        if (config.mode !== 'PAPER') {
          try {
            const liveRemaining = await this.bybit.fetchOpenPositions();
            const sweepOrders = planOrphanExchangeSweep(liveRemaining);
            for (const sweep of sweepOrders) {
              await this.bybit.placeOrder({
                symbol: sweep.symbol,
                side: sweep.bybitSide,
                orderType: 'Market',
                qty: sweep.qty,
                reduceOnly: true,
                orderLinkId: `kill-${crypto.randomUUID().slice(0, 24)}`,
              });
              orphanPositionsSwept += 1;
            }
            this.liveExchangePositions.clear();
          } catch (err) {
            this.log(
              'ERROR',
              'KillSwitch',
              `Live exchange orphan sweep encountered error: ${
                err instanceof Error ? err.message : 'unknown'
              }`
            );
          }
        }

        return closedCount;
      },
      pauseAllSleeves: async () => {
        onPauseBot();
        return this.execRepo.setAllSleevesEnabled(false);
      },
    });

    const report: HardenedKillSwitchReport = {
      ...baseReport,
      orphanPositionsSwept,
    };

    this.onActionRecorded?.({
      category: 'RISK',
      actionType: 'KILL_SWITCH',
      outcome: 'EXECUTED',
      summary: `Kill switch executed: cancelled ${report.cancelledOrders} order(s), closed ${report.closedPositions} position(s), paused ${report.pausedSleeves} sleeve(s)`,
      details: {
        cancelledOrders: report.cancelledOrders,
        closedPositions: report.closedPositions,
        pausedSleeves: report.pausedSleeves,
        orphanPositionsSwept: report.orphanPositionsSwept,
      },
    });

    this.log(
      'RISK',
      'KillSwitch',
      `EMERGENCY KILL SWITCH EXECUTED: cancelled ${report.cancelledOrders} orders, closed ${report.closedPositions} sleeve positions + ${report.orphanPositionsSwept} exchange orphan sweeps (reduceOnly), paused ${report.pausedSleeves} sleeves`,
      { ...report }
    );
    void this.alerts.sendAlert(
      'KILL_SWITCH',
      'GLOBAL EMERGENCY KILL SWITCH ACTIVATED',
      `Cancelled: ${report.cancelledOrders} | Sleeves Closed: ${report.closedPositions} | Exchange Orphans Swept: ${report.orphanPositionsSwept} | Paused: ${report.pausedSleeves}`
    );

    return report;
  }

  /**
   * Manually adjusts an open sleeve position's Stop-Loss and/or Take-Profit price,
   * validating side invariants against live mark price and syncing Bybit V5 trading stops in live modes.
   */
  public async updatePositionStops(params: {
    sleeveId: string;
    stopLoss: number;
    takeProfit?: number | null;
  }): Promise<Position> {
    const pos = this.execRepo.getPositionBySleeveId(params.sleeveId);
    if (!pos) {
      throw new Error('No active position found for this sleeve');
    }

    const inst = this.marketData.getInstrument(pos.symbol);
    const liveMark = this.marketData.getPrice(pos.symbol) || pos.markPrice;
    const nextSl = roundToTickSize(params.stopLoss, inst.tickSize);
    const nextTp =
      params.takeProfit === undefined
        ? pos.takeProfit
        : params.takeProfit === null
          ? null
          : roundToTickSize(params.takeProfit, inst.tickSize);

    if (pos.side === 'LONG') {
      if (nextSl >= liveMark) {
        throw new Error(`LONG stop-loss (${nextSl}) must be strictly below current mark price (${liveMark})`);
      }
      if (nextTp !== null && nextTp <= liveMark) {
        throw new Error(`LONG take-profit (${nextTp}) must be strictly above current mark price (${liveMark})`);
      }
    } else {
      if (nextSl <= liveMark) {
        throw new Error(`SHORT stop-loss (${nextSl}) must be strictly above current mark price (${liveMark})`);
      }
      if (nextTp !== null && nextTp >= liveMark) {
        throw new Error(`SHORT take-profit (${nextTp}) must be strictly below current mark price (${liveMark})`);
      }
    }

    const slDistancePct = Number(
      ((Math.abs(pos.entryPrice - nextSl) / Math.max(1e-8, pos.entryPrice)) * 100).toFixed(2)
    );

    const updated: Position = {
      ...pos,
      markPrice: liveMark,
      stopLoss: nextSl,
      takeProfit: nextTp,
      trailingStopPrice: pos.trailingStopPrice !== null ? nextSl : null,
      slDistancePct,
    };

    if (this.getConfig().mode !== 'PAPER') {
      const tpOrderType = this.defaultTpOrderTypeResolver();
      await this.bybit.setTradingStop(pos.symbol, nextSl, nextTp, {
        tpslMode: 'Partial',
        size: pos.qty,
        slTriggerBy: 'MarkPrice',
        tpOrderType: nextTp !== null ? tpOrderType : undefined,
        tpLimitPrice: nextTp !== null && tpOrderType === 'Limit' ? nextTp : undefined,
      });
    }

    this.execRepo.upsertPosition(updated);
    this.log(
      'TRADE',
      'PositionRisk',
      `Updated ${pos.symbol} (${pos.sleeveId}) stops -> SL ${nextSl}${nextTp !== null ? ` / TP ${nextTp}` : ' / TP cleared'}`,
      { sleeveId: pos.sleeveId, stopLoss: nextSl, takeProfit: nextTp }
    );
    this.onStateChanged?.();
    return updated;
  }

  /**
   * Partially closes a percentage (e.g. 25%, 50%, 75%) of an open sleeve position.
   * Falls back to a full close when remaining quantity would dip below exchange minOrderQty.
   */
  public async partialCloseSleevePosition(params: {
    sleeveId: string;
    closePct: number;
    timestamp?: number;
  }): Promise<{ trade: TradeRecord; remainingPosition: Position | null }> {
    const pos = this.execRepo.getPositionBySleeveId(params.sleeveId);
    if (!pos) {
      throw new Error('No active position found for this sleeve');
    }

    const timestamp = params.timestamp ?? Date.now();
    const inst = this.marketData.getInstrument(pos.symbol);
    const livePrice = this.marketData.getPrice(pos.symbol) || pos.markPrice;
    const roundedExit = roundToTickSize(livePrice, inst.tickSize);

    const stepDecimals = getStepDecimals(inst.qtyStep);
    const closeQty = roundDownToStep(pos.qty * (params.closePct / 100), inst.qtyStep);
    const remainingQty = Number(Math.max(0, pos.qty - closeQty).toFixed(stepDecimals));

    if (params.closePct >= 99.5 || closeQty >= pos.qty || remainingQty < inst.minOrderQty) {
      const trade = await this.closeSleevePosition({
        position: pos,
        exitPrice: livePrice,
        reason: 'MANUAL_CLOSE',
        timestamp,
      });
      return { trade, remainingPosition: null };
    }

    if (closeQty < inst.minOrderQty) {
      throw new Error(
        `Partial close size (${closeQty}) is below ${pos.symbol} minimum order size (${inst.minOrderQty})`
      );
    }

    const config = this.getConfig();
    const orderId = crypto.randomUUID();
    const orderLinkId = `pcl-${orderId.replace(/-/g, '').slice(0, 26)}`;
    let exchangeOrderId = `paper-${orderId.slice(0, 8)}`;

    if (config.mode !== 'PAPER') {
      const res = await this.bybit.placeOrder({
        symbol: pos.symbol,
        side: pos.side === 'LONG' ? 'Sell' : 'Buy',
        orderType: 'Market',
        qty: closeQty,
        reduceOnly: true,
        orderLinkId,
      });
      exchangeOrderId = res.orderId;
      const tpOrderType = this.defaultTpOrderTypeResolver();
      const activeStop = getEffectiveProtectiveStop(pos);
      try {
        await this.bybit.setTradingStop(pos.symbol, activeStop, pos.takeProfit, {
          tpslMode: 'Partial',
          size: remainingQty,
          slTriggerBy: 'MarkPrice',
          tpOrderType: pos.takeProfit !== null ? tpOrderType : undefined,
          tpLimitPrice:
            pos.takeProfit !== null && tpOrderType === 'Limit' ? pos.takeProfit : undefined,
        });
      } catch (err) {
        this.log(
          'WARN',
          'PartialClose',
          `Partial close filled on Bybit (${closeQty} ${pos.symbol}), but updating remaining stop-loss failed: ${
            err instanceof Error ? err.message : 'unknown'
          }`
        );
      }
    }

    this.execRepo.recordOrder({
      id: orderId,
      sleeveId: pos.sleeveId,
      symbol: pos.symbol,
      side: pos.side === 'LONG' ? 'SHORT' : 'LONG',
      orderType: 'MARKET',
      qty: closeQty,
      filledQty: closeQty,
      remainingQty: 0,
      price: roundedExit,
      avgFillPrice: roundedExit,
      stopLoss: null,
      takeProfit: null,
      tpslMode: 'PARTIAL',
      stopOrderType: null,
      reduceOnly: true,
      status: 'FILLED',
      exchangeOrderId,
      orderLinkId,
      timestamp,
    });

    const priceDiff =
      pos.side === 'LONG' ? roundedExit - pos.entryPrice : pos.entryPrice - roundedExit;
    const grossPnl = Number((priceDiff * closeQty).toFixed(2));
    const entryFeeRate =
      config.orderMode === 'POST_ONLY_LIMIT' || config.orderMode === 'POST_ONLY_CHASE'
        ? BYBIT_MAKER_FEE_RATE
        : BYBIT_TAKER_FEE_RATE;
    const closedEntryNotional = pos.entryPrice * closeQty;
    const closedExitNotional = roundedExit * closeQty;
    const fees = Number(
      (closedEntryNotional * entryFeeRate + closedExitNotional * BYBIT_TAKER_FEE_RATE).toFixed(2)
    );
    const netPnl = Number((grossPnl - fees).toFixed(2));
    const slRisk = Math.max(1e-6, Math.abs(pos.entryPrice - pos.stopLoss) * closeQty);
    const rMultiple = Number((netPnl / slRisk).toFixed(2));

    this.execRepo.recordFill({
      id: crypto.randomUUID(),
      orderId,
      sleeveId: pos.sleeveId,
      symbol: pos.symbol,
      side: pos.side === 'LONG' ? 'SHORT' : 'LONG',
      qty: closeQty,
      fillPrice: roundedExit,
      benchmarkPrice: roundedExit,
      slippageBps: 0,
      slippageUsdt: 0,
      feeUsdt: Number((closedExitNotional * BYBIT_TAKER_FEE_RATE).toFixed(4)),
      isMaker: false,
      algoType: 'MARKET',
      chaseAttempts: 0,
      filledAt: timestamp,
    });

    const trade: TradeRecord = {
      id: crypto.randomUUID(),
      sleeveId: pos.sleeveId,
      symbol: pos.symbol,
      engine: pos.engine,
      side: pos.side,
      qty: closeQty,
      entryPrice: pos.entryPrice,
      exitPrice: roundedExit,
      stopLoss: pos.stopLoss,
      takeProfit: pos.takeProfit,
      rMultiple,
      grossPnl,
      fees,
      netPnl,
      exitReason: 'MANUAL_CLOSE',
      orderType: 'MARKET',
      openedAt: pos.openedAt,
      closedAt: timestamp,
    };
    this.execRepo.insertTrade(trade);

    const sleeve = this.execRepo.getSleeveById(pos.sleeveId);
    if (sleeve) {
      this.execRepo.updateSleeve({
        ...sleeve,
        allocatedEquity: Number(Math.max(50, sleeve.allocatedEquity + netPnl).toFixed(2)),
        realizedPnl: Number((sleeve.realizedPnl + netPnl).toFixed(2)),
      });
    }

    const nextNotional = Number((remainingQty * pos.entryPrice).toFixed(2));
    const nextMargin = Number((nextNotional / Math.max(1, pos.leverage)).toFixed(2));
    const nextUnrealized = Number((priceDiff * remainingQty).toFixed(2));
    const nextUnrealizedPct =
      nextMargin > 0 ? Number(((nextUnrealized / nextMargin) * 100).toFixed(2)) : 0;

    const remainingPosition: Position = {
      ...pos,
      qty: remainingQty,
      markPrice: roundedExit,
      notionalUsdt: nextNotional,
      marginUsdt: nextMargin,
      unrealizedPnl: nextUnrealized,
      unrealizedPnlPct: nextUnrealizedPct,
    };
    this.execRepo.upsertPosition(remainingPosition);

    if (config.mode === 'PAPER' && this.paperSpotOverlay?.enabled) {
      this.paperSpotOverlay.usdtCash = Number((this.paperSpotOverlay.usdtCash + netPnl).toFixed(2));
      this.persistSpotOverlayState();
      this.execRepo.saveWalletSnapshot(this.getWalletSnapshot());
    }

    this.log(
      'TRADE',
      'PartialClose',
      `Trimmed ${Math.round(params.closePct)}% of ${pos.symbol} (${pos.sleeveId}): closed ${closeQty} @ ${roundedExit} (${netPnl >= 0 ? '+' : ''}$${netPnl.toFixed(2)}), ${remainingQty} remaining`,
      { sleeveId: pos.sleeveId, closeQty, remainingQty, netPnl }
    );
    this.onActionRecorded?.({
      category: 'EXIT',
      actionType: 'PARTIAL_CLOSE',
      outcome: 'EXECUTED',
      symbol: pos.symbol,
      side: pos.side,
      summary: `Partial close ${Math.round(params.closePct)}% of ${pos.side} ${pos.symbol} @ ${roundedExit} (net ${netPnl >= 0 ? '+' : ''}$${netPnl.toFixed(2)})`,
      details: { sleeveId: pos.sleeveId, closePct: params.closePct, closeQty, remainingQty, exitPrice: roundedExit, netPnl },
    });
    this.onStateChanged?.();
    return { trade, remainingPosition };
  }

  /**
   * Places a manual market order on a flat sleeve with risk-based sizing, gross leverage cap check,
   * and optional custom stop-loss / take-profit overrides.
   */
  public async placeManualSleeveOrder(params: {
    sleeveId: string;
    side: PositionSide;
    riskPctOverride?: number;
    stopLoss?: number;
    takeProfit?: number | null;
    timestamp?: number;
  }): Promise<Position> {
    const config = this.getConfig();
    if (config.botPaused) {
      throw new Error('Bot is paused — resume trading before opening manual positions');
    }
    if (config.dailyDrawdownTripped) {
      throw new Error('Daily drawdown breaker is tripped — reset breaker before opening new positions');
    }

    const sleeve = this.execRepo.getSleeveById(params.sleeveId);
    if (!sleeve) {
      throw new Error(`Sleeve "${params.sleeveId}" not found on this account`);
    }
    const existing = this.execRepo.getPositionBySleeveId(sleeve.id);
    if (existing) {
      throw new Error(
        `Sleeve ${sleeve.id} already has an open ${existing.side} position — close it first`
      );
    }
    if (this.hasInFlightOrderForSleeve(sleeve.id)) {
      throw new Error(
        `Sleeve ${sleeve.id} already has a pending Post-Only or TWAP order in flight`
      );
    }

    const timestamp = params.timestamp ?? Date.now();
    const inst = this.marketData.getInstrument(sleeve.symbol);
    const livePrice = this.marketData.getPrice(sleeve.symbol);
    const entryPrice = roundToTickSize(livePrice, inst.tickSize);
    const atr14 = sleeve.atr14 && sleeve.atr14 > 0 ? sleeve.atr14 : entryPrice * 0.02;

    const autoStops = calculateStopsAndTargets({
      side: params.side,
      entryPrice,
      atr14,
      slAtrMultiplier: config.slAtrMultiplier,
      slMinDistancePct: config.slMinDistancePct,
      slMaxDistancePct: config.slMaxDistancePct,
      tpRMultiple: config.tpRMultiple,
      useTrailingAtrStop: config.useTrailingAtrStop,
      trailingAtrMultiplier: config.trailingAtrMultiplier,
      tickSize: inst.tickSize,
    });

    const finalSl =
      params.stopLoss !== undefined
        ? roundToTickSize(params.stopLoss, inst.tickSize)
        : autoStops.stopLoss;
    const finalTp =
      params.takeProfit === undefined
        ? autoStops.takeProfit
        : params.takeProfit === null
          ? null
          : roundToTickSize(params.takeProfit, inst.tickSize);

    if (params.side === 'LONG') {
      if (finalSl >= entryPrice) {
        throw new Error(`LONG stop-loss (${finalSl}) must be below current price (${entryPrice})`);
      }
      if (finalTp !== null && finalTp <= entryPrice) {
        throw new Error(`LONG take-profit (${finalTp}) must be above current price (${entryPrice})`);
      }
    } else {
      if (finalSl <= entryPrice) {
        throw new Error(`SHORT stop-loss (${finalSl}) must be above current price (${entryPrice})`);
      }
      if (finalTp !== null && finalTp >= entryPrice) {
        throw new Error(`SHORT take-profit (${finalTp}) must be below current price (${entryPrice})`);
      }
    }

    const slDistance = Math.abs(entryPrice - finalSl) / Math.max(1e-8, entryPrice);
    const sizing = calculatePositionSize({
      sleeveEquity: sleeve.allocatedEquity,
      entryPrice,
      slDistance,
      riskPerTradePct: params.riskPctOverride ?? config.riskPerTradePct,
      maxLeverage: config.maxLeverage,
      instrument: inst,
    });

    if (sizing.rejectedReason || sizing.qty <= 0) {
      throw new Error(sizing.rejectedReason ?? 'Calculated position size is 0');
    }

    const openPositions = this.execRepo.getPositions((sym) => this.marketData.getPrice(sym));
    const currentGrossNotional = openPositions.reduce((acc, p) => acc + p.notionalUsdt, 0);
    const capCheck = checkGrossLeverageCap(
      this.getTotalEquity(),
      currentGrossNotional,
      sizing.notionalUsdt,
      config.maxGrossLeverageCap
    );
    if (!capCheck.allowed) {
      throw new Error(
        `Gross leverage cap exceeded (${capCheck.projectedGrossLeverage}x > ${config.maxGrossLeverageCap}x)`
      );
    }

    const orderId = crypto.randomUUID();
    const orderLinkId = `man-${orderId.replace(/-/g, '').slice(0, 26)}`;
    let exchangeOrderId = `paper-${orderId.slice(0, 8)}`;

    if (config.mode !== 'PAPER') {
      const targetLeverage = Math.max(1, Math.ceil(sizing.effectiveLeverage));
      const marginMode = this.defaultMarginModeResolver();
      if (typeof this.bybit.ensureMarginModeAndLeverage === 'function') {
        await this.bybit.ensureMarginModeAndLeverage(sleeve.symbol, targetLeverage, marginMode);
      } else {
        await this.bybit.ensureIsolatedMarginAndLeverage(sleeve.symbol, targetLeverage);
      }
      const placed = await this.bybit.placeOrder({
        symbol: sleeve.symbol,
        side: params.side === 'LONG' ? 'Buy' : 'Sell',
        orderType: 'Market',
        qty: sizing.qty,
        stopLoss: finalSl,
        takeProfit: finalTp ?? undefined,
        slTriggerBy: 'MarkPrice',
        tpslMode: 'Partial',
        reduceOnly: false,
        orderLinkId,
      });
      exchangeOrderId = placed.orderId;
    }

    const position = this.finalizeFilledPosition({
      orderId,
      exchangeOrderId,
      orderLinkId,
      sleeve,
      side: params.side,
      qty: sizing.qty,
      fillPrice: entryPrice,
      benchmarkPrice: entryPrice,
      stopLoss: finalSl,
      takeProfit: finalTp,
      trailingStopPrice: config.useTrailingAtrStop ? finalSl : null,
      slDistance,
      effectiveLeverage: sizing.effectiveLeverage,
      orderType: 'MARKET',
      isMaker: false,
      reduceOnly: false,
      timestamp,
      isReplay: false,
    });

    this.log(
      'TRADE',
      'ManualOrder',
      `Manual ${params.side} opened on ${sleeve.id}: ${sizing.qty} ${sleeve.symbol} @ ${entryPrice} (SL ${finalSl}${finalTp !== null ? ` / TP ${finalTp}` : ''})`,
      { sleeveId: sleeve.id, side: params.side, qty: sizing.qty, entryPrice, stopLoss: finalSl, takeProfit: finalTp }
    );
    this.onActionRecorded?.({
      category: 'ENTRY',
      actionType: 'MANUAL_ORDER',
      outcome: 'EXECUTED',
      symbol: sleeve.symbol,
      side: params.side,
      summary: `Manual ${params.side} opened on ${sleeve.symbol} (${sizing.qty} @ ${entryPrice}, SL ${finalSl})`,
      details: { sleeveId: sleeve.id, qty: sizing.qty, entryPrice, stopLoss: finalSl, takeProfit: finalTp, leverage: sizing.effectiveLeverage },
    });
    this.onStateChanged?.();
    return position;
  }

  public shutdown(): void {
    for (const orderId of Array.from(this.pendingPostOnly.keys())) {
      this.clearPostOnlyWatcher(orderId);
    }
    for (const session of this.activeTwapSessions.values()) {
      if (session.timer) clearTimeout(session.timer);
    }
    this.activeTwapSessions.clear();
  }
}
