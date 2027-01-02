import crypto from 'crypto';
import type Database from 'better-sqlite3';
import type { InstrumentInfo, TradingSymbol } from '../../../shared/schemas/trading';
import {
  BindUtaSubaccountInputSchema,
  computeEnabledGrossTarget,
  PROTECTED_LIVE_RUN_ID,
  UpdateUtaConfigPatchSchema,
  UtaLabRunRequestSchema,
  type BindUtaSubaccountInput,
  type UpdateUtaConfigPatch,
  type UtaActionHistoryResponse,
  type UtaActionRecord,
  type UtaFlattenResult,
  type UtaLabRunDetail,
  type UtaLabRunRequest,
  type UtaLabRunSummary,
  type UtaMarginMode,
  type UtaPortfolioMode,
  type UtaPortfolioPosition,
  type UtaPortfolioSpec,
  type UtaPortfolioStateResponse,
  type UtaScannedCoinItem,
  type UtaSleeveId,
} from '../../../shared/schemas/utaPortfolioSpec';
import type { AppEnv } from '../../config/env';
import type { AccountManager, AccountRuntime } from '../accounts/accountManager';
import {
  decryptCredentials,
  deriveEncryptionKey,
  encryptCredentials,
  maskApiKey,
} from '../accounts/credentialCrypto';
import {
  AlertService,
  type AlertNotificationHookPayload,
  type ResolvedTelegramChannel,
} from '../alerts/alertService';
import {
  BybitV5Client,
  isTradFiOrNonCryptoSymbol,
  type BybitFundingHistoryPoint,
  type BybitOrderResult,
  type BybitPositionSnapshot,
  type BybitWalletBalance,
} from '../market-data/bybitClient';
import type { MarketDataService } from '../market-data/marketDataService';
import { floorToQtyStep, roundToTickSize } from '../risk/riskMath';
import {
  DEFAULT_UTA_BYBIT_UNIVERSE,
  fetchBybitTradFiSymbolSet,
  fetchPaginatedBybitLinearKlines,
  loadRealBybitUtaDataset,
  ONE_DAY_MS,
} from './bybitHistoryLoader';
import {
  alignPrem4hSeries,
  alignTo4hUtcOpen,
  computeCausalPremStats,
  FOUR_HOURS_MS,
  PremDataService,
} from './premDataService';
import {
  applyAltcoinShortCapacityCap,
  buildUtaSafetyWarnings,
  computeCausalDonchianHigh,
  computeCausalQvMed20_4h,
  computeCausalQvMed7_1d,
  computeDailyRebalanceAndBorrowCosts,
  computeEma,
  computeIsolatedLongLiqPrice,
  computePyramidUnitSize,
  computeSuperTrendWilder,
  computeWilderAtr,
  defaultInstrumentForPrice,
  evaluate4hSleeveExit,
  evaluateDailyShortForceExit,
  evaluateFlshR2Candidates,
  evaluateFlshZ25Candidates,
  evaluateIdlsV3Candidates,
  evaluatePfadeCandidates,
  evaluateTrendLCandidates,
  evaluateXs14dRebalance,
  isXs14dRebalanceDay,
  resolveIntrabarExitStopFirst,
  resolveUtaTierLeverage,
  shouldTriggerPyramidAdd,
  type PyramidUnitSizingResult,
  type RankedCandidate,
  type ShortSlotCandidate,
  type UtaBar,
  type Xs14dRebalancePlan,
} from './utaPortfolioEngine';
import { runIsolatedUtaPortfolioBacktest } from './utaPortfolioLabRunner';
import {
  type Prem4hBar,
  type StoredUtaConfigRecord,
  UtaPortfolioRepository,
} from './utaPortfolioRepo';

export const UTA_LIVE_CONFIRMATION_PHRASE = 'ENABLE_UTA_LIVE';
const PAPER_TRADE_FEE_RATE = 0.00055; // Bybit taker 5.5 bps per perp leg
const DEFAULT_SCHEDULER_INTERVAL_MS = 60_000;
const FOUR_H_LONG_SLEEVES: readonly ('TREND_L' | 'FLSH_R2' | 'FLSH_Z25')[] = [
  'TREND_L',
  'FLSH_R2',
  'FLSH_Z25',
];
const DAILY_SHORT_SLEEVES: readonly ('IDLS_V3' | 'PFADE')[] = ['IDLS_V3', 'PFADE'];

export interface ProtectedAccountCheckResult {
  blocked: boolean;
  reason: string | null;
}

export interface UtaClosedBarSnapshot {
  nowMs: number;
  bars4hBySymbol: Record<string, UtaBar[]>;
  bars1dBySymbol: Record<string, UtaBar[]>;
  prem4hBySymbol: Record<string, Prem4hBar[]>;
  funding24hBySymbol?: Record<string, number>;
  /** Optional 1h cumulative funding bleed percent override for live/paper tests (e.g. -2.5 means -2.5%) */
  fundingBleedPctOverrideBySymbol?: Record<string, number>;
  spreadBpsBySymbol?: Record<string, number>;
  instrumentsBySymbol?: Record<
    string,
    Pick<InstrumentInfo, 'qtyStep' | 'minOrderQty' | 'tickSize' | 'maxLeverage'>
  >;
}

export interface UtaPaperEvaluationOptions {
  snapshot?: UtaClosedBarSnapshot;
  nowMs?: number;
  force4h?: boolean;
  force1d?: boolean;
}

export interface UtaLiveBybitClient {
  ensureMarginModeAndLeverage(
    symbol: TradingSymbol,
    leverage: number,
    marginMode?: 'CROSS' | 'ISOLATED'
  ): Promise<void>;
  setPositionModeOneWay(coin?: string): Promise<{ ok: boolean; message: string }>;
  setCollateralSwitch(coin: string, enabled: boolean): Promise<{ ok: boolean; message: string }>;
  placeOrder(params: {
    symbol: TradingSymbol;
    side: 'Buy' | 'Sell';
    orderType: 'Market' | 'Limit';
    qty: number;
    price?: number;
    stopLoss?: number;
    takeProfit?: number | null;
    tpslMode?: 'Partial' | 'Full';
    slTriggerBy?: 'MarkPrice' | 'LastPrice' | 'IndexPrice';
    tpOrderType?: 'Market' | 'Limit';
    tpLimitPrice?: number;
    reduceOnly?: boolean;
    postOnly?: boolean;
    orderLinkId: string;
  }): Promise<BybitOrderResult>;
  placeSpotMarketOrder(params: {
    symbol: TradingSymbol;
    side: 'Buy' | 'Sell';
    qty: number;
    marketUnit?: 'baseCoin' | 'quoteCoin';
    qtyPrecisionStep?: number;
    orderLinkId: string;
  }): Promise<BybitOrderResult>;
  setTradingStop(
    symbol: TradingSymbol,
    stopLoss: number,
    takeProfit: number | null,
    opts?: {
      tpslMode?: 'Partial' | 'Full';
      size?: number;
      slTriggerBy?: 'MarkPrice' | 'LastPrice' | 'IndexPrice';
      tpOrderType?: 'Market' | 'Limit';
      tpLimitPrice?: number;
    }
  ): Promise<void>;
  cancelAllOrders(symbol?: TradingSymbol): Promise<void>;
  fetchOpenPositions(): Promise<BybitPositionSnapshot[]>;
  fetchWalletBalance(fallbackBtcCollateralRatio?: number): Promise<BybitWalletBalance>;
  fetchFundingHistory(
    symbol: TradingSymbol,
    limit?: number,
    startTime?: number,
    endTime?: number
  ): Promise<BybitFundingHistoryPoint[]>;
  disconnect(): void;
}

export class UtaProtectedAccountError extends Error {
  public readonly statusCode = 403;
  constructor(message: string) {
    super(message);
    this.name = 'UtaProtectedAccountError';
  }
}

const activeUtaPortfolioServices = new Set<UtaPortfolioService>();

/**
 * Read-only helper for Phase 4 account isolation checks: returns true when the given
 * accountId is currently bound as the UTA portfolio's dedicatedSubaccountId or linkedApexAccountId.
 */
export function isAccountBoundToUta(accountId: string): boolean {
  if (typeof accountId !== 'string') return false;
  const normalized = accountId.trim().toLowerCase();
  if (!normalized) return false;
  for (const svc of activeUtaPortfolioServices) {
    if (svc.isAccountBoundToUta(normalized)) return true;
  }
  return false;
}

export type UtaBybitClientMode = 'TESTNET' | 'DEMO' | 'MAINNET';

function isRemoteBybitMode(mode: UtaPortfolioMode): boolean {
  return mode === 'TESTNET' || mode === 'DEMO' || mode === 'LIVE';
}

function toBybitClientMode(mode: UtaPortfolioMode): UtaBybitClientMode {
  if (mode === 'DEMO') return 'DEMO';
  if (mode === 'TESTNET') return 'TESTNET';
  return 'MAINNET';
}

export interface UtaPortfolioServiceOptions {
  fetchImpl?: typeof fetch;
  liveClientFactory?: (creds: {
    apiKey: string;
    apiSecret: string;
    recvWindow: number;
    mode?: UtaBybitClientMode;
  }) => UtaLiveBybitClient;
  schedulerIntervalMs?: number;
  getDiscordWebhookUrl?: () => string;
  resolveTelegram?: () => ResolvedTelegramChannel;
  onNotification?: (payload: AlertNotificationHookPayload) => void;
  onStateChanged?: (state: UtaPortfolioStateResponse) => void;
  onActionRecorded?: (action: UtaActionRecord) => void;
}

export interface UtaLiveCycleResult {
  ran4h: boolean;
  ran1d: boolean;
  reconciledCount: number;
  ordersPlaced: number;
  errors: string[];
}

interface Snapshot4hIndicators {
  symbols: string[];
  btcClose: number;
  btcEma100Curr: number | null;
  btcEma100Prev5: number | null;
  btcEma200Curr: number | null;
  latestBtc4hOpenMs: number | null;
  bySymbol: Record<
    string,
    {
      latestBar: UtaBar;
      ageBars: number;
      ema20: number | null;
      ema100: number | null;
      atr20: number | null;
      dh34: number | null;
      qvMed20: number | null;
      superTrendDir: 1 | -1 | 0;
      premStat: ReturnType<typeof computeCausalPremStats>[number] | null;
    }
  >;
}

interface Snapshot1dIndicators {
  symbols: string[];
  btcRet24h: number;
  latestBtc1dOpenMs: number | null;
  bySymbol: Record<
    string,
    {
      latestBar: UtaBar;
      prevClose: number | null;
      ageDays: number;
      ema20: number | null;
      ema50: number | null;
      med7dQv: number | null;
      hi7d: number | null;
      prevLo7d: number | null;
      ret14d: number | null;
      std14d: number | null;
      funding24h: number;
    }
  >;
}

function createPositionRecord(params: {
  id: string;
  sleeveId: UtaSleeveId;
  symbol: string;
  side: 'LONG' | 'SHORT';
  marginMode: UtaMarginMode;
  qty: number;
  price: number;
  stopLoss: number | null;
  takeProfit: number | null;
  isolatedLiqPrice?: number | null;
  notionalUsdt: number;
  marginUsdt: number;
  effectiveLeverage: number;
  now: number;
  dateUtc: string;
  orderId?: string | null;
}): UtaPortfolioPosition {
  return {
    id: params.id,
    sleeveId: params.sleeveId,
    symbol: params.symbol,
    side: params.side,
    marginMode: params.marginMode,
    units: 1,
    qty: params.qty,
    entryPrice: params.price,
    lastAddPrice: params.price,
    markPrice: params.price,
    stopLoss: params.stopLoss,
    takeProfit: params.takeProfit,
    isolatedLiqPrice: params.isolatedLiqPrice ?? null,
    notionalUsdt: Number(params.notionalUsdt.toFixed(2)),
    marginUsdt: Number(params.marginUsdt.toFixed(2)),
    effectiveLeverage: Number(params.effectiveLeverage.toFixed(4)),
    unrealizedPnlUsdt: 0,
    cumulativeFundingUsdt: 0,
    openedAt: params.now,
    entryDayUtc: params.dateUtc,
    holdDays: 0,
    orderId: params.orderId ?? null,
  };
}

/**
 * Checks whether opening a new linear position in Bybit UTA One-Way mode would collide
 * with an existing open sleeve on the same symbol (opposite side or conflicting margin mode).
 */
function findLiveSymbolConflict(
  positions: readonly UtaPortfolioPosition[],
  symbol: string,
  side: 'LONG' | 'SHORT',
  marginMode: 'ISOLATED' | 'CROSS'
): string | null {
  const sym = symbol.toUpperCase();
  for (const p of positions) {
    if (p.sleeveId === 'SPOT_BTC' || p.symbol.toUpperCase() !== sym) continue;
    if (p.side !== side) {
      return `${sym} already held ${p.side} by ${p.sleeveId} (cannot open opposite ${side} in One-Way mode)`;
    }
    if (p.marginMode !== marginMode) {
      return `${sym} already held in ${p.marginMode} margin by ${p.sleeveId} (cannot switch to ${marginMode})`;
    }
  }
  return null;
}

/**
 * Inspects an existing ApexSleeve AccountRuntime (read-only) to determine whether
 * it is actively running the protected live strategy (`20261226_IDLS_V2_BTC_NEUTRAL_Q_SAVED`)
 * or is a live account running a `CUSTOM_STRATEGY`.
 */
export function checkAccountProtectedFromUta(rt: AccountRuntime): ProtectedAccountCheckResult {
  const cfg = rt.portfolioService.getConfig();
  const activeSpec = rt.portfolioService.getActiveCustomStrategy();
  const activeSpecId = cfg.activeCustomStrategyId ?? '';
  const activeRunId = activeSpec?.backtestRef?.runId ?? '';
  const activeName = activeSpec?.name ?? '';

  const matchesProtectedRun =
    activeRunId.includes(PROTECTED_LIVE_RUN_ID) ||
    activeSpecId.includes(PROTECTED_LIVE_RUN_ID) ||
    activeName.includes(PROTECTED_LIVE_RUN_ID) ||
    activeSpecId.toUpperCase().includes('IDLS_V2') ||
    activeName.toUpperCase().includes('IDLS_V2');

  if (matchesProtectedRun) {
    return {
      blocked: true,
      reason: `Account "${rt.record.name}" is actively running protected strategy ${PROTECTED_LIVE_RUN_ID}. A separate dedicated Bybit subaccount is required.`,
    };
  }
  if (rt.record.isDefault && cfg.mode === 'MAINNET') {
    return {
      blocked: true,
      reason: `Primary MAINNET account "${rt.record.name}" is protected. Bind a separate dedicated Bybit subaccount for bybit_uta_full7.`,
    };
  }
  if (cfg.preset === 'CUSTOM_STRATEGY' && cfg.mode === 'MAINNET') {
    return {
      blocked: true,
      reason: `Account "${rt.record.name}" is running an active MAINNET custom strategy. Use an isolated subaccount for bybit_uta_full7.`,
    };
  }
  return { blocked: false, reason: null };
}

/**
 * Completely isolated runtime service for `bybit_uta_full7` (`BY_FULL_INV_D`).
 * - Disabled by default at startup (`enabled: false`, `mode: 'BACKTEST_ONLY'`).
 * - Never triggers background Bybit fetches until explicitly activated or lab-run.
 * - Strictly refuses to bind to or enable LIVE mode on the account running
 *   `20261226_IDLS_V2_BTC_NEUTRAL_Q_SAVED`.
 * - Fail-closed credential encryption: never falls back to a hardcoded secret.
 */
export class UtaPortfolioService {
  public readonly repo: UtaPortfolioRepository;
  public readonly premData: PremDataService;
  private readonly encryptionKey: Buffer | null;
  private readonly alertService: AlertService;
  private readonly fetchImpl: typeof fetch;
  private readonly liveClientFactory: (creds: {
    apiKey: string;
    apiSecret: string;
    recvWindow: number;
    mode?: UtaBybitClientMode;
  }) => UtaLiveBybitClient;
  private readonly schedulerIntervalMs: number;
  private dedicatedBybitClient: UtaLiveBybitClient | null = null;
  private dedicatedBybitClientMode: UtaBybitClientMode | null = null;
  private borrowedBybitClient = false;
  private liveOneWayInitialized = false;
  private schedulerTimer: NodeJS.Timeout | null = null;
  private isSchedulerTickRunning = false;
  private lastTickAt: number | null = null;
  private lastSuccessTickAt: number | null = null;
  private lastTickStatus: 'OK' | 'ERROR' | 'SKIPPED' | null = null;
  private lastTickError: string | null = null;
  private consecutiveTickErrors = 0;
  private readonly live4hBarCache = new Map<string, { current4hOpenMs: number; bars: UtaBar[] }>();
  private readonly live1dBarCache = new Map<string, { current1dOpenMs: number; bars: UtaBar[] }>();
  private readonly live4hBackfillRetryAfter = new Map<string, number>();
  private readonly live1dBackfillRetryAfter = new Map<string, number>();
  private lastPremAutoRefresh4hOpenMs: number | null = null;
  private readonly liveWarmupWarned4hOpen = new Map<string, number>();
  private liveTradFiSymbols: { fetchedAtMs: number; symbols: Set<string> } | null = null;
  private onStateChangedHook?: (state: UtaPortfolioStateResponse) => void;
  private latestMmrPct: number | null = null;

  constructor(
    db: Database.Database,
    private readonly accountManager: Pick<
      AccountManager,
      'getAllRuntimes' | 'getRuntime' | 'hasAccount'
    >,
    private readonly marketData: Pick<
      MarketDataService,
      'getPrice' | 'getInstrument' | 'getCandles' | 'getTickers'
    > &
      Partial<Pick<MarketDataService, 'getFundingSnapshot' | 'hasHydratedRealCandles'>>,
    private readonly publicBybitClient: Pick<BybitV5Client, 'getPublicRestBaseUrl'>,
    env: Pick<
      AppEnv,
      | 'ACCOUNT_ENCRYPTION_KEY'
      | 'APP_AUTH_SECRET'
      | 'TELEGRAM_BOT_TOKEN'
      | 'TELEGRAM_CHAT_ID'
      | 'DISCORD_WEBHOOK_URL'
    >,
    options?: UtaPortfolioServiceOptions
  ) {
    this.repo = new UtaPortfolioRepository(db);
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.premData = new PremDataService(this.repo, publicBybitClient, this.fetchImpl);
    this.schedulerIntervalMs = options?.schedulerIntervalMs ?? DEFAULT_SCHEDULER_INTERVAL_MS;
    this.onStateChangedHook = options?.onStateChanged;
    if (options?.onActionRecorded) {
      this.repo.setActionListener(options.onActionRecorded);
    }

    // Fail-closed encryption key derivation: NEVER use a hardcoded fallback secret.
    const keyMaterial =
      (env.ACCOUNT_ENCRYPTION_KEY ?? '').trim() || (env.APP_AUTH_SECRET ?? '').trim();
    this.encryptionKey = keyMaterial ? deriveEncryptionKey(keyMaterial) : null;

    this.alertService = new AlertService(
      options?.getDiscordWebhookUrl ?? (() => env.DISCORD_WEBHOOK_URL ?? ''),
      options?.resolveTelegram ?? (env.TELEGRAM_BOT_TOKEN ?? ''),
      env.TELEGRAM_CHAT_ID ?? '',
      (level, component, message) => {
        this.repo.appendLog(level, `UTA:${component}`, message);
      },
      options?.onNotification
    );

    this.liveClientFactory =
      options?.liveClientFactory ??
      ((creds) =>
        new BybitV5Client(
          creds.mode ?? 'MAINNET',
          creds.apiKey,
          creds.apiSecret,
          creds.recvWindow,
          {
            onTicker: () => {},
            onKline: () => {},
            onWsHealthChange: () => {},
            onLog: (level, component, message) => {
              this.repo.appendLog(level, `LiveClient:${component}`, message);
            },
          }
        ));

    activeUtaPortfolioServices.add(this);

    // Startup safety: resume LIVE scheduler only when all credential, key, and protection checks pass;
    // otherwise fail-safe reset enabled: false with a RISK log.
    const stored = this.repo.getOrCreateConfig();
    const linkedStartupId = stored.spec.subaccount.linkedApexAccountId?.trim();
    if (linkedStartupId && this.accountManager.hasAccount(linkedStartupId)) {
      const linkedRt = this.accountManager.getRuntime(linkedStartupId);
      if (!linkedRt.portfolioService.getConfig().botPaused) {
        linkedRt.portfolioService.setPaused(true);
        this.repo.appendLog(
          'WARN',
          'StartupSafety',
          `Auto-paused preset bot on linked account "${linkedStartupId}" at startup to keep UTA portfolio isolated.`
        );
      }
    }
    if (stored.spec.enabled && isRemoteBybitMode(stored.spec.mode)) {
      const hasStoredReady = Boolean(stored.credentialsEnc && this.encryptionKey);
      const hasLinkedReady = this.hasLinkedAccountCredentials(stored.spec);
      let liveReady =
        this.hasValidDedicatedSubaccount(stored.spec) && (hasStoredReady || hasLinkedReady);
      let failReason =
        'dedicated subaccount credentials or linked account API keys are unavailable';
      if (liveReady) {
        try {
          this.assertSubaccountNotProtected({
            dedicatedSubaccountId: stored.spec.subaccount.dedicatedSubaccountId,
            bybitUid: stored.spec.subaccount.bybitUid,
            linkedApexAccountId: stored.spec.subaccount.linkedApexAccountId,
          });
          this.syncSchedulerLifecycle(stored.spec);
        } catch (err) {
          liveReady = false;
          failReason = err instanceof Error ? err.message : String(err);
        }
      }
      if (!liveReady) {
        this.clearSchedulerTimer();
        this.stopLiveClient();
        this.repo.saveConfig({ ...stored.spec, enabled: false });
        this.repo.appendLog(
          'RISK',
          'StartupSafety',
          `Disabled UTA ${stored.spec.mode} portfolio at startup (${failReason}).`
        );
      }
    } else if (
      isRemoteBybitMode(stored.spec.mode) &&
      (!this.hasValidDedicatedSubaccount(stored.spec) ||
        (!(stored.credentialsEnc && this.encryptionKey) &&
          !this.hasLinkedAccountCredentials(stored.spec)))
    ) {
      this.repo.saveConfig({ ...stored.spec, enabled: false });
      this.repo.appendLog(
        'RISK',
        'StartupSafety',
        `Kept UTA ${stored.spec.mode} portfolio disabled at startup because dedicated subaccount credentials or encryption key are unavailable.`
      );
    } else if (stored.spec.enabled && stored.spec.mode === 'PAPER') {
      this.syncSchedulerLifecycle(stored.spec);
    }
  }

  public isAccountBoundToUta(accountId: string): boolean {
    const normalized = accountId.trim().toLowerCase();
    if (!normalized) return false;
    const stored = this.repo.getOrCreateConfig();
    const sub = stored.spec.subaccount;
    if (sub.dedicatedSubaccountId.trim().toLowerCase() === normalized) return true;
    if (sub.linkedApexAccountId && sub.linkedApexAccountId.trim().toLowerCase() === normalized) {
      return true;
    }
    return false;
  }

  private requireEncryptionKey(): Buffer {
    if (!this.encryptionKey) {
      throw new Error(
        'UTA credential encryption is disabled (fail-closed): set ACCOUNT_ENCRYPTION_KEY or APP_AUTH_SECRET in the server environment before binding, encrypting, or decrypting dedicated Bybit subaccount credentials.'
      );
    }
    return this.encryptionKey;
  }

  private hasValidDedicatedSubaccount(spec: UtaPortfolioSpec): boolean {
    if (!spec.subaccount.dedicatedSubaccountId.trim()) return false;
    if (!spec.subaccount.hasStoredCredentials && !spec.subaccount.linkedApexAccountId) return false;
    if (
      spec.subaccount.linkedApexAccountId &&
      this.accountManager.hasAccount(spec.subaccount.linkedApexAccountId)
    ) {
      const check = checkAccountProtectedFromUta(
        this.accountManager.getRuntime(spec.subaccount.linkedApexAccountId)
      );
      if (check.blocked) return false;
    }
    return true;
  }

  private assertSubaccountNotProtected(input: {
    dedicatedSubaccountId?: string;
    bybitUid?: string;
    linkedApexAccountId?: string | null;
  }): void {
    const targetSubId = (input.dedicatedSubaccountId ?? '').trim().toLowerCase();
    const targetUid = (input.bybitUid ?? '').trim().toLowerCase();
    const targetLinked = (input.linkedApexAccountId ?? '').trim();

    if (targetSubId.includes(PROTECTED_LIVE_RUN_ID.toLowerCase())) {
      throw new UtaProtectedAccountError(
        `Refused: subaccount identifier references protected strategy ${PROTECTED_LIVE_RUN_ID}.`
      );
    }

    for (const rt of this.accountManager.getAllRuntimes()) {
      const protection = checkAccountProtectedFromUta(rt);
      if (!protection.blocked) continue;
      if (targetLinked && rt.record.id === targetLinked) {
        throw new UtaProtectedAccountError(
          protection.reason ?? 'Account is protected from UTA portfolio attachment.'
        );
      }
      if (targetSubId && rt.record.id.toLowerCase() === targetSubId) {
        throw new UtaProtectedAccountError(
          protection.reason ?? 'Subaccount ID collides with a protected live account.'
        );
      }
      if (
        targetUid &&
        rt.record.bybitUid.trim() &&
        rt.record.bybitUid.trim().toLowerCase() === targetUid
      ) {
        throw new UtaProtectedAccountError(
          `Refused: Bybit UID "${input.bybitUid}" belongs to protected account "${rt.record.name}" running ${PROTECTED_LIVE_RUN_ID}.`
        );
      }
    }
  }

  private hasLinkedAccountCredentials(spec: UtaPortfolioSpec): boolean {
    const linkedId = spec.subaccount.linkedApexAccountId?.trim();
    if (!linkedId || !this.accountManager.hasAccount(linkedId)) return false;
    const rt = this.accountManager.getRuntime(linkedId);
    if (checkAccountProtectedFromUta(rt).blocked) return false;
    return rt.bybitClient.hasCredentials();
  }

  private ensureDedicatedBybitClient(): UtaLiveBybitClient {
    const stored = this.repo.getOrCreateConfig();
    const spec = stored.spec;

    this.assertSubaccountNotProtected({
      dedicatedSubaccountId: spec.subaccount.dedicatedSubaccountId,
      bybitUid: spec.subaccount.bybitUid,
      linkedApexAccountId: spec.subaccount.linkedApexAccountId,
    });

    if (!spec.subaccount.dedicatedSubaccountId.trim()) {
      throw new Error(
        'No dedicated Bybit subaccount is bound for bybit_uta_full7. Bind a dedicated subaccount first.'
      );
    }

    const clientMode = toBybitClientMode(spec.mode);
    if (this.dedicatedBybitClient && this.dedicatedBybitClientMode === clientMode) {
      return this.dedicatedBybitClient;
    }
    if (this.dedicatedBybitClient) {
      this.stopLiveClient();
    }

    // Prefer dedicated stored encrypted credentials when present; otherwise reuse the linked
    // eligible ApexSleeve account's already-configured Bybit client (no key re-entry required).
    if (!stored.credentialsEnc) {
      const linkedId = spec.subaccount.linkedApexAccountId?.trim();
      if (linkedId && this.accountManager.hasAccount(linkedId)) {
        const rt = this.accountManager.getRuntime(linkedId);
        if (!rt.bybitClient.hasCredentials()) {
          throw new Error(
            `Linked account "${rt.record.name}" has no Bybit API credentials configured. Add them on the Accounts page or enter dedicated API keys here.`
          );
        }
        if (rt.record.mode !== clientMode) {
          throw new Error(
            `Linked account "${rt.record.name}" is in ${rt.record.mode} mode, which does not match Engine Mode ${spec.mode} (${clientMode}). Align Engine Mode to match the account.`
          );
        }
        this.dedicatedBybitClient = rt.bybitClient as unknown as UtaLiveBybitClient;
        this.dedicatedBybitClientMode = clientMode;
        this.borrowedBybitClient = true;
        this.liveOneWayInitialized = false;
        return this.dedicatedBybitClient;
      }
      throw new Error(
        'No encrypted API credentials stored for the dedicated UTA subaccount. Link an existing eligible account with Bybit API keys or bind dedicated API key & secret first.'
      );
    }

    const creds = decryptCredentials(stored.credentialsEnc, this.requireEncryptionKey());
    if (!creds.apiKey || !creds.apiSecret) {
      throw new Error('Decrypted dedicated UTA subaccount credentials are empty.');
    }

    this.dedicatedBybitClient = this.liveClientFactory({
      apiKey: creds.apiKey,
      apiSecret: creds.apiSecret,
      recvWindow: spec.subaccount.recvWindow || 5000,
      mode: clientMode,
    });
    this.dedicatedBybitClientMode = clientMode;
    this.borrowedBybitClient = false;
    this.liveOneWayInitialized = false;
    return this.dedicatedBybitClient;
  }

  public isSchedulerRunning(): boolean {
    return this.schedulerTimer !== null;
  }

  private clearSchedulerTimer(): void {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
  }

  private syncSchedulerLifecycle(spec: UtaPortfolioSpec): void {
    if (!spec.enabled || spec.mode === 'BACKTEST_ONLY') {
      this.clearSchedulerTimer();
      this.stopLiveClient();
      return;
    }
    if (isRemoteBybitMode(spec.mode)) {
      this.ensureDedicatedBybitClient();
    } else {
      this.stopLiveClient();
    }
    if (!this.schedulerTimer) {
      this.schedulerTimer = setInterval(() => {
        void this.runScheduledTick();
      }, this.schedulerIntervalMs);
      if (typeof this.schedulerTimer.unref === 'function') {
        this.schedulerTimer.unref();
      }
      this.repo.appendLog(
        'INFO',
        'Scheduler',
        `Started UTA scheduler (${spec.mode}, interval=${this.schedulerIntervalMs}ms).`
      );
    }
  }

  private async runScheduledTick(): Promise<void> {
    if (this.isSchedulerTickRunning) return;
    this.isSchedulerTickRunning = true;
    const tickStartedAt = Date.now();
    try {
      const stored = this.repo.getOrCreateConfig();
      if (!stored.spec.enabled || stored.spec.mode === 'BACKTEST_ONLY') {
        this.clearSchedulerTimer();
        this.lastTickAt = tickStartedAt;
        this.lastTickStatus = 'SKIPPED';
        return;
      }
      if (stored.spec.mode === 'PAPER') {
        this.runPaperEvaluationSnapshot();
        this.lastTickAt = tickStartedAt;
        this.lastSuccessTickAt = Date.now();
        this.lastTickStatus = 'OK';
        this.lastTickError = null;
        this.consecutiveTickErrors = 0;
      } else if (isRemoteBybitMode(stored.spec.mode)) {
        const result = await this.runLiveExecutionCycle();
        this.lastTickAt = tickStartedAt;
        if (result.errors.length > 0) {
          this.lastTickStatus = 'ERROR';
          this.lastTickError = result.errors[0] ?? 'Unknown live execution error';
          this.consecutiveTickErrors += 1;
        } else {
          this.lastSuccessTickAt = Date.now();
          this.lastTickStatus = 'OK';
          this.lastTickError = null;
          this.consecutiveTickErrors = 0;
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastTickAt = tickStartedAt;
      this.lastTickStatus = 'ERROR';
      this.lastTickError = msg;
      this.consecutiveTickErrors += 1;
      this.repo.appendLog('ERROR', 'Scheduler', `UTA scheduler tick failed: ${msg}`);
      void this.alertService.sendAlert('RISK', 'UTA Scheduler Tick Error', msg);
    } finally {
      this.isSchedulerTickRunning = false;
      this.emitStateChanged();
    }
  }

  public setBroadcastHooks(hooks: {
    onStateChanged?: (state: UtaPortfolioStateResponse) => void;
    onActionRecorded?: (action: UtaActionRecord) => void;
    onNotification?: (payload: AlertNotificationHookPayload) => void;
  }): void {
    if (hooks.onStateChanged) {
      this.onStateChangedHook = hooks.onStateChanged;
    }
    if (hooks.onActionRecorded) {
      this.repo.setActionListener(hooks.onActionRecorded);
    }
    if (hooks.onNotification) {
      this.alertService.setNotificationHook(hooks.onNotification);
    }
  }

  private emitStateChanged(): void {
    if (!this.onStateChangedHook) return;
    try {
      this.onStateChangedHook(this.getState());
    } catch {
      // Non-fatal WS broadcast guard
    }
  }

  public getLatestMmrPct(): number | null {
    return this.latestMmrPct;
  }

  public listClosedTrades(filters?: {
    symbol?: string;
    side?: 'LONG' | 'SHORT';
    exitReason?: import('../../../shared/schemas/trading').ExitReason;
    startTs?: number;
    endTs?: number;
    limit?: number;
  }): import('../../../shared/schemas/trading').TradeRecord[] {
    return this.repo.listTrades(filters);
  }

  public getTelemetrySummary(): {
    mode: UtaPortfolioMode;
    enabled: boolean;
    grossTargetLeverage: number;
    paperEquityUsdt: number;
    paperSpotBtcQty: number;
    latestMmrPct: number | null;
    openPositions: Array<{
      sleeveId: UtaSleeveId;
      symbol: string;
      side: 'LONG' | 'SHORT';
      notionalUsdt: number;
      unrealizedPnlUsdt: number;
      effectiveLeverage: number;
    }>;
    sleeves: Array<{
      sleeveId: UtaSleeveId;
      code: string;
      enabled: boolean;
      weight: number;
      marginMode: string;
    }>;
    recentActions: Array<{
      timestamp: number;
      sleeveId: string;
      category: string;
      outcome: string;
      symbol: string | null;
      summary: string;
    }>;
  } {
    const state = this.getState();
    const actions = this.repo.listActions({ limit: 15 }).actions;
    return {
      mode: state.spec.mode,
      enabled: state.spec.enabled,
      grossTargetLeverage: state.computedGrossTarget,
      paperEquityUsdt: state.runtime.paperEquityUsdt,
      paperSpotBtcQty: state.runtime.paperSpotBtcQty,
      latestMmrPct: this.latestMmrPct,
      openPositions: state.positions.map((p) => ({
        sleeveId: p.sleeveId,
        symbol: p.symbol,
        side: p.side,
        notionalUsdt: p.notionalUsdt,
        unrealizedPnlUsdt: p.unrealizedPnlUsdt,
        effectiveLeverage: p.effectiveLeverage,
      })),
      sleeves: (Object.keys(state.spec.sleeves) as UtaSleeveId[]).map((id) => ({
        sleeveId: id,
        code: state.spec.sleeves[id].code,
        enabled: state.spec.sleeves[id].enabled,
        weight: state.spec.sleeves[id].weight,
        marginMode: state.spec.sleeves[id].marginMode,
      })),
      recentActions: actions.map((a) => ({
        timestamp: a.timestamp,
        sleeveId: a.sleeveId,
        category: a.category,
        outcome: a.outcome,
        symbol: a.symbol,
        summary: a.summary,
      })),
    };
  }

  public async triggerManualRemoteCycle(): Promise<{
    result: UtaLiveCycleResult;
    state: UtaPortfolioStateResponse;
  }> {
    if (this.isSchedulerTickRunning) {
      throw new Error('A UTA execution cycle is already running; try again shortly.');
    }
    this.isSchedulerTickRunning = true;
    const tickStartedAt = Date.now();
    try {
      const result = await this.runLiveExecutionCycle();
      this.lastTickAt = tickStartedAt;
      if (result.errors.length > 0) {
        this.lastTickStatus = 'ERROR';
        this.lastTickError = result.errors[0] ?? 'Unknown live execution error';
        this.consecutiveTickErrors += 1;
      } else {
        this.lastSuccessTickAt = Date.now();
        this.lastTickStatus = 'OK';
        this.lastTickError = null;
        this.consecutiveTickErrors = 0;
      }
      const nextState = this.getState();
      this.emitStateChanged();
      return { result, state: nextState };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastTickAt = tickStartedAt;
      this.lastTickStatus = 'ERROR';
      this.lastTickError = msg;
      this.consecutiveTickErrors += 1;
      throw err;
    } finally {
      this.isSchedulerTickRunning = false;
    }
  }

  public getState(): UtaPortfolioStateResponse {
    const stored = this.repo.getOrCreateConfig();
    const spec = stored.spec;
    const premStats = this.premData.getCacheStats();
    const recentLogs = this.repo.listLogs(40);
    const oneHourAgo = Date.now() - 3_600_000;
    const recentErrorLogs1h = recentLogs.filter(
      (entry) => (entry.level === 'ERROR' || entry.level === 'RISK') && entry.timestamp >= oneHourAgo
    );
    const fallbackErrorLog = recentLogs.find(
      (entry) =>
        entry.level === 'ERROR' &&
        entry.timestamp >= oneHourAgo &&
        (entry.component === 'Scheduler' ||
          entry.component === 'LiveSync' ||
          entry.component === 'LiveExec')
    );
    const effectiveLastTickError = this.lastTickError ?? fallbackErrorLog?.message ?? null;
    const effectiveLastTickStatus =
      this.lastTickStatus ?? (fallbackErrorLog ? 'ERROR' : null);
    const availableSubaccounts = this.accountManager.getAllRuntimes().map((rt) => {
      const check = checkAccountProtectedFromUta(rt);
      return {
        id: rt.record.id,
        name: rt.record.name,
        mode: rt.record.mode,
        bybitUid: rt.record.bybitUid,
        blockedReason: check.blocked ? check.reason : null,
      };
    });

    return {
      spec,
      computedGrossTarget: computeEnabledGrossTarget(spec),
      runtime: {
        active: spec.enabled && spec.mode !== 'BACKTEST_ONLY',
        mode: spec.mode,
        schedulerRunning: this.schedulerTimer !== null,
        liveClientConnected: this.dedicatedBybitClient !== null,
        encryptionKeyConfigured: this.encryptionKey !== null,
        lastEvaluatedAt: stored.lastEvaluatedAt,
        lastRebalanceDateUtc: stored.lastRebalanceDateUtc,
        last4hClosedBarMs: stored.last4hClosedBarMs,
        last1dClosedBarMs: stored.last1dClosedBarMs,
        lastLiveReconcileAt: stored.lastLiveReconcileAt,
        paperEquityUsdt: stored.paperEquityUsdt,
        paperUsdtCashUsdt: stored.paperUsdtCashUsdt,
        paperSpotBtcQty: stored.paperSpotBtcQty,
        premCacheSymbols: premStats.symbols,
        premCacheBars: premStats.bars,
        premServiceIdle: this.premData.getIsIdle(),
        lastTickAt: this.lastTickAt,
        lastSuccessTickAt: this.lastSuccessTickAt,
        lastTickStatus: effectiveLastTickStatus,
        lastTickError: effectiveLastTickError,
        consecutiveTickErrors: this.consecutiveTickErrors,
        recentErrorCount1h: recentErrorLogs1h.length,
        hasUsableCredentials: Boolean(
          (stored.credentialsEnc && this.encryptionKey) || this.hasLinkedAccountCredentials(spec)
        ),
      },
      safetyWarnings: buildUtaSafetyWarnings(spec),
      positions: this.repo.listPositions(),
      recentRuns: this.repo.listLabRuns(15),
      recentLogs,
      actionCount: this.repo.getActionStats().totalEvents,
      availableSubaccounts,
    };
  }

  public getActionHistory(filters?: {
    sleeveId?: string;
    category?: 'SCAN' | 'ENTRY' | 'PYRAMID_ADD' | 'EXIT' | 'SKIPPED' | 'REBALANCE' | 'RISK' | 'CONFIG';
    outcome?: 'EXECUTED' | 'SCANNED' | 'SKIPPED' | 'HOLD' | 'BLOCKED' | 'FAILED';
    symbol?: string;
    search?: string;
    limit?: number;
    offset?: number;
  }): UtaActionHistoryResponse {
    const { total, actions } = this.repo.listActions(filters);
    const stats = this.repo.getActionStats();
    return { total, stats, actions };
  }

  public bindDedicatedSubaccount(rawInput: BindUtaSubaccountInput): UtaPortfolioStateResponse {
    const input = BindUtaSubaccountInputSchema.parse(rawInput);
    this.assertSubaccountNotProtected({
      dedicatedSubaccountId: input.dedicatedSubaccountId,
      bybitUid: input.bybitUid,
      linkedApexAccountId: input.linkedApexAccountId,
    });

    if (input.linkedApexAccountId && !this.accountManager.hasAccount(input.linkedApexAccountId)) {
      throw new Error(`Referenced account "${input.linkedApexAccountId}" does not exist.`);
    }

    const stored = this.repo.getOrCreateConfig();
    let credentialsEnc = stored.credentialsEnc;
    let apiKeyMasked = stored.spec.subaccount.apiKeyMasked;
    let hasStoredCredentials = stored.spec.subaccount.hasStoredCredentials;

    if (input.apiKey && input.apiSecret) {
      credentialsEnc = encryptCredentials(
        { apiKey: input.apiKey, apiSecret: input.apiSecret },
        this.requireEncryptionKey()
      );
      apiKeyMasked = maskApiKey(input.apiKey);
      hasStoredCredentials = true;
    } else if (input.apiKey || input.apiSecret) {
      throw new Error('Both API key and API secret must be supplied together.');
    }

    const nextSpec: UtaPortfolioSpec = {
      ...stored.spec,
      subaccount: {
        dedicatedSubaccountId: input.dedicatedSubaccountId,
        subaccountLabel: input.subaccountLabel,
        bybitUid: input.bybitUid,
        linkedApexAccountId: input.linkedApexAccountId ?? null,
        apiKeyMasked,
        hasStoredCredentials,
        recvWindow: input.recvWindow,
        boundAt: Date.now(),
      },
    };

    this.stopLiveClient();
    this.repo.saveConfig(nextSpec, { credentialsEnc });
    if (input.linkedApexAccountId && this.accountManager.hasAccount(input.linkedApexAccountId)) {
      const linkedRt = this.accountManager.getRuntime(input.linkedApexAccountId);
      if (!linkedRt.portfolioService.getConfig().botPaused) {
        linkedRt.portfolioService.setPaused(true);
        this.repo.appendLog(
          'WARN',
          'Subaccount',
          `Auto-paused preset bot on linked account "${input.linkedApexAccountId}" to prevent concurrent strategy execution.`
        );
      }
    }
    this.repo.appendLog(
      'INFO',
      'Subaccount',
      `Bound dedicated Bybit subaccount "${input.subaccountLabel}" (${input.dedicatedSubaccountId}).`
    );
    this.emitStateChanged();
    return this.getState();
  }

  public unbindDedicatedSubaccount(): UtaPortfolioStateResponse {
    const stored = this.repo.getOrCreateConfig();
    const nextSpec: UtaPortfolioSpec = {
      ...stored.spec,
      mode: isRemoteBybitMode(stored.spec.mode) ? 'PAPER' : stored.spec.mode,
      enabled: isRemoteBybitMode(stored.spec.mode) ? false : stored.spec.enabled,
      subaccount: {
        dedicatedSubaccountId: '',
        subaccountLabel: '',
        bybitUid: '',
        linkedApexAccountId: null,
        apiKeyMasked: '',
        hasStoredCredentials: false,
        recvWindow: 5000,
        boundAt: null,
      },
    };
    this.clearSchedulerTimer();
    this.stopLiveClient();
    this.lastTickStatus = null;
    this.lastTickError = null;
    this.consecutiveTickErrors = 0;
    this.repo.saveConfig(nextSpec, { credentialsEnc: null });
    this.repo.appendLog(
      'WARN',
      'Subaccount',
      isRemoteBybitMode(stored.spec.mode)
        ? `Unbound dedicated subaccount and reverted mode from ${stored.spec.mode} to PAPER.`
        : 'Unbound dedicated subaccount.'
    );
    this.emitStateChanged();
    return this.getState();
  }

  public updateConfig(rawPatch: UpdateUtaConfigPatch): UtaPortfolioStateResponse {
    const patch = UpdateUtaConfigPatchSchema.parse(rawPatch);
    const stored = this.repo.getOrCreateConfig();
    const curr = stored.spec;
    const nextMode = patch.mode ?? curr.mode;
    const nextEnabled = patch.enabled ?? curr.enabled;

    if (isRemoteBybitMode(nextMode)) {
      this.assertSubaccountNotProtected({
        dedicatedSubaccountId: curr.subaccount.dedicatedSubaccountId,
        bybitUid: curr.subaccount.bybitUid,
        linkedApexAccountId: curr.subaccount.linkedApexAccountId,
      });
      if (!this.hasValidDedicatedSubaccount(curr)) {
        throw new Error(
          `${nextMode} mode blocked: bind a dedicated Bybit subaccount or link an eligible ApexSleeve account (separate from ${PROTECTED_LIVE_RUN_ID}) before enabling ${nextMode} mode.`
        );
      }
      if (stored.credentialsEnc) {
        this.requireEncryptionKey();
      } else if (!this.hasLinkedAccountCredentials(curr)) {
        throw new Error(
          `${nextMode} mode blocked: link an eligible account with Bybit API keys configured on the Accounts page, or bind dedicated encrypted API key & secret.`
        );
      } else {
        const linkedId = curr.subaccount.linkedApexAccountId!;
        const linkedRt = this.accountManager.getRuntime(linkedId);
        const clientMode = toBybitClientMode(nextMode);
        if (linkedRt.record.mode !== clientMode) {
          throw new Error(
            `${nextMode} mode blocked: linked account "${linkedRt.record.name}" is in ${linkedRt.record.mode} mode (expected ${clientMode}).`
          );
        }
      }
      if (
        nextMode === 'LIVE' &&
        curr.mode !== 'LIVE' &&
        patch.confirmationText !== UTA_LIVE_CONFIRMATION_PHRASE
      ) {
        throw new Error(
          `LIVE mode confirmation required: send confirmationText "${UTA_LIVE_CONFIRMATION_PHRASE}".`
        );
      }
    }

    const nextSleeves = { ...curr.sleeves };
    if (patch.sleeveToggles) {
      for (const [id, enabledVal] of Object.entries(patch.sleeveToggles) as Array<
        [UtaSleeveId, boolean]
      >) {
        nextSleeves[id] = { ...nextSleeves[id], enabled: enabledVal } as never;
      }
    }
    if (patch.sleeveWeights) {
      for (const [id, weightVal] of Object.entries(patch.sleeveWeights) as Array<
        [UtaSleeveId, number]
      >) {
        nextSleeves[id] = { ...nextSleeves[id], weight: weightVal } as never;
      }
    }
    if (patch.probeMmrBufferMult !== undefined) {
      nextSleeves.TREND_L = {
        ...nextSleeves.TREND_L,
        probeMmrBufferMult: patch.probeMmrBufferMult,
      };
    }

    const nextSpec: UtaPortfolioSpec = {
      ...curr,
      mode: nextMode,
      enabled: nextMode === 'BACKTEST_ONLY' ? false : nextEnabled,
      rebalanceFeeBps: patch.rebalanceFeeBps ?? curr.rebalanceFeeBps,
      usdtBorrowAprPct: patch.usdtBorrowAprPct ?? curr.usdtBorrowAprPct,
      altcoinShortCapacityCap: {
        ...curr.altcoinShortCapacityCap,
        ...(patch.altcoinShortCapacityCap ?? {}),
      },
      sleeves: nextSleeves,
      grossTargetLeverage: 0,
    };
    nextSpec.grossTargetLeverage = computeEnabledGrossTarget(nextSpec);
    if (nextSpec.grossTargetLeverage > 10.0) {
      throw new Error(
        `Sum of enabled sleeve weights (${nextSpec.grossTargetLeverage.toFixed(2)}x) exceeds maximum gross target leverage of 10.00x.`
      );
    }

    this.repo.saveConfig(nextSpec);
    this.repo.appendLog(
      nextMode === 'LIVE' ? 'RISK' : 'INFO',
      'Config',
      `Updated UTA portfolio: mode=${nextSpec.mode}, enabled=${String(nextSpec.enabled)}, grossTarget=${nextSpec.grossTargetLeverage.toFixed(2)}x`
    );

    if (!nextSpec.enabled || nextSpec.mode === 'BACKTEST_ONLY') {
      this.lastTickStatus = null;
      this.lastTickError = null;
      this.consecutiveTickErrors = 0;
    }
    this.syncSchedulerLifecycle(nextSpec);

    if (nextSpec.mode === 'LIVE' && nextSpec.enabled) {
      void this.alertService.sendAlert(
        'RISK',
        'UTA 7-Engine Portfolio LIVE Enabled',
        `Subaccount: ${nextSpec.subaccount.subaccountLabel} (${nextSpec.subaccount.dedicatedSubaccountId}) | Gross Target: ${nextSpec.grossTargetLeverage.toFixed(2)}x`
      );
    }

    const nextState = this.getState();
    this.emitStateChanged();
    return nextState;
  }

  public async refreshPrem4hData(symbols?: string[]): Promise<{
    symbolsFetched: number;
    totalBarsCached: number;
  }> {
    const targetSymbols =
      symbols && symbols.length > 0
        ? symbols.map((s) => s.trim().toUpperCase()).filter((s) => /^[A-Z0-9]{2,20}USDT$/.test(s))
        : [...DEFAULT_UTA_BYBIT_UNIVERSE.slice(0, 10)];

    await this.premData.fetchPrem4hBatch(targetSymbols, { limit: 600 });
    const stats = this.premData.getCacheStats();
    this.repo.appendLog(
      'INFO',
      'PremData',
      `Refreshed 4H premium index cache for ${targetSymbols.length} symbols (${stats.bars} total cached bars).`
    );
    return { symbolsFetched: targetSymbols.length, totalBarsCached: stats.bars };
  }

  public buildClosedBarSnapshotFromMarketData(
    nowMs: number = Date.now(),
    opts?: { skipUnhydratedMarketData?: boolean }
  ): UtaClosedBarSnapshot {
    const skipUnhydrated = opts?.skipUnhydratedMarketData === true;
    const tickers = this.marketData.getTickers() as Record<
      string,
      { price?: number; turnover24h?: number; spreadBps?: number; fundingRate?: number }
    >;
    const universeSet = new Set<string>([
      'BTCUSDT',
      ...DEFAULT_UTA_BYBIT_UNIVERSE,
      ...Object.keys(tickers),
    ]);
    const current4hOpen = alignTo4hUtcOpen(nowMs);
    const current1dOpen = Math.floor(nowMs / ONE_DAY_MS) * ONE_DAY_MS;

    const bars4hBySymbol: Record<string, UtaBar[]> = {};
    const bars1dBySymbol: Record<string, UtaBar[]> = {};
    const prem4hBySymbol: Record<string, Prem4hBar[]> = {};
    const funding24hBySymbol: Record<string, number> = {};
    const spreadBpsBySymbol: Record<string, number> = {};
    const instrumentsBySymbol: Record<
      string,
      Pick<InstrumentInfo, 'qtyStep' | 'minOrderQty' | 'tickSize' | 'maxLeverage'>
    > = {};

    for (const rawSym of universeSet) {
      const sym = rawSym.trim().toUpperCase();
      if (!sym || this.liveTradFiSymbols?.symbols.has(sym) || isTradFiOrNonCryptoSymbol(sym)) {
        continue;
      }

      let inst: InstrumentInfo | null = null;
      try {
        const fetched = this.marketData.getInstrument(sym as TradingSymbol);
        if (fetched && fetched.qtyStep > 0 && fetched.tickSize > 0) {
          inst = fetched;
          instrumentsBySymbol[sym] = {
            qtyStep: fetched.qtyStep,
            minOrderQty: fetched.minOrderQty,
            tickSize: fetched.tickSize,
            maxLeverage: fetched.maxLeverage,
          };
        }
      } catch {
        // Fallback resolved per-symbol via defaultInstrumentForPrice
      }

      const ticker = tickers[sym] as
        | {
            price?: number;
            turnover24h?: number;
            spreadBps?: number;
            fundingRate?: number;
            fundingIntervalHour?: number;
          }
        | undefined;
      const spreadBps = ticker?.spreadBps ?? 4.0;
      const fundingSnap = this.marketData.getFundingSnapshot?.(sym as TradingSymbol) ?? null;
      const tickerFundingRate = ticker?.fundingRate ?? fundingSnap?.latestRate ?? 0;
      const intervalHour =
        fundingSnap?.fundingIntervalHour ??
        (inst as { fundingIntervalHour?: number } | null)?.fundingIntervalHour ??
        ticker?.fundingIntervalHour ??
        8;
      const settlementsPer24h = Math.max(1, Math.round(24 / Math.max(1, intervalHour)));
      const funding24h =
        fundingSnap && Number.isFinite(fundingSnap.sumFunding24h)
          ? fundingSnap.sumFunding24h
          : tickerFundingRate * settlementsPer24h;
      spreadBpsBySymbol[sym] = spreadBps;
      funding24hBySymbol[sym] = funding24h;

      const allow4hRead =
        !skipUnhydrated ||
        this.marketData.hasHydratedRealCandles?.(sym as TradingSymbol, '4H') === true;
      const raw4h = allow4hRead
        ? (this.marketData.getCandles(sym as TradingSymbol, '4H', 600) ?? [])
        : [];
      const closed4h: UtaBar[] = raw4h
        .filter((c) => c.openTime < current4hOpen && c.close > 0 && c.open > 0)
        .sort((a, b) => a.openTime - b.openTime)
        .map((c) => ({
          symbol: sym,
          openTime: c.openTime,
          closeTime: c.closeTime,
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
          volume: c.volume,
          quoteVolume: Math.max(0, c.volume * c.close),
          spreadBps,
        }));

      const allow1dRead =
        !skipUnhydrated ||
        this.marketData.hasHydratedRealCandles?.(sym as TradingSymbol, '1D') === true;
      const raw1d = allow1dRead
        ? (this.marketData.getCandles(sym as TradingSymbol, '1D', 90) ?? [])
        : [];
      const closed1d: UtaBar[] = raw1d
        .filter((c) => c.openTime < current1dOpen && c.close > 0 && c.open > 0)
        .sort((a, b) => a.openTime - b.openTime)
        .map((c, idx, arr) => ({
          symbol: sym,
          openTime: c.openTime,
          closeTime: c.closeTime,
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
          volume: c.volume,
          quoteVolume:
            idx === arr.length - 1 && ticker?.turnover24h && ticker.turnover24h > 0
              ? ticker.turnover24h
              : Math.max(0, c.volume * c.close),
          spreadBps,
          funding24h,
        }));

      if (closed4h.length > 0) bars4hBySymbol[sym] = closed4h;
      if (closed1d.length > 0) bars1dBySymbol[sym] = closed1d;
      prem4hBySymbol[sym] = this.premData.getCachedPrem4h(sym, 700);
    }

    return {
      nowMs,
      bars4hBySymbol,
      bars1dBySymbol,
      prem4hBySymbol,
      funding24hBySymbol,
      spreadBpsBySymbol,
      instrumentsBySymbol,
    };
  }

  /**
   * LIVE-safe closed-bar snapshot loader.
   * Refuses to rely on MarketDataService's synthetic fallback candles in LIVE mode:
   * - Avoids calling marketData.getCandles() on unhydrated symbols so the shared SQLite
   *   candles table is never polluted with synthetic bars.
   * - Fetches verified closed Bybit 4H bars (>= 600 depth for FLSH_Z25 540-bar z-score)
   *   at most once per (symbol, 4H UTC window) and caches non-empty verified bars in memory.
   * - Fetches verified closed Bybit 1D bars (>= 90 depth) at most once per (symbol, 1D UTC day)
   *   and caches them in live1dBarCache; deletes snapshot.bars1dBySymbol[sym] on failure instead
   *   of trading synthetic fallback candles.
   */
  private async buildLiveClosedBarSnapshot(
    nowMs: number,
    spec: UtaPortfolioSpec,
    gateOpts: {
      current4hOpenMs: number;
      needs4hBackfill: boolean;
      current1dOpenMs: number;
      needs1dBackfill: boolean;
    }
  ): Promise<UtaClosedBarSnapshot> {
    const snapshot = this.buildClosedBarSnapshotFromMarketData(nowMs, {
      skipUnhydratedMarketData: true,
    });
    const baseUrl = this.publicBybitClient.getPublicRestBaseUrl();
    const tradFiCacheTtlMs = 60 * 60_000;
    if (
      !this.liveTradFiSymbols ||
      nowMs - this.liveTradFiSymbols.fetchedAtMs >= tradFiCacheTtlMs
    ) {
      const fetchedTradFi = await fetchBybitTradFiSymbolSet(baseUrl, this.fetchImpl);
      if (fetchedTradFi.size > 0 || !this.liveTradFiSymbols) {
        this.liveTradFiSymbols = { fetchedAtMs: nowMs, symbols: fetchedTradFi };
      }
    }
    if (this.liveTradFiSymbols && this.liveTradFiSymbols.symbols.size > 0) {
      for (const tradFiSym of this.liveTradFiSymbols.symbols) {
        delete snapshot.bars4hBySymbol[tradFiSym];
        delete snapshot.bars1dBySymbol[tradFiSym];
        delete snapshot.prem4hBySymbol[tradFiSym];
        if (snapshot.funding24hBySymbol) delete snapshot.funding24hBySymbol[tradFiSym];
        if (snapshot.spreadBpsBySymbol) delete snapshot.spreadBpsBySymbol[tradFiSym];
        if (snapshot.instrumentsBySymbol) delete snapshot.instrumentsBySymbol[tradFiSym];
      }
    }
    const { current4hOpenMs, needs4hBackfill, current1dOpenMs, needs1dBackfill } = gateOpts;
    const tickers = this.marketData.getTickers() as Record<string, { turnover24h?: number }>;
    const candidateSet = new Set<string>([
      ...Object.keys(tickers),
      ...Object.keys(snapshot.bars4hBySymbol),
      ...Object.keys(snapshot.bars1dBySymbol),
    ]);
    if (candidateSet.size === 0) {
      candidateSet.add('BTCUSDT');
      for (const s of DEFAULT_UTA_BYBIT_UNIVERSE) candidateSet.add(s);
    }
    const symbols = Array.from(candidateSet)
      .map((s) => s.trim().toUpperCase())
      .filter(
        (s) =>
          s.length > 0 &&
          !this.liveTradFiSymbols?.symbols.has(s) &&
          !isTradFiOrNonCryptoSymbol(s)
      );

    for (const sym of symbols) {
      // 4H verified cache / backfill
      const cached4h = this.live4hBarCache.get(sym);
      const hasFresh4hCache =
        cached4h !== undefined &&
        cached4h.current4hOpenMs === current4hOpenMs &&
        cached4h.bars.length > 0;

      if (hasFresh4hCache) {
        snapshot.bars4hBySymbol[sym] = cached4h.bars;
      } else {
        const hasReal4h =
          this.marketData.hasHydratedRealCandles?.(sym as TradingSymbol, '4H') === true;
        const cachedLen = snapshot.bars4hBySymbol[sym]?.length ?? 0;

        if (!hasReal4h || cachedLen < 600) {
          const retryAfter = this.live4hBackfillRetryAfter.get(sym) ?? 0;
          if (!needs4hBackfill || nowMs < retryAfter) {
            if (!hasReal4h) {
              delete snapshot.bars4hBySymbol[sym];
            }
          } else {
            try {
              const real4h = await fetchPaginatedBybitLinearKlines({
                baseUrl,
                symbol: sym,
                interval: '240',
                barsNeeded: 600,
                spreadBps: snapshot.spreadBpsBySymbol?.[sym] ?? 4.0,
                fetchImpl: this.fetchImpl,
                minRequestIntervalMs: 40,
                nowMs,
              });
              if (real4h.length > 0) {
                this.live4hBackfillRetryAfter.delete(sym);
                this.live4hBarCache.set(sym, { current4hOpenMs, bars: real4h });
                snapshot.bars4hBySymbol[sym] = real4h;
              } else if (!hasReal4h) {
                this.live4hBackfillRetryAfter.set(sym, nowMs + 5 * 60_000);
                delete snapshot.bars4hBySymbol[sym];
                this.repo.appendLog(
                  'WARN',
                  'LiveWarmup',
                  `Skipped ${sym} in LIVE 4H evaluation: Bybit returned 0 closed 4H bars (refusing synthetic fallback).`
                );
              }
            } catch (err) {
              this.live4hBackfillRetryAfter.set(sym, nowMs + 5 * 60_000);
              if (!hasReal4h) {
                delete snapshot.bars4hBySymbol[sym];
                this.repo.appendLog(
                  'WARN',
                  'LiveWarmup',
                  `Skipped ${sym} in LIVE 4H evaluation: failed to fetch verified Bybit 4H bars (${err instanceof Error ? err.message : String(err)}).`
                );
              } else {
                this.repo.appendLog(
                  'WARN',
                  'LiveWarmup',
                  `${sym} 4H backfill to 600 bars failed (${err instanceof Error ? err.message : String(err)}); keeping ${cachedLen} cached bars.`
                );
              }
            }
          }
        }
      }

      const verifiedLen = snapshot.bars4hBySymbol[sym]?.length ?? 0;
      if (
        spec.sleeves.FLSH_Z25.enabled &&
        verifiedLen > 0 &&
        verifiedLen < 540 &&
        this.liveWarmupWarned4hOpen.get(sym) !== current4hOpenMs
      ) {
        this.liveWarmupWarned4hOpen.set(sym, current4hOpenMs);
        this.repo.appendLog(
          'WARN',
          'LiveWarmup',
          `${sym} has only ${verifiedLen} verified closed 4H bars (< 540 required for FLSH_Z25 premZ540); FLSH_Z25 will skip ${sym}.`
        );
      }

      // 1D verified cache / backfill
      const cached1d = this.live1dBarCache.get(sym);
      const hasFresh1dCache =
        cached1d !== undefined &&
        cached1d.current1dOpenMs === current1dOpenMs &&
        cached1d.bars.length > 0;

      if (hasFresh1dCache) {
        snapshot.bars1dBySymbol[sym] = cached1d.bars;
      } else {
        const hasReal1d =
          this.marketData.hasHydratedRealCandles?.(sym as TradingSymbol, '1D') === true;
        const cached1dLen = snapshot.bars1dBySymbol[sym]?.length ?? 0;

        if (!hasReal1d || cached1dLen < 90) {
          const retryAfter = this.live1dBackfillRetryAfter.get(sym) ?? 0;
          if (!needs1dBackfill || nowMs < retryAfter) {
            if (!hasReal1d) {
              delete snapshot.bars1dBySymbol[sym];
            }
          } else {
            try {
              const funding24h = snapshot.funding24hBySymbol?.[sym] ?? 0;
              const tickerTurnover = tickers[sym]?.turnover24h;
              const real1d = (
                await fetchPaginatedBybitLinearKlines({
                  baseUrl,
                  symbol: sym,
                  interval: 'D',
                  barsNeeded: 90,
                  spreadBps: snapshot.spreadBpsBySymbol?.[sym] ?? 4.0,
                  fetchImpl: this.fetchImpl,
                  minRequestIntervalMs: 40,
                  nowMs,
                })
              ).map((b, idx, arr) => ({
                ...b,
                quoteVolume:
                  idx === arr.length - 1 && tickerTurnover && tickerTurnover > 0
                    ? tickerTurnover
                    : b.quoteVolume,
                funding24h,
              }));
              if (real1d.length > 0) {
                this.live1dBackfillRetryAfter.delete(sym);
                this.live1dBarCache.set(sym, { current1dOpenMs, bars: real1d });
                snapshot.bars1dBySymbol[sym] = real1d;
              } else if (!hasReal1d) {
                this.live1dBackfillRetryAfter.set(sym, nowMs + 5 * 60_000);
                delete snapshot.bars1dBySymbol[sym];
                this.repo.appendLog(
                  'WARN',
                  'LiveWarmup',
                  `Skipped ${sym} in LIVE 1D evaluation: Bybit returned 0 closed 1D bars (refusing synthetic fallback).`
                );
              }
            } catch (err) {
              this.live1dBackfillRetryAfter.set(sym, nowMs + 5 * 60_000);
              if (!hasReal1d) {
                delete snapshot.bars1dBySymbol[sym];
                this.repo.appendLog(
                  'WARN',
                  'LiveWarmup',
                  `Skipped ${sym} in LIVE 1D evaluation: failed to fetch verified Bybit 1D bars (${err instanceof Error ? err.message : String(err)}).`
                );
              }
            }
          }
        }
      }
    }

    if (
      needs4hBackfill &&
      (spec.sleeves.FLSH_R2.enabled || spec.sleeves.FLSH_Z25.enabled) &&
      this.lastPremAutoRefresh4hOpenMs !== current4hOpenMs
    ) {
      this.lastPremAutoRefresh4hOpenMs = current4hOpenMs;
      const premSymbols = symbols.slice(0, 20);
      try {
        await this.premData.fetchPrem4hBatch(premSymbols, { limit: 600 });
        for (const sym of premSymbols) {
          snapshot.prem4hBySymbol[sym] = this.premData.getCachedPrem4h(sym, 700);
        }
        this.repo.appendLog(
          'INFO',
          'PremData',
          `Auto-refreshed 4H premium index cache for ${premSymbols.length} symbol(s) on 4H window.`
        );
      } catch (err) {
        this.repo.appendLog(
          'WARN',
          'PremData',
          `Auto prem_4h refresh failed (FLSH_R2/FLSH_Z25 will use cached bars): ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    return snapshot;
  }

  private getSnapshotPrice(snapshot: UtaClosedBarSnapshot, sym: string): number {
    const b4 = snapshot.bars4hBySymbol[sym];
    if (b4 && b4.length > 0 && b4[b4.length - 1].close > 0) return b4[b4.length - 1].close;
    const b1 = snapshot.bars1dBySymbol[sym];
    if (b1 && b1.length > 0 && b1[b1.length - 1].close > 0) return b1[b1.length - 1].close;
    const livePx = this.marketData.getPrice(sym as TradingSymbol);
    return Number.isFinite(livePx) && livePx > 0 ? livePx : 0;
  }

  private getSnapshotInstrument(
    snapshot: UtaClosedBarSnapshot,
    sym: string,
    refPrice: number
  ): Pick<InstrumentInfo, 'qtyStep' | 'minOrderQty' | 'tickSize' | 'maxLeverage'> {
    const fromSnap = snapshot.instrumentsBySymbol?.[sym];
    if (fromSnap && fromSnap.qtyStep > 0 && fromSnap.tickSize > 0) return fromSnap;
    try {
      const fromMd = this.marketData.getInstrument(sym as TradingSymbol);
      if (fromMd && fromMd.qtyStep > 0 && fromMd.tickSize > 0) {
        return {
          qtyStep: fromMd.qtyStep,
          minOrderQty: fromMd.minOrderQty,
          tickSize: fromMd.tickSize,
          maxLeverage: fromMd.maxLeverage,
        };
      }
    } catch {
      // Fallback below
    }
    return defaultInstrumentForPrice(refPrice);
  }

  private computeIndicatorsForSnapshot4h(
    spec: UtaPortfolioSpec,
    snapshot: UtaClosedBarSnapshot
  ): Snapshot4hIndicators {
    const btc4h = (snapshot.bars4hBySymbol['BTCUSDT'] ?? []).filter((b) => b.close > 0);
    const lastBtcIdx = btc4h.length - 1;
    const btcCloses = btc4h.map((b) => b.close);
    const btcEma100 = computeEma(btcCloses, spec.sleeves.TREND_L.btcEmaPeriod);
    const btcEma200 = computeEma(btcCloses, spec.sleeves.FLSH_R2.btcEmaPeriod);
    const lookback = spec.sleeves.TREND_L.btcEmaRisingLookbackBars;
    const bySymbol: Snapshot4hIndicators['bySymbol'] = {};

    for (const sym of Object.keys(snapshot.bars4hBySymbol)) {
      const bars = (snapshot.bars4hBySymbol[sym] ?? []).filter((b) => b.close > 0 && b.open > 0);
      if (bars.length === 0) continue;
      const lastIdx = bars.length - 1;
      const closes = bars.map((b) => b.close);
      const openTimes = bars.map((b) => b.openTime);
      const premBars = snapshot.prem4hBySymbol[sym] ?? this.premData.getCachedPrem4h(sym, 700);
      const premStats = computeCausalPremStats(
        alignPrem4hSeries(openTimes, premBars),
        openTimes,
        spec.sleeves.FLSH_Z25.premZLookbackBars
      );

      bySymbol[sym] = {
        latestBar: bars[lastIdx],
        ageBars: bars.length,
        ema20: computeEma(closes, 20)[lastIdx] ?? null,
        ema100: computeEma(closes, spec.sleeves.TREND_L.coinEmaPeriod)[lastIdx] ?? null,
        atr20: computeWilderAtr(bars, 20)[lastIdx] ?? null,
        dh34: computeCausalDonchianHigh(bars, spec.sleeves.TREND_L.donchianPeriod)[lastIdx] ?? null,
        qvMed20: computeCausalQvMed20_4h(bars)[lastIdx] ?? null,
        superTrendDir:
          computeSuperTrendWilder(
            bars,
            spec.sleeves.TREND_L.superTrendAtrPeriod,
            spec.sleeves.TREND_L.superTrendMultiplier
          )[lastIdx]?.direction ?? 0,
        premStat: premStats[lastIdx] ?? null,
      };
    }

    return {
      symbols: Object.keys(bySymbol),
      btcClose: lastBtcIdx >= 0 ? btc4h[lastBtcIdx].close : 0,
      btcEma100Curr: lastBtcIdx >= 0 ? (btcEma100[lastBtcIdx] ?? null) : null,
      btcEma100Prev5: lastBtcIdx >= lookback ? (btcEma100[lastBtcIdx - lookback] ?? null) : null,
      btcEma200Curr: lastBtcIdx >= 0 ? (btcEma200[lastBtcIdx] ?? null) : null,
      latestBtc4hOpenMs: lastBtcIdx >= 0 ? btc4h[lastBtcIdx].openTime : null,
      bySymbol,
    };
  }

  private computeIndicatorsForSnapshot1d(
    spec: UtaPortfolioSpec,
    snapshot: UtaClosedBarSnapshot
  ): Snapshot1dIndicators {
    const btc1d = (snapshot.bars1dBySymbol['BTCUSDT'] ?? []).filter((b) => b.close > 0);
    const btcRet24h =
      btc1d.length >= 2 && btc1d[btc1d.length - 2].close > 0
        ? btc1d[btc1d.length - 1].close / btc1d[btc1d.length - 2].close - 1
        : 0;
    const bySymbol: Snapshot1dIndicators['bySymbol'] = {};

    for (const sym of Object.keys(snapshot.bars1dBySymbol)) {
      const bars = (snapshot.bars1dBySymbol[sym] ?? []).filter((b) => b.close > 0 && b.open > 0);
      if (bars.length === 0) continue;
      const lastIdx = bars.length - 1;
      const closes = bars.map((b) => b.close);

      let hi7d: number | null = null;
      if (lastIdx >= 6) {
        let mh = -Infinity;
        for (let j = lastIdx - 6; j <= lastIdx; j += 1) {
          if (bars[j].high > mh) mh = bars[j].high;
        }
        hi7d = Number.isFinite(mh) ? mh : null;
      }

      let prevLo7d: number | null = null;
      if (lastIdx >= 13) {
        let ml = Infinity;
        for (let j = lastIdx - 13; j <= lastIdx - 7; j += 1) {
          if (bars[j].low < ml) ml = bars[j].low;
        }
        prevLo7d = Number.isFinite(ml) ? ml : null;
      }

      let ret14d: number | null = null;
      let std14d: number | null = null;
      if (lastIdx >= 14 && closes[lastIdx - 14] > 0) {
        ret14d = closes[lastIdx] / closes[lastIdx - 14] - 1;
        const rets: number[] = [];
        for (let j = lastIdx - 13; j <= lastIdx; j += 1) {
          if (closes[j - 1] > 0) rets.push(closes[j] / closes[j - 1] - 1);
        }
        if (rets.length > 1) {
          const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
          const variance =
            rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (rets.length - 1);
          std14d = Math.sqrt(variance);
        }
      }

      const latestBar = bars[lastIdx];
      const funding24h = latestBar.funding24h ?? snapshot.funding24hBySymbol?.[sym] ?? 0;

      bySymbol[sym] = {
        latestBar: {
          ...latestBar,
          spreadBps: latestBar.spreadBps ?? snapshot.spreadBpsBySymbol?.[sym] ?? 4.0,
          funding24h,
        },
        prevClose: lastIdx >= 1 ? closes[lastIdx - 1] : null,
        ageDays: bars.length,
        ema20: computeEma(closes, spec.sleeves.IDLS_V3.emaFastPeriod)[lastIdx] ?? null,
        ema50: computeEma(closes, spec.sleeves.IDLS_V3.emaSlowPeriod)[lastIdx] ?? null,
        med7dQv: computeCausalQvMed7_1d(bars)[lastIdx] ?? null,
        hi7d,
        prevLo7d,
        ret14d,
        std14d,
        funding24h,
      };
    }

    return {
      symbols: Object.keys(bySymbol),
      btcRet24h,
      latestBtc1dOpenMs: btc1d.length > 0 ? btc1d[btc1d.length - 1].openTime : null,
      bySymbol,
    };
  }

  // ===========================================================================
  // SHARED CANDIDATE & SIZING HELPERS (reused by both Paper and Live cycles)
  // ===========================================================================

  private compute4hSleeveCandidates(
    spec: UtaPortfolioSpec,
    ind4h: Snapshot4hIndicators,
    sleeveId: 'TREND_L' | 'FLSH_R2' | 'FLSH_Z25'
  ): RankedCandidate[] {
    if (!spec.sleeves[sleeveId].enabled) return [];
    if (sleeveId === 'TREND_L') {
      return evaluateTrendLCandidates({
        config: spec.sleeves.TREND_L,
        idx: 0,
        btcClose: ind4h.btcClose,
        btcEma100Curr: ind4h.btcEma100Curr,
        btcEma100Prev5: ind4h.btcEma100Prev5,
        symbols: ind4h.symbols.map((sym) => {
          const s = ind4h.bySymbol[sym];
          return {
            symbol: sym,
            bar: s.latestBar,
            ageBars: s.ageBars,
            qvMed20: s.qvMed20,
            dh34: s.dh34,
            ema100: s.ema100,
            atr20: s.atr20,
            premStat: s.premStat,
          };
        }),
      });
    }

    const flshSymbols = ind4h.symbols.map((sym) => {
      const s = ind4h.bySymbol[sym];
      return {
        symbol: sym,
        bar: s.latestBar,
        ageBars: s.ageBars,
        qvMed20: s.qvMed20,
        ema20: s.ema20,
        atr20: s.atr20,
        premStat: s.premStat,
      };
    });
    return sleeveId === 'FLSH_R2'
      ? evaluateFlshR2Candidates({
          config: spec.sleeves.FLSH_R2,
          btcClose: ind4h.btcClose,
          btcEma200: ind4h.btcEma200Curr,
          symbols: flshSymbols,
        })
      : evaluateFlshZ25Candidates({
          config: spec.sleeves.FLSH_Z25,
          btcClose: ind4h.btcClose,
          btcEma200: ind4h.btcEma200Curr,
          symbols: flshSymbols,
        });
  }

  private compute1dShortCandidates(
    spec: UtaPortfolioSpec,
    ind1d: Snapshot1dIndicators,
    sleeveId: 'IDLS_V3' | 'PFADE'
  ): ShortSlotCandidate[] {
    if (!spec.sleeves[sleeveId].enabled) return [];
    if (sleeveId === 'IDLS_V3') {
      return evaluateIdlsV3Candidates({
        config: spec.sleeves.IDLS_V3,
        btcRet24h: ind1d.btcRet24h,
        symbols: ind1d.symbols.map((sym) => {
          const s = ind1d.bySymbol[sym];
          return {
            symbol: sym,
            bar: s.latestBar,
            prevClose: s.prevClose,
            ageDays: s.ageDays,
            ema20: s.ema20,
            ema50: s.ema50,
          };
        }),
      });
    }
    return evaluatePfadeCandidates({
      config: spec.sleeves.PFADE,
      btcRet24h: ind1d.btcRet24h,
      symbols: ind1d.symbols.map((sym) => {
        const s = ind1d.bySymbol[sym];
        return {
          symbol: sym,
          bar: s.latestBar,
          prevClose: s.prevClose,
          ageDays: s.ageDays,
          hi7d: s.hi7d,
          prevLo7d: s.prevLo7d,
        };
      }),
    });
  }

  private computeXs14dPlan(
    spec: UtaPortfolioSpec,
    ind1d: Snapshot1dIndicators,
    totalEquity: number
  ): Xs14dRebalancePlan {
    return evaluateXs14dRebalance({
      config: spec.sleeves.XS_14D,
      sleeveNotionalUsdt: totalEquity * spec.sleeves.XS_14D.weight,
      totalPortfolioEquityUsdt: totalEquity,
      shortCapConfig: spec.altcoinShortCapacityCap,
      symbols: ind1d.symbols.map((sym) => {
        const s = ind1d.bySymbol[sym];
        return {
          symbol: sym,
          ageDays: s.ageDays,
          med7dQv: s.med7dQv,
          ret14d: s.ret14d,
          std14d: s.std14d,
          funding24h: s.funding24h,
        };
      }),
    });
  }

  private size4hPyramidUnit(
    spec: UtaPortfolioSpec,
    sleeveId: 'TREND_L' | 'FLSH_R2' | 'FLSH_Z25',
    totalEquity: number,
    symbol: string,
    entryPrice: number,
    atr20: number,
    unitIndex: 1 | 2 | 3 | 4,
    snapshot: UtaClosedBarSnapshot,
    existingSlotMarginUsdt?: number
  ): PyramidUnitSizingResult {
    const cfg = spec.sleeves[sleeveId];
    const isTrendL = sleeveId === 'TREND_L';
    return computePyramidUnitSize({
      sleeveEquityUsdt: totalEquity * cfg.weight,
      entryPrice,
      atr20,
      slAtrMult: cfg.slAtrMult,
      slMinPct: cfg.slMinPct,
      slMaxPct: cfg.slMaxPct,
      unitIndex,
      unitRiskPct: cfg.pyramidUnitRiskPcts[unitIndex - 1],
      tierLeverage: resolveUtaTierLeverage(
        symbol,
        cfg.leverageTierPrimary,
        cfg.leverageTierSecondary
      ),
      marginMode: isTrendL ? 'ISOLATED' : 'CROSS',
      isolatedMarginCapPct: isTrendL ? spec.sleeves.TREND_L.isolatedMarginCapPct : undefined,
      existingSlotMarginUsdt,
      mmr: isTrendL ? spec.sleeves.TREND_L.mmr : 0.005,
      probeMmrBufferMult: isTrendL ? spec.sleeves.TREND_L.probeMmrBufferMult : undefined,
      instrument: this.getSnapshotInstrument(snapshot, symbol, entryPrice),
    });
  }

  /**
   * Executes an isolated Paper evaluation across ALL 7 sleeves:
   * - 4H closed-bar cycle: TREND_L (4u pyramid + 1.2x probe MMR buffer + 12% isolated cap),
   *   FLSH_R2, FLSH_Z25 (using cached `prem_4h`).
   * - 1D 00:00 UTC cycle: IDLS_V3, PFADE, XS_14D (strictly every 3 UTC days), and SPOT_BTC.
   * Never touches live ApexSleeve accounts.
   */
  public runPaperEvaluationSnapshot(opts?: UtaPaperEvaluationOptions): UtaPortfolioStateResponse {
    const stored = this.repo.getOrCreateConfig();
    const spec = stored.spec;
    if (isRemoteBybitMode(spec.mode)) {
      throw new Error(
        `Paper evaluation refused while Engine Mode is ${spec.mode}: running paper simulation would overwrite tracked positions and bar cursors.`
      );
    }
    const now = opts?.nowMs ?? opts?.snapshot?.nowMs ?? Date.now();
    const dateUtc = new Date(now).toISOString().slice(0, 10);
    const snapshot = opts?.snapshot ?? this.buildClosedBarSnapshotFromMarketData(now);

    const ind4h = this.computeIndicatorsForSnapshot4h(spec, snapshot);
    const ind1d = this.computeIndicatorsForSnapshot1d(spec, snapshot);

    const run4hCycle =
      opts?.force4h === true ||
      (ind4h.latestBtc4hOpenMs !== null && ind4h.latestBtc4hOpenMs !== stored.last4hClosedBarMs) ||
      stored.lastEvaluatedAt === null;

    const run1dCycle =
      opts?.force1d === true ||
      (ind1d.latestBtc1dOpenMs !== null && ind1d.latestBtc1dOpenMs !== stored.last1dClosedBarMs) ||
      stored.lastRebalanceDateUtc !== dateUtc;

    const positions: UtaPortfolioPosition[] = this.repo.listPositions().map((p) => ({ ...p }));
    let usdtCash = stored.paperUsdtCashUsdt;
    let spotBtcQty = stored.paperSpotBtcQty;
    let dailyTurnoverUsdt = 0;
    let xsCounter = stored.xsRebalanceDayCounter;

    const computeEquity = (): number => {
      const btcPx = Math.max(1, this.getSnapshotPrice(snapshot, 'BTCUSDT'));
      let unreal = 0;
      for (const p of positions) {
        if (p.sleeveId === 'SPOT_BTC') continue;
        const px = this.getSnapshotPrice(snapshot, p.symbol) || p.markPrice || p.entryPrice;
        unreal += p.side === 'LONG' ? (px - p.entryPrice) * p.qty : (p.entryPrice - px) * p.qty;
      }
      return Math.max(1, usdtCash + spotBtcQty * btcPx + unreal);
    };

    const closePaperPosition = (idx: number, exitPrice: number, reason: string): void => {
      const pos = positions[idx];
      const rawPnl =
        pos.side === 'LONG'
          ? (exitPrice - pos.entryPrice) * pos.qty
          : (pos.entryPrice - exitPrice) * pos.qty;
      const grossPnl =
        reason === 'ISO_LIQ' && pos.marginMode === 'ISOLATED'
          ? Math.max(-pos.marginUsdt, rawPnl)
          : rawPnl;
      const exitNotional = Math.abs(pos.qty * exitPrice);
      const exitFee = exitNotional * PAPER_TRADE_FEE_RATE;
      const netPnl = grossPnl - exitFee;
      usdtCash += netPnl;
      positions.splice(idx, 1);
      this.repo.recordTrade({
        mode: spec.mode,
        sleeveId: pos.sleeveId,
        symbol: pos.symbol,
        side: pos.side,
        qty: pos.qty,
        entryPrice: pos.entryPrice,
        exitPrice,
        stopLoss: pos.stopLoss,
        takeProfit: pos.takeProfit,
        grossPnl,
        fees: exitFee,
        netPnl,
        exitReason: reason,
        openedAt: pos.openedAt,
        closedAt: now,
      });
      this.repo.appendLog(
        'INFO',
        'PaperExit',
        `${pos.sleeveId} closed ${pos.side} ${pos.symbol} (${pos.units}u) @ ${exitPrice.toPrecision(6)} reason=${reason} pnl=$${grossPnl.toFixed(2)}`
      );
      this.repo.recordAction({
        timestamp: now,
        mode: spec.mode,
        sleeveId: pos.sleeveId,
        timeframe: pos.sleeveId === 'IDLS_V3' || pos.sleeveId === 'PFADE' || pos.sleeveId === 'XS_14D' ? '1D' : '4H',
        category: 'EXIT',
        actionType: reason,
        outcome: 'EXECUTED',
        symbol: pos.symbol,
        side: pos.side,
        summary: `[PAPER] ${pos.sleeveId} closed ${pos.side} ${pos.symbol} (${pos.units}u) @ ${exitPrice.toPrecision(6)} · ${reason} · PnL ${grossPnl >= 0 ? '+' : ''}$${grossPnl.toFixed(2)}`,
        details: { units: pos.units, exitPrice, grossPnl: Number(grossPnl.toFixed(2)), reason },
      });
    };

    // 1. Stop-first intrabar SL / TP / ISO_LIQ checks on open positions
    for (let i = positions.length - 1; i >= 0; i -= 1) {
      const pos = positions[i];
      if (pos.sleeveId === 'SPOT_BTC' || pos.sleeveId === 'XS_14D') continue;
      const bar =
        pos.sleeveId === 'IDLS_V3' || pos.sleeveId === 'PFADE'
          ? ind1d.bySymbol[pos.symbol]?.latestBar
          : ind4h.bySymbol[pos.symbol]?.latestBar;
      if (!bar || bar.open <= 0 || bar.close <= 0) continue;

      const intrabar = resolveIntrabarExitStopFirst({
        side: pos.side,
        barOpen: bar.open,
        barHigh: bar.high,
        barLow: bar.low,
        stopLoss: pos.stopLoss,
        takeProfit: pos.takeProfit,
        isolatedLiqPrice: pos.isolatedLiqPrice ?? null,
      });
      if (intrabar.triggered && intrabar.fillPrice !== null && intrabar.exitReason) {
        closePaperPosition(i, intrabar.fillPrice, intrabar.exitReason);
      }
    }

    // 2. 4H closed-bar cycle: TREND_L, FLSH_R2, FLSH_Z25
    if (run4hCycle && ind4h.symbols.length > 0) {
      for (let i = positions.length - 1; i >= 0; i -= 1) {
        const pos = positions[i];
        if (
          pos.sleeveId !== 'TREND_L' &&
          pos.sleeveId !== 'FLSH_R2' &&
          pos.sleeveId !== 'FLSH_Z25'
        ) {
          continue;
        }
        const info = ind4h.bySymbol[pos.symbol];
        if (!info) continue;

        const exitDec = evaluate4hSleeveExit({
          sleeveId: pos.sleeveId,
          spec,
          close: info.latestBar.close,
          ema20: info.ema20,
          superTrendDir: info.superTrendDir,
          premAvg6: info.premStat?.premAvg6 ?? null,
          premZ540: info.premStat?.premZ540 ?? null,
        });
        if (exitDec.shouldExit) {
          closePaperPosition(i, info.latestBar.close, exitDec.reason ?? 'SIGNAL_EXIT');
          continue;
        }

        const sleeveCfg = spec.sleeves[pos.sleeveId];
        if (
          info.atr20 !== null &&
          shouldTriggerPyramidAdd({
            currentUnits: pos.units,
            lastAddPrice: pos.lastAddPrice ?? pos.entryPrice,
            currentClose: info.latestBar.close,
            atr20: info.atr20,
            addAtrStep: sleeveCfg.pyramidAddAtrStep,
          })
        ) {
          const nextUnit = (pos.units + 1) as 2 | 3 | 4;
          const sizing = this.size4hPyramidUnit(
            spec,
            pos.sleeveId,
            computeEquity(),
            pos.symbol,
            info.latestBar.close,
            info.atr20,
            nextUnit,
            snapshot,
            pos.marginUsdt
          );
          if (!sizing.rejectedReason && sizing.qty > 0) {
            const totalQty = pos.qty + sizing.qty;
            pos.entryPrice =
              (pos.entryPrice * pos.qty + info.latestBar.close * sizing.qty) / totalQty;
            pos.qty = totalQty;
            pos.units = nextUnit;
            pos.lastAddPrice = info.latestBar.close;
            pos.stopLoss = Math.max(pos.stopLoss ?? 0, sizing.stopLoss);
            pos.marginUsdt = Number((pos.marginUsdt + sizing.marginUsdt).toFixed(2));
            const blendedLev =
              pos.marginUsdt > 0
                ? Math.max(1, (pos.qty * pos.entryPrice) / pos.marginUsdt)
                : sizing.positionLeverage;
            pos.effectiveLeverage = Number(blendedLev.toFixed(4));
            if (pos.sleeveId === 'TREND_L') {
              pos.isolatedLiqPrice = computeIsolatedLongLiqPrice(
                pos.entryPrice,
                blendedLev,
                spec.sleeves.TREND_L.mmr
              );
            }
            usdtCash -= sizing.notionalUsdt * PAPER_TRADE_FEE_RATE;
            this.repo.recordAction({
              timestamp: now,
              mode: spec.mode,
              sleeveId: pos.sleeveId,
              timeframe: '4H',
              category: 'PYRAMID_ADD',
              actionType: `PYRAMID_UNIT_${nextUnit}`,
              outcome: 'EXECUTED',
              symbol: pos.symbol,
              side: 'LONG',
              summary: `[PAPER] ${pos.sleeveId} pyramid add u${nextUnit} on ${pos.symbol} @ ${info.latestBar.close.toPrecision(6)} (+$${sizing.notionalUsdt.toFixed(0)}, SL ${pos.stopLoss?.toPrecision(6) ?? 'n/a'})`,
              details: { unit: nextUnit, price: info.latestBar.close, addNotionalUsdt: sizing.notionalUsdt, stopLoss: pos.stopLoss },
            });
          }
        }
      }

      const eq4h = computeEquity();
      const scan4hCoins: UtaScannedCoinItem[] = [];
      let entries4h = 0;
      for (const sleeveId of FOUR_H_LONG_SLEEVES) {
        const cfg = spec.sleeves[sleeveId];
        if (!cfg.enabled) continue;
        const openSyms = new Set(
          positions.filter((p) => p.sleeveId === sleeveId).map((p) => p.symbol)
        );
        const free = cfg.maxSlots - openSyms.size;
        const cands = this.compute4hSleeveCandidates(spec, ind4h, sleeveId);

        const isTrendL = sleeveId === 'TREND_L';
        let opened = 0;
        for (let rankIdx = 0; rankIdx < cands.length; rankIdx += 1) {
          const c = cands[rankIdx];
          if (openSyms.has(c.symbol)) {
            scan4hCoins.push({
              symbol: c.symbol,
              sleeveId,
              rank: rankIdx + 1,
              price: c.close,
              decision: 'ALREADY_OPEN',
              reason: `${sleeveId} already holding ${c.symbol}`,
            });
            continue;
          }
          if (opened >= free) {
            scan4hCoins.push({
              symbol: c.symbol,
              sleeveId,
              rank: rankIdx + 1,
              price: c.close,
              decision: 'SLOTS_FULL',
              reason: `${sleeveId} maxSlots (${cfg.maxSlots}) occupied`,
            });
            continue;
          }
          const sizing = this.size4hPyramidUnit(
            spec,
            sleeveId,
            eq4h,
            c.symbol,
            c.close,
            c.atr20,
            1,
            snapshot
          );
          if (sizing.rejectedReason || sizing.qty <= 0) {
            scan4hCoins.push({
              symbol: c.symbol,
              sleeveId,
              rank: rankIdx + 1,
              price: c.close,
              decision: 'SKIPPED_SIZING',
              reason: sizing.rejectedReason ?? 'Qty below minimum',
            });
            continue;
          }
          usdtCash -= sizing.notionalUsdt * PAPER_TRADE_FEE_RATE;
          positions.push(
            createPositionRecord({
              id: `uta-${sleeveId.toLowerCase()}-${c.symbol}-${now}`,
              sleeveId,
              symbol: c.symbol,
              side: 'LONG',
              marginMode: isTrendL ? 'ISOLATED' : 'CROSS',
              qty: sizing.qty,
              price: c.close,
              stopLoss: sizing.stopLoss,
              takeProfit: null,
              isolatedLiqPrice: isTrendL
                ? computeIsolatedLongLiqPrice(c.close, sizing.positionLeverage, spec.sleeves.TREND_L.mmr)
                : null,
              notionalUsdt: sizing.notionalUsdt,
              marginUsdt: sizing.marginUsdt,
              effectiveLeverage: sizing.positionLeverage,
              now,
              dateUtc,
            })
          );
          openSyms.add(c.symbol);
          opened += 1;
          entries4h += 1;
          scan4hCoins.push({
            symbol: c.symbol,
            sleeveId,
            rank: rankIdx + 1,
            price: c.close,
            decision: 'ENTERED',
            reason: `Opened ${sleeveId} LONG u1 @ ${c.close.toPrecision(6)} ($${sizing.notionalUsdt.toFixed(0)})`,
          });
          this.repo.recordAction({
            timestamp: now,
            mode: spec.mode,
            sleeveId,
            timeframe: '4H',
            category: 'ENTRY',
            actionType: 'OPEN_LONG_U1',
            outcome: 'EXECUTED',
            symbol: c.symbol,
            side: 'LONG',
            summary: `[PAPER] ${sleeveId} opened LONG ${c.symbol} u1 @ ${c.close.toPrecision(6)} ($${sizing.notionalUsdt.toFixed(0)}, ${sizing.positionLeverage.toFixed(1)}x, SL ${sizing.stopLoss.toPrecision(6)})`,
            details: { qty: sizing.qty, notionalUsdt: sizing.notionalUsdt, leverage: sizing.positionLeverage, stopLoss: sizing.stopLoss },
          });
        }
      }

      const fallback4hCoins: UtaScannedCoinItem[] =
        scan4hCoins.length > 0
          ? scan4hCoins
          : ind4h.symbols.slice(0, 20).map((sym, idx) => ({
              symbol: sym,
              rank: idx + 1,
              price: ind4h.bySymbol[sym]?.latestBar.close ?? null,
              metricLabel:
                ind4h.bySymbol[sym]?.premStat?.premAvg6 !== undefined &&
                ind4h.bySymbol[sym]?.premStat?.premAvg6 !== null
                  ? `prem ${(ind4h.bySymbol[sym]!.premStat!.premAvg6! * 100).toFixed(2)}%`
                  : null,
              turnoverUsdt: ind4h.bySymbol[sym]?.qvMed20 ?? null,
              decision: 'NO_SIGNAL',
              reason: 'Scanned on 4H bar close — no entry criteria triggered',
            }));

      this.repo.recordAction({
        timestamp: now,
        mode: spec.mode,
        sleeveId: 'PORTFOLIO',
        timeframe: '4H',
        category: 'SCAN',
        actionType: 'CYCLE_4H_SCAN',
        outcome: entries4h > 0 ? 'EXECUTED' : 'SCANNED',
        summary: `[PAPER] 4H scan across ${ind4h.symbols.length} coin(s) (TREND_L / FLSH_R2 / FLSH_Z25) -> ${scan4hCoins.length} candidate(s), ${entries4h} entry(ies)`,
        scannedCount: ind4h.symbols.length,
        passedCount: entries4h,
        symbolsScanned: ind4h.symbols,
        scannedCoins: fallback4hCoins,
        details: {
          btcClose: ind4h.btcClose,
          btcEma100: ind4h.btcEma100Curr,
          btcEma200: ind4h.btcEma200Curr,
        },
      });
    }

    // 3. 1D 00:00 UTC cycle: funding/time-stops, SPOT_BTC, IDLS_V3, PFADE, XS_14D
    let dailyCosts = { rebalanceFeeUsdt: 0, borrowedUsdt: 0, dailyBorrowInterestUsdt: 0 };

    if (run1dCycle) {
      for (let i = positions.length - 1; i >= 0; i -= 1) {
        const pos = positions[i];
        if (pos.sleeveId === 'IDLS_V3' || pos.sleeveId === 'PFADE') {
          const px = this.getSnapshotPrice(snapshot, pos.symbol) || pos.markPrice || pos.entryPrice;
          const fund24h =
            ind1d.bySymbol[pos.symbol]?.funding24h ?? snapshot.funding24hBySymbol?.[pos.symbol] ?? 0;
          const notional = pos.qty * px;
          const fundingCash = notional * fund24h;
          pos.cumulativeFundingUsdt = Number((pos.cumulativeFundingUsdt + fundingCash).toFixed(4));
          usdtCash += fundingCash;
          pos.holdDays = (pos.holdDays ?? 0) + 1;

          const overrideBleedPct = snapshot.fundingBleedPctOverrideBySymbol?.[pos.symbol];
          const bleedPct =
            overrideBleedPct !== undefined
              ? overrideBleedPct
              : notional > 0
                ? (pos.cumulativeFundingUsdt / notional) * 100
                : 0;
          const cfg = spec.sleeves[pos.sleeveId];
          const exitCheck = evaluateDailyShortForceExit({
            holdDays: pos.holdDays,
            maxHoldDays: cfg.maxHoldDays,
            funding24h: fund24h,
            forceExitFunding24hRate: cfg.forceExitFunding24hRate,
            cumulativeFundingBleedPct: bleedPct,
            live1hFundingBleedExitPct: cfg.live1hFundingBleedExitPct,
          });
          if (exitCheck.shouldExit && px > 0) {
            closePaperPosition(i, px, exitCheck.reason ?? 'FORCE_EXIT');
          }
        } else if (pos.sleeveId === 'XS_14D') {
          const px = this.getSnapshotPrice(snapshot, pos.symbol) || pos.markPrice || pos.entryPrice;
          const fund24h =
            ind1d.bySymbol[pos.symbol]?.funding24h ?? snapshot.funding24hBySymbol?.[pos.symbol] ?? 0;
          const fundingCash =
            (pos.side === 'LONG' ? -1 : 1) * pos.qty * px * fund24h;
          pos.cumulativeFundingUsdt = Number((pos.cumulativeFundingUsdt + fundingCash).toFixed(4));
          usdtCash += fundingCash;
          pos.holdDays = (pos.holdDays ?? 0) + 1;
        }
      }

      const eq1d = computeEquity();

      // SPOT_BTC collateral sleeve
      const btcPx = Math.max(1, this.getSnapshotPrice(snapshot, 'BTCUSDT'));
      for (let i = positions.length - 1; i >= 0; i -= 1) {
        if (positions[i].sleeveId === 'SPOT_BTC') positions.splice(i, 1);
      }
      if (spec.sleeves.SPOT_BTC.enabled) {
        const targetSpotVal = eq1d * spec.sleeves.SPOT_BTC.weight;
        const delta = targetSpotVal - spotBtcQty * btcPx;
        if (Math.abs(delta) > 5) {
          spotBtcQty = Math.max(0, targetSpotVal / btcPx);
          usdtCash -= delta;
          dailyTurnoverUsdt += Math.abs(delta);
          this.repo.recordAction({
            timestamp: now,
            mode: spec.mode,
            sleeveId: 'SPOT_BTC',
            timeframe: '1D',
            category: 'REBALANCE',
            actionType: delta > 0 ? 'SPOT_BTC_BUY' : 'SPOT_BTC_SELL',
            outcome: 'EXECUTED',
            symbol: 'BTCUSDT',
            side: delta > 0 ? 'LONG' : 'SHORT',
            summary: `[PAPER] SPOT_BTC ${delta > 0 ? 'bought' : 'sold'} $${Math.abs(delta).toFixed(2)} @ $${btcPx.toFixed(0)} (target ${(spec.sleeves.SPOT_BTC.weight * 100).toFixed(0)}%, holding ${spotBtcQty.toFixed(5)} BTC)`,
            details: { deltaUsdt: Number(delta.toFixed(2)), targetSpotVal: Number(targetSpotVal.toFixed(2)), spotBtcQty },
          });
        }
        positions.push(
          createPositionRecord({
            id: 'uta-spot-btc',
            sleeveId: 'SPOT_BTC',
            symbol: 'BTCUSDT',
            side: 'LONG',
            marginMode: 'SPOT',
            qty: Number(spotBtcQty.toFixed(6)),
            price: btcPx,
            stopLoss: null,
            takeProfit: null,
            notionalUsdt: spotBtcQty * btcPx,
            marginUsdt: spotBtcQty * btcPx,
            effectiveLeverage: spec.sleeves.SPOT_BTC.weight,
            now,
            dateUtc,
          })
        );
      } else if (spotBtcQty > 0) {
        const sellVal = spotBtcQty * btcPx;
        usdtCash += sellVal;
        dailyTurnoverUsdt += sellVal;
        spotBtcQty = 0;
        this.repo.recordAction({
          timestamp: now,
          mode: spec.mode,
          sleeveId: 'SPOT_BTC',
          timeframe: '1D',
          category: 'REBALANCE',
          actionType: 'SPOT_BTC_UNWIND',
          outcome: 'EXECUTED',
          symbol: 'BTCUSDT',
          side: 'SHORT',
          summary: `[PAPER] SPOT_BTC disabled — unwound $${sellVal.toFixed(2)} spot BTC collateral`,
        });
      }

      // IDLS_V3 & PFADE daily short entries
      if (ind1d.symbols.length > 0) {
        const scan1dCoins: UtaScannedCoinItem[] = [];
        let entries1d = 0;
        for (const sleeveId of DAILY_SHORT_SLEEVES) {
          const cfg = spec.sleeves[sleeveId];
          if (!cfg.enabled) continue;
          const openSyms = new Set(
            positions.filter((p) => p.sleeveId === sleeveId).map((p) => p.symbol)
          );
          const free = cfg.maxSlots - openSyms.size;
          const cands = this.compute1dShortCandidates(spec, ind1d, sleeveId);

          const sleeveBudget = eq1d * cfg.weight;
          let opened = 0;
          for (let rankIdx = 0; rankIdx < cands.length; rankIdx += 1) {
            const c = cands[rankIdx];
            if (openSyms.has(c.symbol) || c.close <= 0) {
              scan1dCoins.push({
                symbol: c.symbol,
                sleeveId,
                rank: rankIdx + 1,
                price: c.close,
                decision: 'ALREADY_OPEN',
                reason: `${sleeveId} already short ${c.symbol}`,
              });
              continue;
            }
            if (opened >= free) {
              scan1dCoins.push({
                symbol: c.symbol,
                sleeveId,
                rank: rankIdx + 1,
                price: c.close,
                decision: 'SLOTS_FULL',
                reason: `${sleeveId} maxSlots (${cfg.maxSlots}) full`,
              });
              continue;
            }
            const capRes = applyAltcoinShortCapacityCap({
              symbol: c.symbol,
              desiredNotionalUsdt: sleeveBudget * (cfg.slotWeightPct / 100),
              totalPortfolioEquityUsdt: eq1d,
              capConfig: spec.altcoinShortCapacityCap,
            });
            const inst = this.getSnapshotInstrument(snapshot, c.symbol, c.close);
            const qty = floorToQtyStep(capRes.notionalUsdt / c.close, inst.qtyStep);
            if (qty < inst.minOrderQty) continue;
            const notional = qty * c.close;
            usdtCash -= notional * PAPER_TRADE_FEE_RATE;
            const slPx = roundToTickSize(c.close * (1 + cfg.slPct / 100), inst.tickSize);
            const tpPx = roundToTickSize(c.close * (1 - cfg.tpPct / 100), inst.tickSize);
            positions.push(
              createPositionRecord({
                id: `uta-${sleeveId.toLowerCase()}-${c.symbol}-${now}`,
                sleeveId,
                symbol: c.symbol,
                side: 'SHORT',
                marginMode: 'CROSS',
                qty,
                price: c.close,
                stopLoss: slPx,
                takeProfit: tpPx,
                notionalUsdt: notional,
                marginUsdt: notional / 5,
                effectiveLeverage: notional / Math.max(1, sleeveBudget),
                now,
                dateUtc,
              })
            );
            openSyms.add(c.symbol);
            opened += 1;
            entries1d += 1;
            scan1dCoins.push({
              symbol: c.symbol,
              sleeveId,
              rank: rankIdx + 1,
              price: c.close,
              decision: 'ENTERED',
              reason: `Opened ${sleeveId} SHORT @ ${c.close.toPrecision(6)} ($${notional.toFixed(0)})`,
            });
            this.repo.recordAction({
              timestamp: now,
              mode: spec.mode,
              sleeveId,
              timeframe: '1D',
              category: 'ENTRY',
              actionType: 'OPEN_SHORT',
              outcome: 'EXECUTED',
              symbol: c.symbol,
              side: 'SHORT',
              summary: `[PAPER] ${sleeveId} opened SHORT ${c.symbol} @ ${c.close.toPrecision(6)} ($${notional.toFixed(0)}, SL ${slPx}, TP ${tpPx})`,
              details: { qty, notionalUsdt: notional, stopLoss: slPx, takeProfit: tpPx },
            });
          }
        }

        // XS_14D cross-sectional L/S strictly every 3 UTC days
        if (
          spec.sleeves.XS_14D.enabled &&
          isXs14dRebalanceDay(xsCounter, spec.sleeves.XS_14D.rebalanceEveryDays)
        ) {
          for (let i = positions.length - 1; i >= 0; i -= 1) {
            if (positions[i].sleeveId === 'XS_14D') {
              const px =
                this.getSnapshotPrice(snapshot, positions[i].symbol) ||
                positions[i].markPrice ||
                positions[i].entryPrice;
              closePaperPosition(i, px, 'XS_3D_REBALANCE');
            }
          }

          const plan = this.computeXs14dPlan(spec, ind1d, eq1d);
          const xsCoins: UtaScannedCoinItem[] = [];
          const openPaperXsLegs = (
            legs: Array<{ symbol: string; targetNotionalUsdt: number }>,
            side: 'LONG' | 'SHORT'
          ): void => {
            for (let i = 0; i < legs.length; i += 1) {
              const leg = legs[i];
              const px = this.getSnapshotPrice(snapshot, leg.symbol);
              if (px <= 0 || leg.targetNotionalUsdt <= 0) continue;
              const inst = this.getSnapshotInstrument(snapshot, leg.symbol, px);
              const qty = floorToQtyStep(leg.targetNotionalUsdt / px, inst.qtyStep);
              if (qty < inst.minOrderQty) continue;
              const notional = qty * px;
              usdtCash -= notional * PAPER_TRADE_FEE_RATE;
              positions.push(
                createPositionRecord({
                  id: `uta-xs-${side === 'LONG' ? 'L' : 'S'}-${leg.symbol}-${now}`,
                  sleeveId: 'XS_14D',
                  symbol: leg.symbol,
                  side,
                  marginMode: 'CROSS',
                  qty,
                  price: px,
                  stopLoss: null,
                  takeProfit: null,
                  notionalUsdt: notional,
                  marginUsdt: notional / 5,
                  effectiveLeverage: 1,
                  now,
                  dateUtc,
                })
              );
              xsCoins.push({
                symbol: leg.symbol,
                sleeveId: 'XS_14D',
                rank: i + 1,
                price: px,
                decision: side === 'LONG' ? 'ENTERED_LONG' : 'ENTERED_SHORT',
                reason: `XS_14D ${side} leg $${notional.toFixed(0)}`,
              });
            }
          };
          openPaperXsLegs(plan.longs, 'LONG');
          openPaperXsLegs(plan.shorts, 'SHORT');
          if (xsCoins.length > 0) {
            this.repo.recordAction({
              timestamp: now,
              mode: spec.mode,
              sleeveId: 'XS_14D',
              timeframe: '1D',
              category: 'REBALANCE',
              actionType: 'XS_14D_3D_REBALANCE',
              outcome: 'EXECUTED',
              summary: `[PAPER] XS_14D 3-day rebalance: ${plan.longs.length} LONG (${plan.longs.map((l) => l.symbol).join(', ')}) / ${plan.shorts.length} SHORT (${plan.shorts.map((s) => s.symbol).join(', ')})`,
              scannedCount: ind1d.symbols.length,
              passedCount: xsCoins.length,
              symbolsScanned: xsCoins.map((c) => c.symbol),
              scannedCoins: xsCoins,
            });
          }
        }

        const fallback1dCoins: UtaScannedCoinItem[] =
          scan1dCoins.length > 0
            ? scan1dCoins
            : ind1d.symbols.slice(0, 25).map((sym, idx) => {
                const entry = ind1d.bySymbol[sym];
                const ret1d =
                  entry && entry.prevClose && entry.prevClose > 0
                    ? entry.latestBar.close / entry.prevClose - 1
                    : null;
                return {
                  symbol: sym,
                  rank: idx + 1,
                  price: entry?.latestBar.close ?? null,
                  metricLabel: ret1d !== null ? `ret1d ${(ret1d * 100).toFixed(2)}%` : null,
                  turnoverUsdt: entry?.med7dQv ?? null,
                  decision: 'NO_SIGNAL',
                  reason: 'Scanned on 1D 00:00 UTC cycle — no short trigger fired',
                };
              });

        this.repo.recordAction({
          timestamp: now,
          mode: spec.mode,
          sleeveId: 'PORTFOLIO',
          timeframe: '1D',
          category: 'SCAN',
          actionType: 'CYCLE_1D_SCAN',
          outcome: entries1d > 0 ? 'EXECUTED' : 'SCANNED',
          summary: `[PAPER] 1D 00:00 UTC scan across ${ind1d.symbols.length} coin(s) (IDLS_V3 / PFADE / XS_14D / SPOT_BTC) -> BTC 24h ${(ind1d.btcRet24h * 100).toFixed(2)}%, ${entries1d} short entry(ies)`,
          scannedCount: ind1d.symbols.length,
          passedCount: entries1d,
          symbolsScanned: ind1d.symbols,
          scannedCoins: fallback1dCoins,
          details: { btcRet24hPct: Number((ind1d.btcRet24h * 100).toFixed(2)), dateUtc },
        });
      }

      xsCounter += 1;

      dailyCosts = computeDailyRebalanceAndBorrowCosts({
        rebalanceTurnoverUsdt: dailyTurnoverUsdt,
        rebalanceFeeBps: spec.rebalanceFeeBps,
        usdtCashBalance: usdtCash,
        usdtBorrowAprPct: spec.usdtBorrowAprPct,
      });
      usdtCash -= dailyCosts.rebalanceFeeUsdt + dailyCosts.dailyBorrowInterestUsdt;
    }

    // Mark-to-market every surviving position
    for (const pos of positions) {
      const mark = this.getSnapshotPrice(snapshot, pos.symbol) || pos.markPrice || pos.entryPrice;
      pos.markPrice = mark;
      pos.notionalUsdt = Number((pos.qty * mark).toFixed(2));
      pos.unrealizedPnlUsdt =
        pos.sleeveId === 'SPOT_BTC'
          ? 0
          : Number(
              ((pos.side === 'LONG' ? mark - pos.entryPrice : pos.entryPrice - mark) * pos.qty).toFixed(2)
            );
    }

    const updatedEquity = Number(computeEquity().toFixed(2));
    this.repo.replacePositions(positions);
    this.repo.saveConfig(spec, {
      paperEquityUsdt: updatedEquity,
      paperUsdtCashUsdt: Number(usdtCash.toFixed(2)),
      paperSpotBtcQty: Number(spotBtcQty.toFixed(6)),
      lastEvaluatedAt: now,
      lastRebalanceDateUtc: run1dCycle ? dateUtc : stored.lastRebalanceDateUtc,
      last4hClosedBarMs:
        run4hCycle && ind4h.latestBtc4hOpenMs !== null
          ? ind4h.latestBtc4hOpenMs
          : stored.last4hClosedBarMs,
      last1dClosedBarMs:
        run1dCycle && ind1d.latestBtc1dOpenMs !== null
          ? ind1d.latestBtc1dOpenMs
          : stored.last1dClosedBarMs,
      xsRebalanceDayCounter: xsCounter,
    });

    const activeSleeves = Array.from(new Set(positions.map((p) => p.sleeveId))).join(',') || 'none';
    this.repo.appendLog(
      'INFO',
      'PaperEval',
      `Evaluated ${dateUtc} UTC (4h=${String(run4hCycle)}, 1d=${String(run1dCycle)}): equity=$${updatedEquity.toFixed(2)}, positions=${positions.length} [${activeSleeves}], rebalFee=$${dailyCosts.rebalanceFeeUsdt.toFixed(2)}, borrowInt=$${dailyCosts.dailyBorrowInterestUsdt.toFixed(2)}`
    );

    return this.getState();
  }

  /**
   * Executes one LIVE cycle on the dedicated Bybit subaccount:
   * - Initializes One-Way position mode once per connection
   * - Reconciles tracked positions against live Bybit positions (safe for multi-sleeve symbols)
   * - Guards against One-Way mode opposite-side / ISOLATED-vs-CROSS symbol collisions
   * - Monitors live 1h funding bleed (<= -2.0%) on IDLS_V3 & PFADE shorts
   * - Executes causal 4H & 1D entries/exits/adds with positionLeverage, Mark SL / Limit TP,
   *   and altcoin short capacity cap
   */
  public async runLiveExecutionCycle(opts?: UtaPaperEvaluationOptions): Promise<UtaLiveCycleResult> {
    const stored = this.repo.getOrCreateConfig();
    const spec = stored.spec;
    if (!isRemoteBybitMode(spec.mode) || !spec.enabled) {
      throw new Error('UTA execution cycle refused: engine is not enabled in DEMO, TESTNET, or LIVE mode.');
    }

    const client = this.ensureDedicatedBybitClient();
    const now = opts?.nowMs ?? opts?.snapshot?.nowMs ?? Date.now();
    const dateUtc = new Date(now).toISOString().slice(0, 10);
    const current4hOpenMs = alignTo4hUtcOpen(now);
    const latestClosed4hOpenMs = current4hOpenMs - FOUR_HOURS_MS;
    const needs4hBackfill =
      opts?.force4h === true || stored.last4hClosedBarMs !== latestClosed4hOpenMs;
    const current1dOpenMs = Math.floor(now / ONE_DAY_MS) * ONE_DAY_MS;
    const latestClosed1dOpenMs = current1dOpenMs - ONE_DAY_MS;
    const needs1dBackfill =
      opts?.force1d === true || stored.last1dClosedBarMs !== latestClosed1dOpenMs;
    const snapshot =
      opts?.snapshot ??
      (await this.buildLiveClosedBarSnapshot(now, spec, {
        current4hOpenMs,
        needs4hBackfill,
        current1dOpenMs,
        needs1dBackfill,
      }));
    const errors: string[] = [];
    let ordersPlaced = 0;

    const recordOrderFailure = async (step: string, err: unknown): Promise<void> => {
      const full = `${step}: ${err instanceof Error ? err.message : String(err)}`;
      errors.push(full);
      this.repo.appendLog('ERROR', 'LiveExec', full);
      await this.alertService.sendAlert('RISK', 'UTA LIVE Order Failure', full);
    };

    if (!this.liveOneWayInitialized) {
      try {
        await client.setPositionModeOneWay();
      } catch {
        // Non-fatal: Bybit returns non-zero when account is already in One-Way mode
      }
      this.liveOneWayInitialized = true;
    }

    let wallet: BybitWalletBalance;
    let exchangeOpenPositions: BybitPositionSnapshot[];
    try {
      wallet = await client.fetchWalletBalance();
      exchangeOpenPositions = await client.fetchOpenPositions();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.repo.appendLog('ERROR', 'LiveSync', `Failed to fetch wallet/positions: ${msg}`);
      this.repo.recordAction({
        timestamp: now,
        mode: spec.mode,
        sleeveId: 'PORTFOLIO',
        category: 'RISK',
        actionType: 'EXCHANGE_SYNC_FAILED',
        outcome: 'FAILED',
        summary: `[${spec.mode}] Exchange sync failed (wallet/positions): ${msg}`,
        details: { error: msg },
      });
      await this.alertService.sendAlert('RISK', `UTA ${spec.mode} Sync Failure`, msg);
      return { ran4h: false, ran1d: false, reconciledCount: 0, ordersPlaced: 0, errors: [msg] };
    }
    const totalEquity = Math.max(1, wallet.totalEquityUsdt);
    if (typeof wallet.accountMmRatePct === 'number' && Number.isFinite(wallet.accountMmRatePct)) {
      this.latestMmrPct = wallet.accountMmRatePct;
    }
    let effectiveSpotBtcQty = Math.max(0, wallet.btcSpotQty ?? 0);
    const initialSpotBtcValueUsdt = Math.max(0, wallet.btcSpotValueUsdt ?? 0);
    const exchangeBySymbol = new Map<string, BybitPositionSnapshot>();
    for (const ep of exchangeOpenPositions) {
      exchangeBySymbol.set(ep.symbol.toUpperCase(), ep);
    }

    const positions: UtaPortfolioPosition[] = this.repo.listPositions().map((p) => ({ ...p }));
    let reconciledCount = 0;

    // 1. Reconcile tracked linear positions (preserve per-sleeve qty when multiple sleeves share a symbol,
    //    and proportionally scale down if a partial SL/TP fill reduced exchange size below tracked sum)
    const trackedCountBySymbol = new Map<string, number>();
    const trackedQtySumBySymbol = new Map<string, number>();
    for (const p of positions) {
      if (p.sleeveId === 'SPOT_BTC') continue;
      const sym = p.symbol.toUpperCase();
      trackedCountBySymbol.set(sym, (trackedCountBySymbol.get(sym) ?? 0) + 1);
      trackedQtySumBySymbol.set(sym, (trackedQtySumBySymbol.get(sym) ?? 0) + p.qty);
    }

    const driftAlertedSymbols = new Set<string>();
    for (let i = positions.length - 1; i >= 0; i -= 1) {
      const pos = positions[i];
      if (pos.sleeveId === 'SPOT_BTC') continue;
      const sym = pos.symbol.toUpperCase();
      const livePos = exchangeBySymbol.get(sym);
      if (!livePos || livePos.size <= 0 || livePos.side === 'None') {
        const snapshotPx = this.getSnapshotPrice(snapshot, sym);
        const estExitPx = snapshotPx > 0 ? snapshotPx : pos.markPrice || pos.entryPrice;
        let inferredReason = 'EXCHANGE_CLOSED';
        let tradeExitPx = estExitPx;
        if (
          pos.stopLoss !== null &&
          ((pos.side === 'LONG' && estExitPx <= pos.stopLoss * 1.005) ||
            (pos.side === 'SHORT' && estExitPx >= pos.stopLoss * 0.995))
        ) {
          inferredReason = 'EXCHANGE_SL_HIT';
          tradeExitPx = pos.stopLoss;
        } else if (
          pos.takeProfit !== null &&
          ((pos.side === 'LONG' && estExitPx >= pos.takeProfit * 0.995) ||
            (pos.side === 'SHORT' && estExitPx <= pos.takeProfit * 1.005))
        ) {
          inferredReason = 'EXCHANGE_TP_HIT';
          tradeExitPx = pos.takeProfit;
        }
        const grossPnl =
          pos.side === 'LONG'
            ? (tradeExitPx - pos.entryPrice) * pos.qty
            : (pos.entryPrice - tradeExitPx) * pos.qty;
        const estFee = Math.abs(pos.qty * tradeExitPx) * PAPER_TRADE_FEE_RATE;
        this.repo.recordTrade({
          mode: spec.mode,
          sleeveId: pos.sleeveId,
          symbol: pos.symbol,
          side: pos.side,
          qty: pos.qty,
          entryPrice: pos.entryPrice,
          exitPrice: tradeExitPx,
          stopLoss: pos.stopLoss,
          takeProfit: pos.takeProfit,
          grossPnl: Number(grossPnl.toFixed(2)),
          fees: Number(estFee.toFixed(4)),
          netPnl: Number((grossPnl - estFee).toFixed(2)),
          exitReason: inferredReason,
          openedAt: pos.openedAt,
          closedAt: now,
        });
        this.repo.recordAction({
          timestamp: now,
          mode: spec.mode,
          sleeveId: pos.sleeveId,
          category: 'EXIT',
          actionType: inferredReason,
          outcome: 'EXECUTED',
          symbol: pos.symbol,
          side: pos.side,
          summary: `${pos.sleeveId} ${pos.side} ${pos.symbol} closed on Bybit (${inferredReason} @ ${tradeExitPx.toPrecision(6)})`,
          details: { qty: pos.qty, entryPrice: pos.entryPrice, exitPrice: tradeExitPx, netPnl: Number((grossPnl - estFee).toFixed(2)) },
        });
        this.repo.appendLog(
          'INFO',
          'LiveReconcile',
          `Removed closed exchange position ${pos.sleeveId} ${pos.symbol} (${inferredReason} @ ${tradeExitPx.toPrecision(6)}).`
        );
        positions.splice(i, 1);
        reconciledCount += 1;
        continue;
      }

      const sleeveCount = trackedCountBySymbol.get(sym) ?? 1;
      if (livePos.markPrice > 0) pos.markPrice = livePos.markPrice;
      if (sleeveCount === 1) {
        pos.qty = livePos.size;
        if (livePos.avgPrice > 0) pos.entryPrice = livePos.avgPrice;
        pos.unrealizedPnlUsdt = Number(livePos.unrealisedPnl.toFixed(2));
      } else {
        const totalTracked = trackedQtySumBySymbol.get(sym) ?? pos.qty;
        const share = totalTracked > 0 ? pos.qty / totalTracked : 1 / sleeveCount;
        if (totalTracked > 0 && livePos.size < totalTracked * 0.999) {
          const scaleFactor = livePos.size / totalTracked;
          const inst = this.getSnapshotInstrument(snapshot, sym, pos.markPrice || pos.entryPrice);
          const scaledRaw = pos.qty * scaleFactor;
          const scaledQty =
            inst.qtyStep > 0
              ? floorToQtyStep(scaledRaw, inst.qtyStep) || Number(scaledRaw.toFixed(8))
              : Number(scaledRaw.toFixed(8));
          pos.qty = Math.min(livePos.size, scaledQty);
          pos.marginUsdt = Number((pos.marginUsdt * scaleFactor).toFixed(2));
          if (!driftAlertedSymbols.has(sym)) {
            driftAlertedSymbols.add(sym);
            const driftMsg = `Multi-sleeve CROSS reconcile drift on ${sym}: exchange size ${livePos.size} < tracked sum ${Number(totalTracked.toFixed(6))} across ${sleeveCount} sleeves; scaled tracked quantities proportionally by ${(scaleFactor * 100).toFixed(1)}%.`;
            this.repo.appendLog('WARN', 'LiveReconcile', driftMsg);
            await this.alertService.sendAlert('RISK', 'UTA Multi-Sleeve Reconcile Drift', driftMsg);
          }
        }
        pos.unrealizedPnlUsdt = Number((livePos.unrealisedPnl * share).toFixed(2));
      }
      pos.notionalUsdt = Number((pos.qty * pos.markPrice).toFixed(2));
      reconciledCount += 1;
    }

    const closeLivePerpPosition = async (idx: number, reason: string): Promise<boolean> => {
      const pos = positions[idx];
      const inst = this.getSnapshotInstrument(snapshot, pos.symbol, pos.markPrice || pos.entryPrice);
      const closeQty = floorToQtyStep(pos.qty, inst.qtyStep) || pos.qty;
      try {
        await client.placeOrder({
          symbol: pos.symbol as TradingSymbol,
          side: pos.side === 'LONG' ? 'Sell' : 'Buy',
          orderType: 'Market',
          qty: closeQty,
          reduceOnly: true,
          orderLinkId: `uta-exit-${pos.sleeveId.toLowerCase()}-${createUtaRunNonce()}`,
        });
        ordersPlaced += 1;
        const exitPrice = pos.markPrice || pos.entryPrice;
        const grossPnl =
          pos.side === 'LONG'
            ? (exitPrice - pos.entryPrice) * closeQty
            : (pos.entryPrice - exitPrice) * closeQty;
        const estFee = Math.abs(closeQty * exitPrice) * PAPER_TRADE_FEE_RATE;
        this.repo.recordTrade({
          mode: spec.mode,
          sleeveId: pos.sleeveId,
          symbol: pos.symbol,
          side: pos.side,
          qty: closeQty,
          entryPrice: pos.entryPrice,
          exitPrice,
          stopLoss: pos.stopLoss,
          takeProfit: pos.takeProfit,
          grossPnl,
          fees: estFee,
          netPnl: grossPnl - estFee,
          exitReason: reason,
          openedAt: pos.openedAt,
          closedAt: now,
        });
        positions.splice(idx, 1);
        this.repo.appendLog(
          'INFO',
          'LiveExit',
          `${pos.sleeveId} closed ${pos.side} ${pos.symbol} qty=${closeQty} reason=${reason}`
        );
        this.repo.recordAction({
          timestamp: now,
          mode: spec.mode,
          sleeveId: pos.sleeveId,
          category: 'EXIT',
          actionType: 'CLOSE_POSITION',
          outcome: 'EXECUTED',
          symbol: pos.symbol,
          side: pos.side,
          summary: `[${spec.mode}] ${pos.sleeveId} closed ${pos.side} ${pos.symbol} qty=${closeQty} (${reason})`,
          details: { qty: closeQty, reason },
        });
        return true;
      } catch (err) {
        await recordOrderFailure(`Close ${pos.sleeveId} ${pos.symbol} (${reason})`, err);
        return false;
      }
    };

    // 2. Live 1h funding bleed monitoring (<= -2.0%) on IDLS_V3 & PFADE shorts
    for (let i = positions.length - 1; i >= 0; i -= 1) {
      const pos = positions[i];
      if (pos.sleeveId !== 'IDLS_V3' && pos.sleeveId !== 'PFADE') continue;
      const cfg = spec.sleeves[pos.sleeveId];
      const entryNotional = pos.qty * (pos.entryPrice > 0 ? pos.entryPrice : pos.markPrice);
      let bleedPct = snapshot.fundingBleedPctOverrideBySymbol?.[pos.symbol];
      if (bleedPct !== undefined) {
        if (entryNotional > 0) {
          pos.cumulativeFundingUsdt = Number((entryNotional * (bleedPct / 100)).toFixed(4));
        }
      } else {
        try {
          const seenTimes = new Set<number>();
          const allHist: BybitFundingHistoryPoint[] = [];
          let endCursor: number | undefined = now;
          for (let page = 0; page < 5; page += 1) {
            const batch = await client.fetchFundingHistory(
              pos.symbol as TradingSymbol,
              200,
              pos.openedAt,
              endCursor
            );
            if (!batch || batch.length === 0) break;
            let oldest = Number.POSITIVE_INFINITY;
            let added = 0;
            for (const pt of batch) {
              if (pt.fundingTime < oldest) oldest = pt.fundingTime;
              if (pt.fundingTime >= pos.openedAt && !seenTimes.has(pt.fundingTime)) {
                seenTimes.add(pt.fundingTime);
                allHist.push(pt);
                added += 1;
              }
            }
            if (batch.length < 200 || oldest <= pos.openedAt || added === 0) break;
            endCursor = oldest - 1;
          }
          const bleedRate = allHist.reduce((acc, h) => acc + h.fundingRate, 0);
          bleedPct = bleedRate * 100;
          if (entryNotional > 0) {
            pos.cumulativeFundingUsdt = Number((entryNotional * bleedRate).toFixed(4));
          }
        } catch {
          bleedPct = entryNotional > 0 ? (pos.cumulativeFundingUsdt / entryNotional) * 100 : 0;
        }
      }
      if (bleedPct <= cfg.live1hFundingBleedExitPct) {
        const closed = await closeLivePerpPosition(i, `1H_FUNDING_BLEED_${bleedPct.toFixed(2)}PCT`);
        if (closed) {
          this.repo.appendLog(
            'RISK',
            'LiveFundingExit',
            `${pos.sleeveId} ${pos.symbol} closed on 1h funding bleed ${bleedPct.toFixed(2)}% <= ${cfg.live1hFundingBleedExitPct}%`
          );
          await this.alertService.sendAlert(
            'RISK',
            'UTA Live 1h Funding Bleed Exit',
            `${pos.sleeveId} ${pos.symbol} closed at ${bleedPct.toFixed(2)}% funding bleed.`
          );
        }
      }
    }

    const ind4h = this.computeIndicatorsForSnapshot4h(spec, snapshot);
    const ind1d = this.computeIndicatorsForSnapshot1d(spec, snapshot);

    const run4h =
      opts?.force4h === true ||
      (ind4h.latestBtc4hOpenMs !== null && ind4h.latestBtc4hOpenMs !== stored.last4hClosedBarMs);
    const run1d =
      opts?.force1d === true ||
      (ind1d.latestBtc1dOpenMs !== null && ind1d.latestBtc1dOpenMs !== stored.last1dClosedBarMs);

    // 3. Causal 4H closed-bar execution (TREND_L ISOLATED, FLSH_R2 CROSS, FLSH_Z25 CROSS)
    if (run4h && ind4h.symbols.length > 0) {
      for (let i = positions.length - 1; i >= 0; i -= 1) {
        const pos = positions[i];
        if (
          pos.sleeveId !== 'TREND_L' &&
          pos.sleeveId !== 'FLSH_R2' &&
          pos.sleeveId !== 'FLSH_Z25'
        ) {
          continue;
        }
        const info = ind4h.bySymbol[pos.symbol];
        if (!info) continue;

        const exitDec = evaluate4hSleeveExit({
          sleeveId: pos.sleeveId,
          spec,
          close: info.latestBar.close,
          ema20: info.ema20,
          superTrendDir: info.superTrendDir,
          premAvg6: info.premStat?.premAvg6 ?? null,
          premZ540: info.premStat?.premZ540 ?? null,
        });
        if (exitDec.shouldExit) {
          await closeLivePerpPosition(i, exitDec.reason ?? 'SIGNAL_EXIT');
          continue;
        }

        const sleeveCfg = spec.sleeves[pos.sleeveId];
        if (
          info.atr20 !== null &&
          shouldTriggerPyramidAdd({
            currentUnits: pos.units,
            lastAddPrice: pos.lastAddPrice ?? pos.entryPrice,
            currentClose: info.latestBar.close,
            atr20: info.atr20,
            addAtrStep: sleeveCfg.pyramidAddAtrStep,
          })
        ) {
          const nextUnit = (pos.units + 1) as 2 | 3 | 4;
          const sizing = this.size4hPyramidUnit(
            spec,
            pos.sleeveId,
            totalEquity,
            pos.symbol,
            info.latestBar.close,
            info.atr20,
            nextUnit,
            snapshot,
            pos.marginUsdt
          );
          if (!sizing.rejectedReason && sizing.qty > 0) {
            try {
              const targetMarginMode = pos.sleeveId === 'TREND_L' ? 'ISOLATED' : 'CROSS';
              const nextSl = Math.max(pos.stopLoss ?? 0, sizing.stopLoss);
              await client.ensureMarginModeAndLeverage(
                pos.symbol as TradingSymbol,
                Math.max(1, Math.floor(sizing.positionLeverage)),
                targetMarginMode
              );
              const orderRes = await client.placeOrder({
                symbol: pos.symbol as TradingSymbol,
                side: 'Buy',
                orderType: 'Market',
                qty: sizing.qty,
                stopLoss: nextSl > 0 ? nextSl : undefined,
                tpslMode: nextSl > 0 ? 'Partial' : undefined,
                slTriggerBy: nextSl > 0 ? 'MarkPrice' : undefined,
                orderLinkId: `uta-add-${pos.sleeveId.toLowerCase()}-u${nextUnit}-${createUtaRunNonce()}`,
              });
              // Update local tracked position immediately after exchange order succeeds so
              // a subsequent setTradingStop error never causes state drift.
              ordersPlaced += 1;
              const totalQty = pos.qty + sizing.qty;
              pos.entryPrice =
                (pos.entryPrice * pos.qty + info.latestBar.close * sizing.qty) / totalQty;
              pos.qty = totalQty;
              pos.units = nextUnit;
              pos.lastAddPrice = info.latestBar.close;
              pos.stopLoss = nextSl;
              pos.marginUsdt = Number((pos.marginUsdt + sizing.marginUsdt).toFixed(2));
              const blendedLev =
                pos.marginUsdt > 0
                  ? Math.max(1, (pos.qty * pos.entryPrice) / pos.marginUsdt)
                  : sizing.positionLeverage;
              pos.effectiveLeverage = Number(blendedLev.toFixed(4));
              if (pos.sleeveId === 'TREND_L') {
                pos.isolatedLiqPrice = computeIsolatedLongLiqPrice(
                  pos.entryPrice,
                  blendedLev,
                  spec.sleeves.TREND_L.mmr
                );
              }
              pos.orderId = orderRes.orderId;
              this.repo.recordAction({
                timestamp: now,
                mode: spec.mode,
                sleeveId: pos.sleeveId,
                timeframe: '4H',
                category: 'PYRAMID_ADD',
                actionType: 'PYRAMID_ADD',
                outcome: 'EXECUTED',
                symbol: pos.symbol,
                side: 'LONG',
                summary: `[${spec.mode}] ${pos.sleeveId} added unit ${nextUnit} ${pos.symbol} qty=${sizing.qty}`,
                details: { unit: nextUnit, qty: sizing.qty, orderId: orderRes.orderId, stopLoss: nextSl },
              });

              const sleeveCount = positions.filter(
                (p) =>
                  p.sleeveId !== 'SPOT_BTC' &&
                  p.symbol.toUpperCase() === pos.symbol.toUpperCase()
              ).length;
              if (sleeveCount === 1) {
                try {
                  await client.setTradingStop(pos.symbol as TradingSymbol, nextSl, null, {
                    tpslMode: 'Partial',
                    size: totalQty,
                    slTriggerBy: 'MarkPrice',
                  });
                } catch (stopErr) {
                  await recordOrderFailure(
                    `Pyramid add setTradingStop ${pos.sleeveId} ${pos.symbol} u${nextUnit}`,
                    stopErr
                  );
                }
              } else {
                this.repo.appendLog(
                  'WARN',
                  'LiveExec',
                  `Skipped setTradingStop on pyramid add ${pos.sleeveId} ${pos.symbol} u${nextUnit}: ${sleeveCount} sleeves share ${pos.symbol} in CROSS mode (preserving sibling SL/TP).`
                );
              }
            } catch (err) {
              await recordOrderFailure(`Pyramid add ${pos.sleeveId} ${pos.symbol} u${nextUnit}`, err);
            }
          }
        }
      }

      for (const sleeveId of FOUR_H_LONG_SLEEVES) {
        const cfg = spec.sleeves[sleeveId];
        if (!cfg.enabled) continue;
        const marginMode: 'ISOLATED' | 'CROSS' = sleeveId === 'TREND_L' ? 'ISOLATED' : 'CROSS';
        const openSyms = new Set(
          positions.filter((p) => p.sleeveId === sleeveId).map((p) => p.symbol)
        );
        const free = cfg.maxSlots - openSyms.size;
        if (free <= 0) continue;

        let opened = 0;
        for (const c of this.compute4hSleeveCandidates(spec, ind4h, sleeveId)) {
          if (opened >= free) break;
          if (openSyms.has(c.symbol)) continue;
          const conflict = findLiveSymbolConflict(positions, c.symbol, 'LONG', marginMode);
          if (conflict) {
            this.repo.appendLog('WARN', 'LiveConflict', `Skipped ${sleeveId} LONG ${c.symbol}: ${conflict}`);
            continue;
          }
          const sizing = this.size4hPyramidUnit(
            spec,
            sleeveId,
            totalEquity,
            c.symbol,
            c.close,
            c.atr20,
            1,
            snapshot
          );
          if (sizing.rejectedReason || sizing.qty <= 0) continue;

          try {
            await client.ensureMarginModeAndLeverage(
              c.symbol as TradingSymbol,
              Math.max(1, Math.floor(sizing.positionLeverage)),
              marginMode
            );
            const orderRes = await client.placeOrder({
              symbol: c.symbol as TradingSymbol,
              side: 'Buy',
              orderType: 'Market',
              qty: sizing.qty,
              stopLoss: sizing.stopLoss,
              tpslMode: 'Partial',
              slTriggerBy: 'MarkPrice',
              orderLinkId: `uta-${sleeveId.toLowerCase()}-${createUtaRunNonce()}`,
            });
            ordersPlaced += 1;
            positions.push(
              createPositionRecord({
                id: `uta-live-${sleeveId.toLowerCase()}-${c.symbol}-${now}`,
                sleeveId,
                symbol: c.symbol,
                side: 'LONG',
                marginMode,
                qty: sizing.qty,
                price: c.close,
                stopLoss: sizing.stopLoss,
                takeProfit: null,
                isolatedLiqPrice:
                  marginMode === 'ISOLATED'
                    ? computeIsolatedLongLiqPrice(
                        c.close,
                        sizing.positionLeverage,
                        spec.sleeves.TREND_L.mmr
                      )
                    : null,
                notionalUsdt: sizing.notionalUsdt,
                marginUsdt: sizing.marginUsdt,
                effectiveLeverage: sizing.positionLeverage,
                now,
                dateUtc,
                orderId: orderRes.orderId,
              })
            );
            openSyms.add(c.symbol);
            opened += 1;
            this.repo.recordAction({
              timestamp: now,
              mode: spec.mode,
              sleeveId,
              timeframe: '4H',
              category: 'ENTRY',
              actionType: 'OPEN_POSITION',
              outcome: 'EXECUTED',
              symbol: c.symbol,
              side: 'LONG',
              summary: `[${spec.mode}] ${sleeveId} opened LONG ${c.symbol} qty=${sizing.qty} (${marginMode})`,
              details: { qty: sizing.qty, marginMode, orderId: orderRes.orderId, stopLoss: sizing.stopLoss },
            });
          } catch (err) {
            await recordOrderFailure(`Open ${sleeveId} ${c.symbol}`, err);
          }
        }
      }
    }

    // 4. Causal 1D 00:00 UTC execution (IDLS_V3, PFADE, XS_14D, SPOT_BTC)
    let xsCounter = stored.xsRebalanceDayCounter;
    if (run1d && ind1d.symbols.length > 0) {
      for (let i = positions.length - 1; i >= 0; i -= 1) {
        const pos = positions[i];
        if (pos.sleeveId !== 'IDLS_V3' && pos.sleeveId !== 'PFADE') continue;
        pos.holdDays = (pos.holdDays ?? 0) + 1;
        const fund24h =
          ind1d.bySymbol[pos.symbol]?.funding24h ?? snapshot.funding24hBySymbol?.[pos.symbol] ?? 0;
        const notional = pos.qty * (pos.entryPrice > 0 ? pos.entryPrice : pos.markPrice);
        const bleedPct = notional > 0 ? (pos.cumulativeFundingUsdt / notional) * 100 : 0;
        const cfg = spec.sleeves[pos.sleeveId];
        const exitCheck = evaluateDailyShortForceExit({
          holdDays: pos.holdDays,
          maxHoldDays: cfg.maxHoldDays,
          funding24h: fund24h,
          forceExitFunding24hRate: cfg.forceExitFunding24hRate,
          cumulativeFundingBleedPct: bleedPct,
          live1hFundingBleedExitPct: cfg.live1hFundingBleedExitPct,
        });
        if (exitCheck.shouldExit) {
          await closeLivePerpPosition(i, exitCheck.reason ?? 'DAILY_FORCE_EXIT');
        }
      }

      // SPOT_BTC collateral rebalance (or unwind if disabled while BTC spot balance remains)
      const btcPx = this.getSnapshotPrice(snapshot, 'BTCUSDT');
      if (btcPx > 0) {
        const spotQtyHeld = effectiveSpotBtcQty;
        const currentSpotVal =
          wallet.btcSpotValueUsdt && wallet.btcSpotValueUsdt > 0
            ? wallet.btcSpotValueUsdt
            : spotQtyHeld * btcPx;
        if (spec.sleeves.SPOT_BTC.enabled) {
          const deltaUsdt = totalEquity * spec.sleeves.SPOT_BTC.weight - currentSpotVal;
          if (Math.abs(deltaUsdt) >= 25) {
            const clampedBuyUsdt =
              deltaUsdt > 0
                ? wallet.availableBalanceUsdt > 0
                  ? Math.min(deltaUsdt, wallet.availableBalanceUsdt * 0.985)
                  : deltaUsdt
                : 0;
            const sellQty = deltaUsdt < 0 ? Math.min(spotQtyHeld, Math.abs(deltaUsdt) / btcPx) : 0;
            if ((deltaUsdt > 0 && clampedBuyUsdt >= 25) || sellQty > 0) {
              try {
                await client.setCollateralSwitch('BTC', true);
                await client.placeSpotMarketOrder({
                  symbol: 'BTCUSDT',
                  side: deltaUsdt > 0 ? 'Buy' : 'Sell',
                  qty: deltaUsdt > 0 ? clampedBuyUsdt : sellQty,
                  marketUnit: deltaUsdt > 0 ? 'quoteCoin' : 'baseCoin',
                  qtyPrecisionStep: deltaUsdt > 0 ? 0.01 : 0.000001,
                  orderLinkId: `uta-spotbtc-${createUtaRunNonce()}`,
                });
                ordersPlaced += 1;
                effectiveSpotBtcQty = Math.max(
                  0,
                  deltaUsdt > 0 ? spotQtyHeld + clampedBuyUsdt / btcPx : spotQtyHeld - sellQty
                );
                this.repo.recordAction({
                  timestamp: now,
                  mode: spec.mode,
                  sleeveId: 'SPOT_BTC',
                  timeframe: '1D',
                  category: 'REBALANCE',
                  actionType: deltaUsdt > 0 ? 'SPOT_BTC_BUY' : 'SPOT_BTC_SELL',
                  outcome: 'EXECUTED',
                  symbol: 'BTCUSDT',
                  side: deltaUsdt > 0 ? 'LONG' : 'SHORT',
                  summary: `SPOT_BTC ${deltaUsdt > 0 ? 'bought' : 'sold'} $${(deltaUsdt > 0 ? clampedBuyUsdt : sellQty * btcPx).toFixed(0)} toward ${(spec.sleeves.SPOT_BTC.weight * 100).toFixed(0)}% weight`,
                  details: { deltaUsdt: Number(deltaUsdt.toFixed(2)), executedUsdt: Number((deltaUsdt > 0 ? clampedBuyUsdt : sellQty * btcPx).toFixed(2)), btcPx },
                });
              } catch (err) {
                await recordOrderFailure('SPOT_BTC rebalance', err);
              }
            }
          }
        } else if (spotQtyHeld > 0 && currentSpotVal >= 25) {
          try {
            await client.placeSpotMarketOrder({
              symbol: 'BTCUSDT',
              side: 'Sell',
              qty: spotQtyHeld,
              marketUnit: 'baseCoin',
              qtyPrecisionStep: 0.000001,
              orderLinkId: `uta-spotbtc-unwind-${createUtaRunNonce()}`,
            });
            ordersPlaced += 1;
            effectiveSpotBtcQty = 0;
            this.repo.recordAction({
              timestamp: now,
              mode: spec.mode,
              sleeveId: 'SPOT_BTC',
              timeframe: '1D',
              category: 'REBALANCE',
              actionType: 'SPOT_BTC_UNWIND',
              outcome: 'EXECUTED',
              symbol: 'BTCUSDT',
              side: 'SHORT',
              summary: `SPOT_BTC disabled — unwound ${spotQtyHeld.toFixed(6)} BTC spot collateral`,
              details: { spotQtyHeld, btcPx },
            });
          } catch (err) {
            await recordOrderFailure('SPOT_BTC disable unwind', err);
          }
        }
      }

      // IDLS_V3 & PFADE CROSS short entries with Mark SL + Limit TP + short capacity cap
      for (const sleeveId of DAILY_SHORT_SLEEVES) {
        const cfg = spec.sleeves[sleeveId];
        if (!cfg.enabled) continue;
        const openSyms = new Set(
          positions.filter((p) => p.sleeveId === sleeveId).map((p) => p.symbol)
        );
        const free = cfg.maxSlots - openSyms.size;
        if (free <= 0) continue;

        const sleeveBudget = totalEquity * cfg.weight;
        let opened = 0;
        for (const c of this.compute1dShortCandidates(spec, ind1d, sleeveId)) {
          if (opened >= free) break;
          if (openSyms.has(c.symbol) || c.close <= 0) continue;
          const conflict = findLiveSymbolConflict(positions, c.symbol, 'SHORT', 'CROSS');
          if (conflict) {
            this.repo.appendLog('WARN', 'LiveConflict', `Skipped ${sleeveId} SHORT ${c.symbol}: ${conflict}`);
            continue;
          }

          const capRes = applyAltcoinShortCapacityCap({
            symbol: c.symbol,
            desiredNotionalUsdt: sleeveBudget * (cfg.slotWeightPct / 100),
            totalPortfolioEquityUsdt: totalEquity,
            capConfig: spec.altcoinShortCapacityCap,
          });
          const inst = this.getSnapshotInstrument(snapshot, c.symbol, c.close);
          const qty = floorToQtyStep(capRes.notionalUsdt / c.close, inst.qtyStep);
          if (qty < inst.minOrderQty) continue;

          const sl = roundToTickSize(c.close * (1 + cfg.slPct / 100), inst.tickSize);
          const tp = roundToTickSize(c.close * (1 - cfg.tpPct / 100), inst.tickSize);
          try {
            await client.ensureMarginModeAndLeverage(c.symbol as TradingSymbol, 5, 'CROSS');
            const orderRes = await client.placeOrder({
              symbol: c.symbol as TradingSymbol,
              side: 'Sell',
              orderType: 'Market',
              qty,
              stopLoss: sl,
              takeProfit: tp,
              tpslMode: 'Partial',
              slTriggerBy: 'MarkPrice',
              tpOrderType: 'Limit',
              tpLimitPrice: tp,
              orderLinkId: `uta-${sleeveId.toLowerCase()}-${createUtaRunNonce()}`,
            });
            ordersPlaced += 1;
            const notional = qty * c.close;
            positions.push(
              createPositionRecord({
                id: `uta-live-${sleeveId.toLowerCase()}-${c.symbol}-${now}`,
                sleeveId,
                symbol: c.symbol,
                side: 'SHORT',
                marginMode: 'CROSS',
                qty,
                price: c.close,
                stopLoss: sl,
                takeProfit: tp,
                notionalUsdt: notional,
                marginUsdt: notional / 5,
                effectiveLeverage: 5,
                now,
                dateUtc,
                orderId: orderRes.orderId,
              })
            );
            openSyms.add(c.symbol);
            opened += 1;
            this.repo.recordAction({
              timestamp: now,
              mode: spec.mode,
              sleeveId,
              timeframe: '1D',
              category: 'ENTRY',
              actionType: 'OPEN_POSITION',
              outcome: 'EXECUTED',
              symbol: c.symbol,
              side: 'SHORT',
              summary: `[${spec.mode}] ${sleeveId} opened SHORT ${c.symbol} qty=${qty} (CROSS)`,
              details: { qty, marginMode: 'CROSS', orderId: orderRes.orderId, stopLoss: sl, takeProfit: tp },
            });
          } catch (err) {
            await recordOrderFailure(`Open ${sleeveId} ${c.symbol}`, err);
          }
        }
      }

      // XS_14D 3-day rebalance (CROSS, no per-coin SL)
      if (
        spec.sleeves.XS_14D.enabled &&
        isXs14dRebalanceDay(xsCounter, spec.sleeves.XS_14D.rebalanceEveryDays)
      ) {
        for (let i = positions.length - 1; i >= 0; i -= 1) {
          if (positions[i].sleeveId === 'XS_14D') {
            await closeLivePerpPosition(i, 'XS_3D_REBALANCE');
          }
        }
        const plan = this.computeXs14dPlan(spec, ind1d, totalEquity);
        const openLiveXsLegs = async (
          legs: Array<{ symbol: string; targetNotionalUsdt: number }>,
          side: 'LONG' | 'SHORT'
        ): Promise<void> => {
          for (const leg of legs) {
            const px = this.getSnapshotPrice(snapshot, leg.symbol);
            if (px <= 0 || leg.targetNotionalUsdt <= 0) continue;
            const conflict = findLiveSymbolConflict(positions, leg.symbol, side, 'CROSS');
            if (conflict) {
              this.repo.appendLog('WARN', 'LiveConflict', `Skipped XS_14D ${side} ${leg.symbol}: ${conflict}`);
              continue;
            }
            const inst = this.getSnapshotInstrument(snapshot, leg.symbol, px);
            const qty = floorToQtyStep(leg.targetNotionalUsdt / px, inst.qtyStep);
            if (qty < inst.minOrderQty) continue;
            try {
              await client.ensureMarginModeAndLeverage(leg.symbol as TradingSymbol, 5, 'CROSS');
              const orderRes = await client.placeOrder({
                symbol: leg.symbol as TradingSymbol,
                side: side === 'LONG' ? 'Buy' : 'Sell',
                orderType: 'Market',
                qty,
                orderLinkId: `uta-xs-${side === 'LONG' ? 'l' : 's'}-${createUtaRunNonce()}`,
              });
              ordersPlaced += 1;
              const notional = qty * px;
              positions.push(
                createPositionRecord({
                  id: `uta-live-xs-${side === 'LONG' ? 'L' : 'S'}-${leg.symbol}-${now}`,
                  sleeveId: 'XS_14D',
                  symbol: leg.symbol,
                  side,
                  marginMode: 'CROSS',
                  qty,
                  price: px,
                  stopLoss: null,
                  takeProfit: null,
                  notionalUsdt: notional,
                  marginUsdt: notional / 5,
                  effectiveLeverage: 5,
                  now,
                  dateUtc,
                  orderId: orderRes.orderId,
                })
              );
              this.repo.recordAction({
                timestamp: now,
                mode: spec.mode,
                sleeveId: 'XS_14D',
                timeframe: '1D',
                category: 'ENTRY',
                actionType: 'OPEN_POSITION',
                outcome: 'EXECUTED',
                symbol: leg.symbol,
                side,
                summary: `[${spec.mode}] XS_14D opened ${side} ${leg.symbol} qty=${qty} (CROSS)`,
                details: { qty, marginMode: 'CROSS', orderId: orderRes.orderId, stopLoss: null, takeProfit: null },
              });
            } catch (err) {
              await recordOrderFailure(`Open XS_14D ${side} ${leg.symbol}`, err);
            }
          }
        };
        await openLiveXsLegs(plan.longs, 'LONG');
        await openLiveXsLegs(plan.shorts, 'SHORT');
      }

      xsCounter += 1;
    }

    // 5. Persist read-only SPOT_BTC position row from dedicated subaccount wallet balance
    let prevSpotRow: UtaPortfolioPosition | null = null;
    for (let i = positions.length - 1; i >= 0; i -= 1) {
      if (positions[i].sleeveId === 'SPOT_BTC') {
        prevSpotRow = positions[i];
        positions.splice(i, 1);
      }
    }
    if (effectiveSpotBtcQty > 0) {
      const spotMarkPx =
        this.getSnapshotPrice(snapshot, 'BTCUSDT') ||
        (initialSpotBtcValueUsdt > 0 && (wallet.btcSpotQty ?? 0) > 0
          ? initialSpotBtcValueUsdt / (wallet.btcSpotQty ?? 1)
          : prevSpotRow?.markPrice ?? 0);
      const spotNotional =
        spotMarkPx > 0 ? effectiveSpotBtcQty * spotMarkPx : initialSpotBtcValueUsdt;
      const spotEntryPx =
        prevSpotRow && prevSpotRow.entryPrice > 0 ? prevSpotRow.entryPrice : spotMarkPx;
      const spotUnrealized =
        spotMarkPx > 0 && spotEntryPx > 0
          ? Number(((spotMarkPx - spotEntryPx) * effectiveSpotBtcQty).toFixed(2))
          : 0;
      const spotPos = createPositionRecord({
        id: 'uta-live-spot-btc',
        sleeveId: 'SPOT_BTC',
        symbol: 'BTCUSDT',
        side: 'LONG',
        marginMode: 'SPOT',
        qty: Number(effectiveSpotBtcQty.toFixed(6)),
        price: spotEntryPx,
        stopLoss: null,
        takeProfit: null,
        notionalUsdt: spotNotional,
        marginUsdt: spotNotional,
        effectiveLeverage:
          totalEquity > 0 ? Number((spotNotional / totalEquity).toFixed(4)) : spec.sleeves.SPOT_BTC.weight,
        now: prevSpotRow?.openedAt ?? now,
        dateUtc: prevSpotRow?.entryDayUtc ?? dateUtc,
      });
      spotPos.markPrice = spotMarkPx;
      spotPos.unrealizedPnlUsdt = spotUnrealized;
      positions.push(spotPos);
    }

    this.repo.replacePositions(positions);
    this.repo.saveConfig(spec, {
      lastEvaluatedAt: now,
      lastLiveReconcileAt: now,
      lastRebalanceDateUtc: run1d ? dateUtc : stored.lastRebalanceDateUtc,
      last4hClosedBarMs:
        run4h && ind4h.latestBtc4hOpenMs !== null
          ? ind4h.latestBtc4hOpenMs
          : stored.last4hClosedBarMs,
      last1dClosedBarMs:
        run1d && ind1d.latestBtc1dOpenMs !== null
          ? ind1d.latestBtc1dOpenMs
          : stored.last1dClosedBarMs,
      xsRebalanceDayCounter: xsCounter,
    });

    if (run4h || run1d || ordersPlaced > 0 || errors.length > 0) {
      const scannedSyms = Array.from(new Set([...(run4h ? ind4h.symbols : []), ...(run1d ? ind1d.symbols : [])]));
      this.repo.recordAction({
        timestamp: now,
        mode: spec.mode,
        sleeveId: 'PORTFOLIO',
        timeframe: run1d ? '1D' : run4h ? '4H' : '1H',
        category: errors.length > 0 ? 'RISK' : 'SCAN',
        actionType: 'LIVE_CYCLE_SUMMARY',
        outcome: errors.length > 0 ? 'FAILED' : ordersPlaced > 0 ? 'EXECUTED' : 'SCANNED',
        summary: `[${spec.mode}] Cycle complete (4H=${String(run4h)}, 1D=${String(run1d)}): scanned ${scannedSyms.length} coin(s), placed ${ordersPlaced} order(s), reconciled ${reconciledCount}, errors ${errors.length}`,
        scannedCount: scannedSyms.length,
        passedCount: ordersPlaced,
        symbolsScanned: scannedSyms,
        details: { ran4h: run4h, ran1d: run1d, reconciledCount, ordersPlaced, errors },
      });
    }

    return { ran4h: run4h, ran1d: run1d, reconciledCount, ordersPlaced, errors };
  }

  /**
   * Emergency flatten strictly scoped to the dedicated UTA subaccount.
   * Never touches the live ApexSleeve account running `20261226_IDLS_V2_BTC_NEUTRAL_Q_SAVED`.
   * By default (`includeSpotBtc: false`), Spot BTC collateral is preserved; pass `{ includeSpotBtc: true }`
   * to also liquidate Spot BTC collateral to USDT.
   */
  public async flattenDedicatedSubaccount(opts?: {
    includeSpotBtc?: boolean;
  }): Promise<UtaFlattenResult> {
    const includeSpotBtc = opts?.includeSpotBtc === true;
    const stored = this.repo.getOrCreateConfig();
    const spec = stored.spec;
    const subaccountId = spec.subaccount.dedicatedSubaccountId.trim();
    if (!subaccountId) {
      throw new Error('Flatten refused: no dedicated UTA subaccount is bound.');
    }

    this.assertSubaccountNotProtected({
      dedicatedSubaccountId: subaccountId,
      bybitUid: spec.subaccount.bybitUid,
      linkedApexAccountId: spec.subaccount.linkedApexAccountId,
    });

    const client = this.ensureDedicatedBybitClient();
    const errors: string[] = [];
    let ordersCancelled = false;
    const closedPositions: UtaFlattenResult['closedPositions'] = [];

    try {
      await client.cancelAllOrders();
      ordersCancelled = true;
    } catch (err) {
      const msg = `cancelAllOrders failed: ${err instanceof Error ? err.message : String(err)}`;
      errors.push(msg);
      this.repo.appendLog('ERROR', 'EmergencyFlatten', msg);
    }

    let openExchangePositions: BybitPositionSnapshot[] = [];
    try {
      openExchangePositions = await client.fetchOpenPositions();
    } catch (err) {
      const msg = `fetchOpenPositions failed: ${err instanceof Error ? err.message : String(err)}`;
      errors.push(msg);
      this.repo.appendLog('ERROR', 'EmergencyFlatten', msg);
    }

    for (const pos of openExchangePositions) {
      if (pos.size <= 0 || pos.side === 'None') continue;
      try {
        const orderRes = await client.placeOrder({
          symbol: pos.symbol,
          side: pos.side === 'Buy' ? 'Sell' : 'Buy',
          orderType: 'Market',
          qty: pos.size,
          reduceOnly: true,
          orderLinkId: `uta-flatten-${pos.symbol}-${createUtaRunNonce()}`,
        });
        closedPositions.push({
          symbol: pos.symbol,
          side: pos.side === 'Buy' ? 'LONG' : 'SHORT',
          qty: pos.size,
          orderId: orderRes.orderId ?? null,
        });
      } catch (err) {
        const msg = `Close ${pos.symbol} (${pos.side} ${pos.size}) failed: ${
          err instanceof Error ? err.message : String(err)
        }`;
        errors.push(msg);
        this.repo.appendLog('ERROR', 'EmergencyFlatten', msg);
      }
    }

    let wallet: BybitWalletBalance | null = null;
    try {
      wallet = await client.fetchWalletBalance();
    } catch (err) {
      if (includeSpotBtc) {
        const msg = `fetchWalletBalance failed (Spot BTC check): ${
          err instanceof Error ? err.message : String(err)
        }`;
        errors.push(msg);
        this.repo.appendLog('ERROR', 'EmergencyFlatten', msg);
      }
    }

    const spotBtcQty = Number(Math.max(0, wallet?.btcSpotQty ?? 0).toFixed(6));
    let spotBtcAction: 'KEPT' | 'SOLD' | 'NONE' = 'NONE';
    if (spotBtcQty > 0) {
      if (includeSpotBtc) {
        try {
          await client.placeSpotMarketOrder({
            symbol: 'BTCUSDT',
            side: 'Sell',
            qty: spotBtcQty,
            marketUnit: 'baseCoin',
            qtyPrecisionStep: 0.000001,
            orderLinkId: `uta-flatten-spotbtc-${createUtaRunNonce()}`,
          });
          spotBtcAction = 'SOLD';
        } catch (err) {
          spotBtcAction = 'KEPT';
          const msg = `Sell Spot BTC collateral (${spotBtcQty} BTC) failed: ${
            err instanceof Error ? err.message : String(err)
          }`;
          errors.push(msg);
          this.repo.appendLog('ERROR', 'EmergencyFlatten', msg);
        }
      } else {
        spotBtcAction = 'KEPT';
      }
    }

    const now = Date.now();
    this.clearSchedulerTimer();
    this.repo.saveConfig({ ...spec, enabled: false }, { lastLiveReconcileAt: now });
    if (errors.length === 0) {
      if (spotBtcAction === 'KEPT' && spotBtcQty > 0) {
        const existingSpot = this.repo
          .listPositions()
          .find((p) => p.sleeveId === 'SPOT_BTC');
        const btcPx =
          this.marketData.getPrice('BTCUSDT' as TradingSymbol) ||
          (wallet?.btcSpotValueUsdt && spotBtcQty > 0
            ? wallet.btcSpotValueUsdt / spotBtcQty
            : existingSpot?.markPrice ?? 0);
        const spotVal =
          wallet?.btcSpotValueUsdt && wallet.btcSpotValueUsdt > 0
            ? wallet.btcSpotValueUsdt
            : spotBtcQty * btcPx;
        const retainedSpot = existingSpot
          ? {
              ...existingSpot,
              qty: spotBtcQty,
              markPrice: btcPx || existingSpot.markPrice,
              notionalUsdt: Number(spotVal.toFixed(2)),
              marginUsdt: Number(spotVal.toFixed(2)),
            }
          : createPositionRecord({
              id: 'uta-live-spot-btc',
              sleeveId: 'SPOT_BTC',
              symbol: 'BTCUSDT',
              side: 'LONG',
              marginMode: 'SPOT',
              qty: spotBtcQty,
              price: btcPx,
              stopLoss: null,
              takeProfit: null,
              notionalUsdt: spotVal,
              marginUsdt: spotVal,
              effectiveLeverage:
                wallet && wallet.totalEquityUsdt > 0
                  ? Number((spotVal / wallet.totalEquityUsdt).toFixed(4))
                  : spec.sleeves.SPOT_BTC.weight,
              now,
              dateUtc: new Date(now).toISOString().slice(0, 10),
            });
        this.repo.replacePositions([retainedSpot]);
      } else {
        this.repo.replacePositions([]);
      }
    }

    const spotLabel =
      spotBtcAction === 'SOLD'
        ? `spotBtc=SOLD (${spotBtcQty} BTC)`
        : spotBtcAction === 'KEPT'
          ? `spotBtc=KEPT (${spotBtcQty} BTC collateral retained)`
          : 'spotBtc=NONE';
    const summary = `Dedicated subaccount "${subaccountId}": ordersCancelled=${String(ordersCancelled)}, closedPositions=${closedPositions.length}, ${spotLabel}, errors=${errors.length}`;
    this.repo.appendLog(errors.length > 0 ? 'ERROR' : 'RISK', 'EmergencyFlatten', summary);
    this.repo.recordAction({
      timestamp: now,
      mode: spec.mode,
      sleeveId: 'PORTFOLIO',
      category: 'RISK',
      actionType: 'EMERGENCY_FLATTEN',
      outcome: errors.length > 0 ? 'FAILED' : 'EXECUTED',
      summary,
      symbolsScanned: closedPositions.map((p) => p.symbol),
      details: {
        subaccountId,
        ordersCancelled,
        closedPositions,
        includeSpotBtc,
        spotBtcAction,
        spotBtcQty,
        errors,
      },
    });
    await this.alertService.sendAlert(
      'RISK',
      errors.length > 0 ? 'UTA Emergency Flatten Partial Failure' : 'UTA Emergency Flatten Complete',
      errors.length > 0 ? `${summary} | ${errors.join('; ')}` : summary
    );
    this.emitStateChanged();

    return {
      ok: errors.length === 0,
      mode: spec.mode,
      subaccountId,
      ordersCancelled,
      closedPositions,
      spotBtcAction,
      spotBtcQty,
      errors,
      timestamp: now,
    };
  }

  public async runLabBacktest(rawRequest: UtaLabRunRequest): Promise<UtaLabRunDetail> {
    const req = UtaLabRunRequestSchema.parse(rawRequest);
    const stored: StoredUtaConfigRecord = this.repo.getOrCreateConfig();

    let detail: UtaLabRunDetail;
    if (req.dataSourceMode === 'BYBIT_REAL') {
      const loaded = await loadRealBybitUtaDataset({
        publicBybitClient: this.publicBybitClient,
        premData: this.premData,
        marketData: this.marketData,
        days: req.days,
        symbols: req.symbols,
        refreshPrem4h: req.useLiveBybitPremFetch,
        fetchImpl: this.fetchImpl,
      });

      detail = runIsolatedUtaPortfolioBacktest({
        spec: stored.spec,
        name: req.name,
        initialEquityUsdt: req.initialEquityUsdt,
        days: req.days,
        rebalanceFeeBps: req.rebalanceFeeBps ?? stored.spec.rebalanceFeeBps,
        usdtBorrowAprPct: req.usdtBorrowAprPct ?? stored.spec.usdtBorrowAprPct,
        seed: req.seed,
        dataSourceMode: 'BYBIT_REAL',
        dataSourceNote: loaded.note,
        dataset: loaded.dataset,
      });
    } else {
      if (req.useLiveBybitPremFetch) {
        await this.refreshPrem4hData(req.symbols);
      }
      detail = runIsolatedUtaPortfolioBacktest({
        spec: stored.spec,
        name: req.name,
        initialEquityUsdt: req.initialEquityUsdt,
        days: req.days,
        rebalanceFeeBps: req.rebalanceFeeBps ?? stored.spec.rebalanceFeeBps,
        usdtBorrowAprPct: req.usdtBorrowAprPct ?? stored.spec.usdtBorrowAprPct,
        seed: req.seed,
        dataSourceMode: 'SYNTHETIC_DEMO',
        dataSourceNote: 'Deterministic synthetic demo dataset (NOT real Bybit history)',
      });
    }

    this.repo.saveLabRun(detail);
    this.repo.appendLog(
      'INFO',
      'LabRunner',
      `Completed UTA Lab run [${detail.dataSourceMode}] "${detail.name}": Final $${detail.finalEquityUsdt.toLocaleString()} | CAGR ${detail.cagrPct.toFixed(1)}% | Sharpe ${detail.sharpe.toFixed(2)} | MaxDD ${detail.maxDrawdownPct.toFixed(1)}%`
    );
    return detail;
  }

  public listLabRuns(limit: number = 20): UtaLabRunSummary[] {
    return this.repo.listLabRuns(limit);
  }

  public getLabRun(id: string): UtaLabRunDetail | null {
    return this.repo.getLabRun(id);
  }

  private stopLiveClient(): void {
    if (this.dedicatedBybitClient) {
      if (!this.borrowedBybitClient) {
        this.dedicatedBybitClient.disconnect();
      }
      this.dedicatedBybitClient = null;
    }
    this.borrowedBybitClient = false;
    this.dedicatedBybitClientMode = null;
    this.liveOneWayInitialized = false;
    this.live4hBarCache.clear();
    this.live1dBarCache.clear();
    this.live4hBackfillRetryAfter.clear();
    this.live1dBackfillRetryAfter.clear();
    this.lastPremAutoRefresh4hOpenMs = null;
    this.liveWarmupWarned4hOpen.clear();
  }

  public shutdown(): void {
    this.clearSchedulerTimer();
    this.stopLiveClient();
    this.lastTickStatus = null;
    this.lastTickError = null;
    this.consecutiveTickErrors = 0;
    activeUtaPortfolioServices.delete(this);
  }
}

export function createUtaRunNonce(): string {
  return crypto.randomBytes(4).toString('hex');
}
