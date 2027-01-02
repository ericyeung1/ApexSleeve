import crypto from 'crypto';
import type Database from 'better-sqlite3';
import type {
  AccountConnectionTestResult,
  AccountPortfolioRefreshResult,
  AccountProvisionResult,
  AccountSummary,
  AlertRule,
  BybitAccount,
  Candle,
  ChartPayload,
  CreateAlertRuleInput,
  CreateBybitAccountInput,
  DashboardState,
  ExitReason,
  FillRecord,
  FundingEvent,
  NotificationItem,
  NotificationSeverity,
  NotificationSettings,
  NotificationSource,
  OrderMode,
  OrderRecord,
  PortfolioRefreshResponse,
  Position,
  PresetName,
  StrategyActionCategory,
  StrategyActionHistoryResponse,
  StrategyActionOutcome,
  StrategyActionRecord,
  StrategyActionStats,
  SystemLog,
  Timeframe,
  TradeJournal,
  TradeRecord,
  TradingMode,
  TradingSymbol,
  UpdateAlertRuleInput,
  UpdateBybitAccountInput,
  UpdateNotificationSettingsInput,
  UpdateTradeJournalInput,
  WalletSnapshot,
  WsHealth,
} from '../../../shared/schemas/trading';
import { getNextCandleCloseMs } from '../../../shared/utils/timeframes';
import type { AppEnv } from '../../config/env';
import { MultiAgentDeskService, type UtaDeskBridge } from '../agents/agentDeskService';
import { AgentRepository } from '../agents/agentRepository';
import { evaluateAlertRules } from '../alerts/alertRuleEngine';
import { AlertRuleRepository } from '../alerts/alertRuleRepository';
import {
  AlertService,
  type AlertNotificationHookPayload,
  type ResolvedTelegramChannel,
} from '../alerts/alertService';
import {
  NotificationRepository,
  type CreateNotificationInput,
  type NotificationQueryFilters,
} from '../alerts/notificationRepository';
import { NotificationSettingsRepository } from '../alerts/notificationSettingsRepository';
import { ExecutionRepository } from '../execution/executionRepository';
import { ExecutionService, type HardenedKillSwitchReport } from '../execution/executionService';
import { TradeJournalRepository } from '../execution/tradeJournalRepository';
import { BybitV5Client } from '../market-data/bybitClient';
import type { MarketDataService } from '../market-data/marketDataService';
import type {
  CustomStrategySummary,
  StrategySpec,
} from '../../../shared/schemas/strategySpec';
import { computeSeriesIndicators } from '../strategy-engine/indicators';
import { StrategyRepository } from '../strategy-engine/strategyRepository';
import { PortfolioRepository } from '../portfolio/portfolioRepository';
import { PortfolioService } from '../portfolio/portfolioService';
import {
  computeAccountEquityShares,
  computeConsolidatedDailyReturns,
  computeConsolidatedKpis,
  computeConsolidatedMonthlyReturns,
  mergeExecutionStats,
  mergeEquityHistories,
  mergeNetSymbolExposures,
} from './accountAggregation';
import { AccountRepository, type StoredBybitAccountRow } from './accountRepository';
import {
  deriveEncryptionKey,
  encryptCredentials,
  maskApiKey,
  resolveAccountCredentials,
  type ResolvedCredentials,
} from './credentialCrypto';
import {
  formatPortfolioRefreshSummaryMessage,
  mergeConsolidatedWalletCoins,
} from './portfolioSyncMath';
import { isAccountBoundToUta } from '../uta-portfolio/utaPortfolioService';

export const CONSOLIDATED_ACCOUNT_ID = 'ALL';

interface PrivateWsStatus {
  privateWsConnected: boolean;
  privateWsAuthenticated: boolean;
  lastPrivateEventAt: number | null;
  privateReconnectCount: number;
}

export interface AccountRuntime {
  record: StoredBybitAccountRow;
  bybitClient: BybitV5Client;
  portfolioRepo: PortfolioRepository;
  execRepo: ExecutionRepository;
  agentRepo: AgentRepository;
  portfolioService: PortfolioService;
  executionService: ExecutionService;
  alertService: AlertService;
  agentDeskService: MultiAgentDeskService;
  privateWsStatus: PrivateWsStatus;
}

export interface AccountManagerHooks {
  onStateChanged: (accountId: string) => void;
  onLogAppended: (log: SystemLog) => void;
  onActionAppended?: (action: StrategyActionRecord) => void;
  onNotificationAppended?: (notification: NotificationItem) => void;
}

export interface UtaIntegrationBridge extends UtaDeskBridge {
  getLatestMmrPct(): number | null;
  listClosedTrades(filters?: {
    symbol?: string;
    side?: 'LONG' | 'SHORT';
    exitReason?: ExitReason;
    startTs?: number;
    endTs?: number;
    limit?: number;
  }): TradeRecord[];
}

function mapAlertCategoryToNotification(category: AlertNotificationHookPayload['category']): {
  source: NotificationSource;
  severity: NotificationSeverity;
} {
  switch (category) {
    case 'KILL_SWITCH':
    case 'ERROR':
      return { source: 'RISK', severity: 'CRITICAL' };
    case 'RISK':
      return { source: 'RISK', severity: 'WARN' };
    case 'AI_BRIEFING':
      return { source: 'AI_DESK', severity: 'INFO' };
    case 'DAILY_DIGEST':
      return { source: 'SYSTEM', severity: 'INFO' };
    default:
      return { source: 'SYSTEM', severity: 'INFO' };
  }
}

function slugifyAccountId(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  const suffix = crypto.randomBytes(3).toString('hex');
  return `${base || 'acct'}-${suffix}`;
}

export class AccountManager {
  private readonly accountRepo: AccountRepository;
  private readonly alertRuleRepo: AlertRuleRepository;
  private readonly notificationSettingsRepo: NotificationSettingsRepository;
  private readonly notificationRepo: NotificationRepository;
  private readonly tradeJournalRepo: TradeJournalRepository;
  private readonly strategyRepo: StrategyRepository;
  private readonly lastAlertEvalAt = new Map<string, number>();
  private publicWsDisconnectedSinceMs: number | null = null;
  private readonly privateWsDisconnectedSinceMs = new Map<string, number>();
  private alertHeartbeatTimer: NodeJS.Timeout | null = null;
  private aiDeskSchedulerTimer: NodeJS.Timeout | null = null;
  private aiDeskSchedulerBusy = false;
  private utaIntegration: UtaIntegrationBridge | null = null;
  private readonly encryptionKey: Buffer;
  private readonly runtimes = new Map<string, AccountRuntime>();
  private hooks: AccountManagerHooks = {
    onStateChanged: () => {},
    onLogAppended: () => {},
  };

  constructor(
    private readonly db: Database.Database,
    private readonly marketData: MarketDataService,
    private readonly env: AppEnv
  ) {
    this.accountRepo = new AccountRepository(db);
    this.alertRuleRepo = new AlertRuleRepository(db);
    this.notificationRepo = new NotificationRepository(db);
    this.tradeJournalRepo = new TradeJournalRepository(db);
    this.strategyRepo = new StrategyRepository(db);
    const keyMaterial =
      env.ACCOUNT_ENCRYPTION_KEY.trim() ||
      env.APP_AUTH_SECRET.trim() ||
      this.accountRepo.getOrCreateServerSecretHex('account_credential_key');
    this.encryptionKey = deriveEncryptionKey(keyMaterial);
    this.notificationSettingsRepo = new NotificationSettingsRepository(db, this.encryptionKey, {
      telegramBotToken: env.TELEGRAM_BOT_TOKEN,
      telegramChatId: env.TELEGRAM_CHAT_ID,
      discordWebhookUrl: env.DISCORD_WEBHOOK_URL,
    });
  }

  public attachUtaIntegration(bridge: UtaIntegrationBridge): void {
    this.utaIntegration = bridge;
    for (const rt of this.runtimes.values()) {
      rt.agentDeskService.setUtaBridge(bridge);
    }
  }

  public resolveTelegramChannel(): ResolvedTelegramChannel {
    return this.notificationSettingsRepo.resolveTelegramConfig();
  }

  public resolveUtaDiscordWebhook(): string {
    const defRt = this.runtimes.get(this.getDefaultAccountId());
    const defaultDiscord = defRt?.portfolioService.getConfig().discordWebhookUrl ?? '';
    return this.notificationSettingsRepo.resolveUtaDiscordWebhook(defaultDiscord);
  }

  public getNotificationSettings(): NotificationSettings {
    const defRt = this.runtimes.get(this.getDefaultAccountId());
    const defaultDiscord = defRt?.portfolioService.getConfig().discordWebhookUrl ?? '';
    return this.notificationSettingsRepo.getPublicSettings(defaultDiscord);
  }

  public updateNotificationSettings(input: UpdateNotificationSettingsInput): NotificationSettings {
    const defRt = this.runtimes.get(this.getDefaultAccountId());
    const defaultDiscord = defRt?.portfolioService.getConfig().discordWebhookUrl ?? '';
    const updated = this.notificationSettingsRepo.updateSettings(input, defaultDiscord);
    this.logToDefault(
      'INFO',
      'AlertService',
      `Updated notification channel settings (telegram=${updated.telegramEnabled ? updated.telegramSource : 'OFF'}, shareWithUta=${String(updated.shareWithUta)})`
    );
    this.hooks.onStateChanged(CONSOLIDATED_ACCOUNT_ID);
    return updated;
  }

  public recordNotification(input: CreateNotificationInput): NotificationItem {
    const item = this.notificationRepo.create(input);
    this.hooks.onNotificationAppended?.(item);
    return item;
  }

  public listNotifications(filters?: NotificationQueryFilters) {
    return this.notificationRepo.list(filters);
  }

  public getUnreadNotificationCount(): number {
    return this.notificationRepo.getUnreadCount();
  }

  public markNotificationRead(id: string): { notification: NotificationItem | null; unreadCount: number } {
    const notification = this.notificationRepo.markRead(id);
    const unreadCount = this.notificationRepo.getUnreadCount();
    this.hooks.onStateChanged(CONSOLIDATED_ACCOUNT_ID);
    return { notification, unreadCount };
  }

  public markAllNotificationsRead(): { updated: number; unreadCount: number } {
    const updated = this.notificationRepo.markAllRead();
    const unreadCount = this.notificationRepo.getUnreadCount();
    this.hooks.onStateChanged(CONSOLIDATED_ACCOUNT_ID);
    return { updated, unreadCount };
  }

  public clearAllNotifications(): { deleted: number; unreadCount: number } {
    const deleted = this.notificationRepo.clearAll();
    this.hooks.onStateChanged(CONSOLIDATED_ACCOUNT_ID);
    return { deleted, unreadCount: 0 };
  }

  public upsertTradeJournal(tradeId: string, input: UpdateTradeJournalInput): TradeJournal {
    const accountId =
      input.tradeSource === 'UTA'
        ? 'UTA_PORTFOLIO'
        : input.accountId?.trim() || this.getDefaultAccountId();
    const journal = this.tradeJournalRepo.upsert(tradeId, accountId, input);
    this.hooks.onStateChanged(CONSOLIDATED_ACCOUNT_ID);
    return journal;
  }

  public listJournalTags(): string[] {
    return this.tradeJournalRepo.listDistinctTags();
  }

  private hydrateTradesWithJournals(trades: TradeRecord[]): TradeRecord[] {
    if (trades.length === 0) return trades;
    const keys = trades.map((t) => ({
      tradeSource: t.tradeSource ?? ('ACCOUNT' as const),
      tradeId: t.id,
    }));
    const journalMap = this.tradeJournalRepo.getMapForTrades(keys);
    return trades.map((t) => {
      const src = t.tradeSource ?? 'ACCOUNT';
      return {
        ...t,
        tradeSource: src,
        journal: journalMap.get(`${src}:${t.id}`) ?? null,
      };
    });
  }

  public getStrategyRepository(): StrategyRepository {
    return this.strategyRepo;
  }

  public notifyStrategiesChanged(): void {
    this.hooks.onStateChanged(CONSOLIDATED_ACCOUNT_ID);
  }

  public async activateCustomStrategy(
    strategyId: string,
    accountId?: string,
    options?: { executeInitialSpotRebalance?: boolean }
  ): Promise<{
    strategy: CustomStrategySummary;
    notices: string[];
    accountId: string;
    provisioning: AccountProvisionResult;
  }> {
    const stored = this.strategyRepo.getById(strategyId);
    if (!stored) {
      throw new Error(`Strategy "${strategyId}" not found`);
    }
    if (!stored.valid || !stored.spec) {
      throw new Error(
        `Strategy "${strategyId}" failed validation: ${stored.lastError ?? 'invalid spec'}`
      );
    }

    const targetId =
      accountId && accountId !== CONSOLIDATED_ACCOUNT_ID && this.runtimes.has(accountId)
        ? accountId
        : this.getDefaultAccountId();
    if (isAccountBoundToUta(targetId)) {
      throw new Error(
        `Account "${targetId}" is already bound to the isolated UTA 7-Engine Portfolio (linkedApexAccountId). Unbind it or select a separate account before activating "${stored.spec.name}".`
      );
    }
    const runtime = this.getRuntime(targetId);

    const { notices } = runtime.portfolioService.activateCustomStrategy(stored.spec);
    const active = this.strategyRepo.setActive(strategyId);
    const provisioning = await runtime.portfolioService.provisionAccountForStrategy(
      stored.spec,
      options
    );
    this.hooks.onStateChanged(targetId);
    return {
      strategy: this.strategyRepo.toSummary(active),
      notices,
      accountId: targetId,
      provisioning,
    };
  }

  public async syncAccountToStrategy(
    accountId?: string,
    options?: { executeInitialSpotRebalance?: boolean }
  ): Promise<{ accountId: string; provisioning: AccountProvisionResult }> {
    const targetId =
      accountId && accountId !== CONSOLIDATED_ACCOUNT_ID && this.runtimes.has(accountId)
        ? accountId
        : this.getDefaultAccountId();
    const runtime = this.getRuntime(targetId);
    const cfg = runtime.portfolioService.getConfig();
    const activeSpec = runtime.portfolioService.getActiveCustomStrategy();

    const specForProvision = activeSpec ?? {
      id: cfg.activeCustomStrategyId ?? cfg.preset,
      name: cfg.preset,
      risk: {
        marginMode: cfg.preset === 'D34_ST34_ISO1Pct' ? ('ISOLATED' as const) : ('CROSS' as const),
      },
      spotCollateralOverlay: undefined,
    };

    const provisioning = await runtime.portfolioService.provisionAccountForStrategy(
      specForProvision,
      options
    );
    this.hooks.onStateChanged(targetId);
    return { accountId: targetId, provisioning };
  }

  public deactivateCustomStrategy(strategyId?: string, accountId?: string): string {
    const isSpecificAccount = Boolean(
      accountId && accountId !== CONSOLIDATED_ACCOUNT_ID && this.runtimes.has(accountId)
    );
    const targetId = isSpecificAccount ? accountId! : this.getDefaultAccountId();
    const targetRuntimes = isSpecificAccount
      ? [this.getRuntime(targetId)]
      : Array.from(this.runtimes.values());

    for (const rt of targetRuntimes) {
      const cfg = rt.portfolioService.getConfig();
      if (
        cfg.preset === 'CUSTOM_STRATEGY' &&
        (!strategyId || cfg.activeCustomStrategyId === strategyId)
      ) {
        rt.portfolioService.deactivateCustomStrategy('8Sleeve_Dual');
      }
    }

    const stillActiveElsewhere = Array.from(this.runtimes.values()).some((rt) => {
      const cfg = rt.portfolioService.getConfig();
      if (cfg.preset !== 'CUSTOM_STRATEGY') return false;
      return strategyId ? cfg.activeCustomStrategyId === strategyId : true;
    });
    if (!stillActiveElsewhere) {
      this.strategyRepo.deactivate(strategyId);
    }

    this.hooks.onStateChanged(targetId);
    return targetId;
  }

  public syncCustomStrategyActiveFlags(): void {
    const activeIds = new Set<string>();
    for (const rt of this.runtimes.values()) {
      const cfg = rt.portfolioService.getConfig();
      if (cfg.preset === 'CUSTOM_STRATEGY' && cfg.activeCustomStrategyId) {
        activeIds.add(cfg.activeCustomStrategyId);
      }
    }
    const repoActive = this.strategyRepo.getActive();
    if (repoActive && !activeIds.has(repoActive.id)) {
      this.strategyRepo.deactivate(repoActive.id);
      const nextActiveId = activeIds.values().next().value;
      if (nextActiveId) {
        this.strategyRepo.setActive(nextActiveId);
      }
    } else if (!repoActive && activeIds.size > 0) {
      const nextActiveId = activeIds.values().next().value;
      if (nextActiveId) {
        this.strategyRepo.setActive(nextActiveId);
      }
    }
  }

  public refreshActiveCustomStrategy(spec: StrategySpec): void {
    for (const rt of this.runtimes.values()) {
      if (rt.portfolioService.getConfig().activeCustomStrategyId === spec.id) {
        rt.portfolioService.activateCustomStrategy(spec);
      }
    }
  }

  public setHooks(hooks: AccountManagerHooks): void {
    this.hooks = hooks;
  }

  public async initializeAll(): Promise<void> {
    this.seedInitialAccountsIfEmpty();
    const accounts = this.accountRepo.listAccounts();

    for (const row of accounts) {
      const seedOverrides =
        row.id === 'sub-keltner-alpha'
          ? {
              preset: '4Coin_Keltner' as PresetName,
              riskProfile: 'AGGRESSIVE' as const,
              orderMode: 'POST_ONLY_CHASE' as OrderMode,
            }
          : undefined;
      const runtime = this.createRuntime(row, seedOverrides);
      this.runtimes.set(row.id, runtime);
    }

    for (const runtime of this.runtimes.values()) {
      const activeCustomId = runtime.portfolioService.getConfig().activeCustomStrategyId;
      if (activeCustomId) {
        const stored = this.strategyRepo.getById(activeCustomId);
        if (stored?.valid && stored.spec) {
          runtime.portfolioService.setActiveCustomStrategy(stored.spec);
        }
      }
      await runtime.portfolioService.initializePortfolio();
      if (runtime.record.mode !== 'PAPER' && runtime.bybitClient.hasCredentials()) {
        runtime.bybitClient.connectPrivateWs();
      }
    }

    this.startBackgroundMonitors();
  }

  private startBackgroundMonitors(): void {
    if (!this.alertHeartbeatTimer) {
      this.alertHeartbeatTimer = setInterval(() => {
        this.evaluateAllAccountAlertRules(Date.now());
      }, 10_000);
      this.alertHeartbeatTimer.unref();
    }

    if (!this.aiDeskSchedulerTimer) {
      this.aiDeskSchedulerTimer = setInterval(() => {
        void this.checkScheduledAiDeskReviews();
      }, 60_000);
      this.aiDeskSchedulerTimer.unref();
    }
  }

  private async checkScheduledAiDeskReviews(): Promise<void> {
    if (this.aiDeskSchedulerBusy) return;
    const now = Date.now();
    this.aiDeskSchedulerBusy = true;
    try {
      for (const rt of this.runtimes.values()) {
        const schedule = rt.agentDeskService.getSchedule();
        if (!schedule.enabled || !schedule.nextRunAt || schedule.nextRunAt > now) {
          continue;
        }
        try {
          const run = await rt.agentDeskService.runDeskReview(undefined, {
            includeUta: schedule.includeUta,
            trigger: 'SCHEDULED',
          });
          rt.agentDeskService.markScheduleExecuted(now);
          this.recordNotification({
            accountId: rt.record.id,
            accountName: rt.record.name,
            source: 'AI_DESK',
            severity: run.posture === 'DEFENSIVE' ? 'WARN' : 'INFO',
            title: `Scheduled AI Desk Review (${run.posture})`,
            message: `${run.executiveSummary.slice(0, 260)} (${run.proposals.length} proposal${run.proposals.length === 1 ? '' : 's'})`,
            meta: { runId: run.id, posture: run.posture, proposalCount: run.proposals.length },
          });
          if (schedule.autoDispatchAlerts) {
            await rt.agentDeskService.dispatchRunBriefing(run.id, rt.alertService, rt.record.name, {
              recordLocalNotification: false,
            });
          }
          this.hooks.onStateChanged(rt.record.id);
        } catch (err) {
          rt.agentDeskService.markScheduleExecuted(now);
          rt.portfolioService.log(
            'WARN',
            'AIDesk',
            `Scheduled AI Desk review failed for ${rt.record.name}: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        }
      }
    } finally {
      this.aiDeskSchedulerBusy = false;
    }
  }

  private seedInitialAccountsIfEmpty(): void {
    if (this.accountRepo.getAccountCount() > 0) {
      return;
    }

    const now = Date.now();
    const hasEnvBybit = Boolean(this.env.BYBIT_API_KEY && this.env.BYBIT_API_SECRET);
    const defaultRow: StoredBybitAccountRow = {
      id: 'default',
      name: 'Primary Desk',
      label: 'Main UTA',
      bybitUid: '',
      mode: this.env.TRADING_MODE,
      credentialSource: hasEnvBybit ? 'ENV' : 'NONE',
      envPrefix: hasEnvBybit ? 'BYBIT' : '',
      encryptedCredentials: null,
      apiKeyMasked: hasEnvBybit ? maskApiKey(this.env.BYBIT_API_KEY) : '',
      recvWindow: this.env.BYBIT_RECV_WINDOW,
      initialPaperEquity: this.env.INITIAL_PAPER_EQUITY,
      isDefault: true,
      createdAt: now,
      updatedAt: now,
    };
    this.accountRepo.insertAccount(defaultRow);

    const subRow: StoredBybitAccountRow = {
      id: 'sub-keltner-alpha',
      name: 'Keltner Alpha Sub',
      label: 'Subaccount #2',
      bybitUid: '',
      mode: 'PAPER',
      credentialSource: 'NONE',
      envPrefix: '',
      encryptedCredentials: null,
      apiKeyMasked: '',
      recvWindow: this.env.BYBIT_RECV_WINDOW,
      initialPaperEquity: 15000,
      isDefault: false,
      createdAt: now + 1,
      updatedAt: now + 1,
    };
    this.accountRepo.insertAccount(subRow);
  }

  private createRuntime(
    row: StoredBybitAccountRow,
    initialStrategy?: {
      preset?: PresetName;
      riskProfile?: 'BALANCED' | 'AGGRESSIVE' | 'CUSTOM';
      orderMode?: OrderMode;
    }
  ): AccountRuntime {
    const resolved = resolveAccountCredentials({
      credentialSource: row.credentialSource,
      envPrefix: row.envPrefix,
      encryptedCredentials: row.encryptedCredentials,
      encryptionKey: this.encryptionKey,
    });

    const privateWsStatus: PrivateWsStatus = {
      privateWsConnected: false,
      privateWsAuthenticated: false,
      lastPrivateEventAt: null,
      privateReconnectCount: 0,
    };

    const portfolioRepo = new PortfolioRepository(this.db, row.id, row.name);
    const execRepo = new ExecutionRepository(this.db, row.id, row.name);
    const agentRepo = new AgentRepository(this.db, row.id);

    const bybitClient = new BybitV5Client(
      row.mode,
      resolved.apiKey,
      resolved.apiSecret,
      row.recvWindow,
      {
        onTicker: () => {},
        onKline: () => {},
        onWsHealthChange: (patch) => {
          if (patch.privateWsConnected !== undefined) {
            privateWsStatus.privateWsConnected = patch.privateWsConnected;
          }
          if (patch.privateWsAuthenticated !== undefined) {
            privateWsStatus.privateWsAuthenticated = patch.privateWsAuthenticated;
          }
          if (patch.lastPrivateEventAt !== undefined) {
            privateWsStatus.lastPrivateEventAt = patch.lastPrivateEventAt;
          }
          if (patch.privateReconnectCount !== undefined) {
            privateWsStatus.privateReconnectCount = patch.privateReconnectCount;
          }
        },
        onLog: (level, component, message) => {
          portfolioService.log(level, `${component}[${row.name}]`, message);
        },
      }
    );

    const portfolioService = new PortfolioService(portfolioRepo, execRepo, this.marketData, {
      accountId: row.id,
      accountName: row.name,
      mode: row.mode,
      initialPaperEquity: row.initialPaperEquity,
      discordWebhookUrl: this.env.DISCORD_WEBHOOK_URL,
      telegramEnabled: Boolean(this.env.TELEGRAM_BOT_TOKEN && this.env.TELEGRAM_CHAT_ID),
      hasBybitCredentials: () => bybitClient.hasCredentials(),
      initialPreset: initialStrategy?.preset,
      initialRiskProfile: initialStrategy?.riskProfile,
      initialOrderMode: initialStrategy?.orderMode,
      onModeSwitched: async (targetMode: TradingMode) => {
        const current = this.runtimes.get(row.id);
        if (!current) return;
        current.record = {
          ...current.record,
          mode: targetMode,
          updatedAt: Date.now(),
        };
        this.accountRepo.updateAccount(current.record);
        current.bybitClient.setMode(targetMode);
        current.bybitClient.disconnectPrivateWs();
        if (targetMode !== 'PAPER' && current.bybitClient.hasCredentials()) {
          current.bybitClient.connectPrivateWs();
        }
      },
    });

    const alertService = new AlertService(
      () => portfolioService.getConfig().discordWebhookUrl,
      () => this.notificationSettingsRepo.resolveTelegramConfig(),
      '',
      (level, comp, msg) => portfolioService.log(level, comp, msg),
      (payload) => {
        const mapped = mapAlertCategoryToNotification(payload.category);
        this.recordNotification({
          accountId: row.id,
          accountName: row.name,
          source: mapped.source,
          severity: mapped.severity,
          title: payload.title,
          message: payload.details,
          meta: { category: payload.category },
        });
      }
    );

    const executionService = new ExecutionService(
      execRepo,
      this.marketData,
      bybitClient,
      alertService,
      () => portfolioService.getConfig(),
      () => portfolioService.getTotalEquity(),
      (level, comp, msg, meta) => portfolioService.log(level, comp, msg, meta)
    );

    portfolioService.attachExecutionService(executionService, {
      onStateChanged: () => this.hooks.onStateChanged(row.id),
      onLogAppended: (log) => this.hooks.onLogAppended(log),
      onActionAppended: (action) => this.hooks.onActionAppended?.(action),
    });

    executionService.setStateChangeListener(() => this.hooks.onStateChanged(row.id));

    bybitClient.setPrivateListeners({
      onPrivateOrder: (ev) => executionService.handlePrivateOrder(ev),
      onPrivateExecution: (ev) => {
        void executionService
          .handlePrivateExecution(ev)
          .then(() => {
            portfolioService.checkAndUpdateDrawdownBreaker();
            portfolioService.recordEquitySnapshot();
          })
          .catch((err) => {
            portfolioService.log(
              'ERROR',
              'PrivateWS',
              `Failed to handle private execution (${ev.symbol} ${ev.execId || 'no-exec-id'}): ${
                err instanceof Error ? err.message : String(err)
              }`
            );
          });
      },
      onPrivatePosition: (pos) => executionService.handlePrivatePosition(pos),
      onPrivateWallet: (wallet) => executionService.handlePrivateWallet(wallet),
      onPrivateReconnected: () => {
        portfolioService.log(
          'INFO',
          'Reconcile',
          `Private WS reconnected for ${row.name}; running full exchange state reconciliation`
        );
        void executionService
          .reconcileWithExchange()
          .then(() => {
            portfolioService.recordEquitySnapshot();
            this.hooks.onStateChanged(row.id);
          })
          .catch((err) => {
            portfolioService.log(
              'ERROR',
              'Reconcile',
              `Private WS reconnect reconciliation failed for ${row.name}: ${
                err instanceof Error ? err.message : String(err)
              }`
            );
          });
      },
    });

    const agentDeskService = new MultiAgentDeskService(
      agentRepo,
      portfolioService,
      executionService,
      execRepo,
      this.marketData
    );
    if (this.utaIntegration) {
      agentDeskService.setUtaBridge(this.utaIntegration);
    }
    agentDeskService.setStateChangeListener(() => this.hooks.onStateChanged(row.id));
    portfolioService.attachAgentDeskSummary(() => ({
      agentRuns: agentDeskService.getRecentRuns(12),
      pendingProposalCount: agentDeskService.getPendingProposalCount(),
    }));

    return {
      record: row,
      bybitClient,
      portfolioRepo,
      execRepo,
      agentRepo,
      portfolioService,
      executionService,
      alertService,
      agentDeskService,
      privateWsStatus,
    };
  }

  public getDefaultAccountId(): string {
    for (const rt of this.runtimes.values()) {
      if (rt.record.isDefault) return rt.record.id;
    }
    const first = this.runtimes.keys().next();
    return first.done ? 'default' : first.value;
  }

  public hasAccount(accountId: string): boolean {
    return this.runtimes.has(accountId);
  }

  public getRuntime(accountId?: string): AccountRuntime {
    const resolvedId =
      !accountId || accountId === CONSOLIDATED_ACCOUNT_ID
        ? this.getDefaultAccountId()
        : accountId;
    const rt = this.runtimes.get(resolvedId);
    if (!rt) {
      const err = new Error(`Account "${resolvedId}" not found`);
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }
    return rt;
  }

  public getAllRuntimes(): AccountRuntime[] {
    return Array.from(this.runtimes.values()).sort((a, b) => {
      if (a.record.isDefault !== b.record.isDefault) {
        return a.record.isDefault ? -1 : 1;
      }
      return a.record.createdAt - b.record.createdAt;
    });
  }

  public resolveAccountCredentialsById(accountId: string): ResolvedCredentials | null {
    const rt = this.runtimes.get(accountId);
    if (!rt) return null;
    return resolveAccountCredentials({
      credentialSource: rt.record.credentialSource,
      envPrefix: rt.record.envPrefix,
      encryptedCredentials: rt.record.encryptedCredentials,
      encryptionKey: this.encryptionKey,
    });
  }

  public async onPriceTick(symbol: TradingSymbol, price: number): Promise<boolean> {
    let closedAny = false;
    const nowMs = Date.now();
    const tickers = this.marketData.getTickers();
    for (const rt of this.runtimes.values()) {
      try {
        const closed = await rt.executionService.evaluateLiveStops(symbol, price);
        rt.portfolioService.checkAndUpdateDrawdownBreaker();
        if (closed) {
          rt.portfolioService.recordEquitySnapshot();
          closedAny = true;
        }

        const lastEval = this.lastAlertEvalAt.get(rt.record.id) ?? 0;
        if (nowMs - lastEval >= 2000) {
          const fired = this.evaluateAlertRulesForRuntime(rt, nowMs, tickers);
          if (fired) {
            closedAny = true;
          }
        }
      } catch (err) {
        rt.portfolioService.log(
          'ERROR',
          'TickLoop',
          `Price tick handling failed for ${rt.record.name} (${symbol} @ ${price}): ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }
    return closedAny;
  }

  private evaluateAllAccountAlertRules(nowMs: number): void {
    const tickers = this.marketData.getTickers();
    let anyFired = false;
    for (const rt of this.runtimes.values()) {
      if (this.evaluateAlertRulesForRuntime(rt, nowMs, tickers)) {
        anyFired = true;
      }
    }
    if (anyFired) {
      this.hooks.onStateChanged(CONSOLIDATED_ACCOUNT_ID);
    }
  }

  private evaluateAlertRulesForRuntime(
    rt: AccountRuntime,
    nowMs: number,
    tickers: ReturnType<MarketDataService['getTickers']>
  ): boolean {
    this.lastAlertEvalAt.set(rt.record.id, nowMs);
    const rules = this.alertRuleRepo.listRules(rt.record.id);
    if (rules.length === 0) return false;

    const wsHealth = this.getScopedWsHealth(rt);
    if (wsHealth.publicWsConnected) {
      this.publicWsDisconnectedSinceMs = null;
    } else if (this.publicWsDisconnectedSinceMs === null) {
      this.publicWsDisconnectedSinceMs = nowMs;
    }

    const expectsPrivateWs = rt.record.mode !== 'PAPER' && rt.bybitClient.hasCredentials();
    if (!expectsPrivateWs || wsHealth.privateWsConnected) {
      this.privateWsDisconnectedSinceMs.delete(rt.record.id);
    } else if (!this.privateWsDisconnectedSinceMs.has(rt.record.id)) {
      this.privateWsDisconnectedSinceMs.set(rt.record.id, nowMs);
    }

    const pubDiscSec = this.publicWsDisconnectedSinceMs
      ? (nowMs - this.publicWsDisconnectedSinceMs) / 1000
      : 0;
    const privDiscSince = this.privateWsDisconnectedSinceMs.get(rt.record.id);
    const privDiscSec = privDiscSince ? (nowMs - privDiscSince) / 1000 : 0;
    const wsDisconnectedSec = Math.max(pubDiscSec, privDiscSec);

    const fundingRates: Partial<Record<string, number>> = {};
    for (const sym of Object.keys(tickers) as TradingSymbol[]) {
      const snap = this.marketData.getFundingSnapshot(sym);
      if (snap && Number.isFinite(snap.latestRate)) {
        fundingRates[sym] = snap.latestRate;
      }
    }

    const wallet = rt.executionService.getWalletSnapshot();
    const utaMmr = this.utaIntegration?.getLatestMmrPct() ?? null;
    const mmrSamples = [wallet.accountMmRatePct, utaMmr].filter(
      (v): v is number => typeof v === 'number' && Number.isFinite(v)
    );
    const currentMmrPct = mmrSamples.length > 0 ? Math.max(...mmrSamples) : null;

    const positions = rt.execRepo.getPositions((sym) => this.marketData.getPrice(sym));
    const dayStart = rt.portfolioService.getDayStartEquity();
    const currentEq = rt.portfolioService.getTotalEquity();
    const currentDdPct =
      dayStart > 0 ? Math.max(0, Number((((dayStart - currentEq) / dayStart) * 100).toFixed(2))) : 0;

    const events = evaluateAlertRules({
      rules,
      tickers,
      currentDrawdownPct: currentDdPct,
      nowMs,
      fundingRates,
      currentMmrPct,
      wsDisconnectedSec,
      positions,
    });

    if (events.length === 0) return false;

    for (const ev of events) {
      this.alertRuleRepo.markTriggered(ev.rule.id, nowMs);
      rt.portfolioService.log('RISK', 'AlertRule', `[${rt.record.name}] ${ev.message}`, {
        ruleId: ev.rule.id,
        ruleType: ev.rule.ruleType,
        symbol: ev.symbol ?? ev.rule.symbol,
        threshold: ev.rule.threshold,
        observedValue: ev.observedValue,
      });
      this.recordNotification({
        accountId: rt.record.id,
        accountName: rt.record.name,
        source: 'ALERT_RULE',
        severity:
          ev.rule.ruleType === 'DRAWDOWN_ABOVE' ||
          ev.rule.ruleType === 'MMR_ABOVE' ||
          ev.rule.ruleType === 'WS_DISCONNECT'
            ? 'CRITICAL'
            : 'WARN',
        title: `[${rt.record.name}] ${ev.title}`,
        message: ev.message,
        symbol: ev.symbol ?? ev.rule.symbol,
        meta: {
          ruleId: ev.rule.id,
          ruleType: ev.rule.ruleType,
          threshold: ev.rule.threshold,
          observedValue: ev.observedValue,
        },
      });
      void rt.alertService
        .sendAlert('RISK', `[${rt.record.name}] ${ev.title}`, ev.message, {
          recordLocalNotification: false,
        })
        .catch((err) => {
          rt.portfolioService.log(
            'WARN',
            'AlertRule',
            `Failed to dispatch alert rule notification: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        });
    }
    return true;
  }

  public onCandleClosed(candle: Candle): void {
    for (const rt of this.runtimes.values()) {
      void rt.portfolioService.onConfirmedClosedCandle(candle).catch((err) => {
        rt.portfolioService.log(
          'ERROR',
          'CandleLoop',
          `Confirmed candle evaluation failed for ${rt.record.name} (${candle.symbol} ${candle.timeframe}): ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      });
    }
  }

  public logToDefault(
    level: 'INFO' | 'WARN' | 'ERROR',
    component: string,
    message: string
  ): void {
    const def = this.runtimes.get(this.getDefaultAccountId());
    if (def) {
      def.portfolioService.log(level, component, message);
    } else {
      console.log(`[${level}] ${component}: ${message}`);
    }
  }

  private toPublicAccount(rt: AccountRuntime): BybitAccount {
    const resolved = resolveAccountCredentials({
      credentialSource: rt.record.credentialSource,
      envPrefix: rt.record.envPrefix,
      encryptedCredentials: rt.record.encryptedCredentials,
      encryptionKey: this.encryptionKey,
    });
    return {
      id: rt.record.id,
      name: rt.record.name,
      label: rt.record.label,
      bybitUid: rt.record.bybitUid,
      mode: rt.portfolioService.getConfig().mode,
      credentialSource: rt.record.credentialSource,
      envPrefix: rt.record.envPrefix,
      apiKeyMasked: resolved.apiKeyMasked || rt.record.apiKeyMasked,
      hasCredentials: resolved.hasCredentials,
      recvWindow: rt.record.recvWindow,
      initialPaperEquity: rt.record.initialPaperEquity,
      isDefault: rt.record.isDefault,
      createdAt: rt.record.createdAt,
      updatedAt: rt.record.updatedAt,
    };
  }

  public getAccountSummaries(): AccountSummary[] {
    const raw = this.getAllRuntimes().map((rt) => {
      const pub = this.toPublicAccount(rt);
      const cfg = rt.portfolioService.getConfig();
      const kpis = rt.portfolioService.computeKpis();
      const sleeves = rt.execRepo.getSleeves();
      const positions = rt.execRepo.getPositions((sym) => this.marketData.getPrice(sym));
      const realizedPnl = Number(
        sleeves.reduce((sum, s) => sum + s.realizedPnl, 0).toFixed(2)
      );

      const walletSnap = rt.execRepo.getWalletSnapshot();

      return {
        ...pub,
        totalEquity: kpis.totalEquity,
        startingEquity: kpis.startingEquity,
        dailyPnl: kpis.dailyPnl,
        dailyPnlPct: kpis.dailyPnlPct,
        unrealizedPnl: kpis.unrealizedPnl,
        realizedPnl,
        cumulativeFundingUsdt: kpis.cumulativeFundingUsdt,
        activeGrossLeverage: kpis.activeGrossLeverage,
        winRatePct: kpis.winRatePct,
        profitFactor: kpis.profitFactor,
        totalTrades: kpis.totalTrades,
        openPositionCount: positions.length,
        enabledSleeveCount: sleeves.filter((s) => s.enabled).length,
        totalSleeveCount: sleeves.length,
        preset: cfg.preset,
        riskProfile: cfg.riskProfile,
        orderMode: cfg.orderMode,
        botPaused: cfg.botPaused,
        dailyDrawdownTripped: cfg.dailyDrawdownTripped,
        privateWsConnected: rt.privateWsStatus.privateWsConnected,
        privateWsAuthenticated: rt.privateWsStatus.privateWsAuthenticated,
        lastSyncedAt: walletSnap?.updatedAt ?? null,
      };
    });

    return computeAccountEquityShares(raw);
  }

  private getScopedWsHealth(rt: AccountRuntime | null): WsHealth {
    const base = this.marketData.getWsHealth();
    if (!rt) {
      const runtimes = this.getAllRuntimes();
      const anyPrivConn = runtimes.some((r) => r.privateWsStatus.privateWsConnected);
      const anyPrivAuth = runtimes.some((r) => r.privateWsStatus.privateWsAuthenticated);
      const lastEvents = runtimes
        .map((r) => r.privateWsStatus.lastPrivateEventAt)
        .filter((v): v is number => v !== null);
      return {
        ...base,
        privateWsConnected: anyPrivConn,
        privateWsAuthenticated: anyPrivAuth,
        lastPrivateEventAt: lastEvents.length > 0 ? Math.max(...lastEvents) : null,
        privateReconnectCount: runtimes.reduce(
          (sum, r) => sum + r.privateWsStatus.privateReconnectCount,
          0
        ),
      };
    }
    return {
      ...base,
      privateWsConnected: rt.privateWsStatus.privateWsConnected,
      privateWsAuthenticated: rt.privateWsStatus.privateWsAuthenticated,
      lastPrivateEventAt: rt.privateWsStatus.lastPrivateEventAt,
      privateReconnectCount: rt.privateWsStatus.privateReconnectCount,
    };
  }

  public getDashboardState(accountId?: string): DashboardState {
    const summaries = this.getAccountSummaries();
    const target = !accountId || accountId === CONSOLIDATED_ACCOUNT_ID
      ? CONSOLIDATED_ACCOUNT_ID
      : this.runtimes.has(accountId)
        ? accountId
        : CONSOLIDATED_ACCOUNT_ID;

    if (target !== CONSOLIDATED_ACCOUNT_ID) {
      const rt = this.getRuntime(target);
      const baseState = rt.portfolioService.getDashboardState();
      return {
        ...baseState,
        recentTrades: this.hydrateTradesWithJournals(baseState.recentTrades),
        selectedAccountId: rt.record.id,
        selectedAccountName: rt.record.name,
        isConsolidated: false,
        activeAccount: this.toPublicAccount(rt),
        accounts: summaries,
        wsHealth: this.getScopedWsHealth(rt),
        alertRules: this.listAlertRules(rt.record.id),
        customStrategies: this.strategyRepo.listSummaries(),
        unreadNotificationCount: this.notificationRepo.getUnreadCount(),
      };
    }

    // Consolidated All-Accounts Portfolio State
    const runtimes = this.getAllRuntimes();
    const defaultRt = this.getRuntime(this.getDefaultAccountId());

    const allSleeves = runtimes.flatMap((rt) => {
      const positions = rt.execRepo.getPositions((sym) => this.marketData.getPrice(sym));
      const posBySleeve = new Map(positions.map((p) => [p.sleeveId, p]));
      return rt.execRepo.getSleeves().map((s) => ({
        ...s,
        unrealizedPnl: posBySleeve.get(s.id)?.unrealizedPnl ?? 0,
      }));
    });

    const allPositions: Position[] = runtimes
      .flatMap((rt) => rt.execRepo.getPositions((sym) => this.marketData.getPrice(sym)))
      .sort((a, b) => b.openedAt - a.openedAt);

    const allOrders: OrderRecord[] = runtimes
      .flatMap((rt) => rt.execRepo.getRecentOrders(60))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 120);

    const allFills: FillRecord[] = runtimes
      .flatMap((rt) => rt.execRepo.getRecentFills(120))
      .sort((a, b) => b.filledAt - a.filledAt);

    const allFunding: FundingEvent[] = runtimes
      .flatMap((rt) => rt.execRepo.getFundingEvents(60))
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, 100);

    const allTrades: TradeRecord[] = runtimes
      .flatMap((rt) => rt.execRepo.getTrades({ limit: 400 }))
      .sort((a, b) => b.closedAt - a.closedAt);

    const allLogs: SystemLog[] = runtimes
      .flatMap((rt) => rt.portfolioRepo.getRecentLogs(60))
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, 120);

    const mergedHistory = mergeEquityHistories(
      runtimes.map((rt) => rt.portfolioRepo.getEquityHistory(200)),
      200
    );

    const nowMs = Date.now();
    const activeTimeframes = runtimes.map((rt) => rt.portfolioService.getPrimaryTimeframe());
    const nextCandleCloseMs =
      activeTimeframes.length > 0
        ? Math.min(...activeTimeframes.map((tf) => getNextCandleCloseMs(nowMs, tf)))
        : getNextCandleCloseMs(nowMs, '4H');

    const kpis = computeConsolidatedKpis({
      summaries,
      allPositions,
      allTrades,
      mergedHistory,
      nextCandleCloseMs,
    });

    const wallets = runtimes.map((rt) => rt.executionService.getWalletSnapshot());
    const anyLiveWallet = wallets.some((w) => w.source === 'BYBIT_UNIFIED');
    const btcSpotQtySum = wallets.reduce((s, w) => s + (w.btcSpotQty ?? 0), 0);
    const btcSpotValSum = wallets.reduce((s, w) => s + (w.btcSpotValueUsdt ?? 0), 0);
    const usdtWalletSum = wallets.reduce((s, w) => s + (w.usdtWalletBalance ?? 0), 0);
    const usdtBorrowSum = wallets.reduce((s, w) => s + (w.usdtBorrowBalance ?? 0), 0);
    const ratioSamples = wallets.filter((w) => typeof w.collateralValueRatio === 'number');
    const avgCollateralRatio =
      ratioSamples.length > 0
        ? Number(
            (
              ratioSamples.reduce((s, w) => s + (w.collateralValueRatio ?? 0), 0) /
              ratioSamples.length
            ).toFixed(4)
          )
        : undefined;
    const aprSamples = wallets
      .map((w) => w.estimatedBorrowAprPct)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const maxBorrowApr = aprSamples.length > 0 ? Math.max(...aprSamples) : undefined;
    const anyCollateralTelemetry = wallets.some(
      (w) =>
        w.btcSpotQty !== undefined ||
        w.usdtBorrowBalance !== undefined ||
        w.collateralValueRatio !== undefined
    );
    const mergedCoins = mergeConsolidatedWalletCoins(wallets);
    const imRateSamples = wallets
      .map((w) => w.accountImRatePct)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const mmRateSamples = wallets
      .map((w) => w.accountMmRatePct)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const maintMarginSamples = wallets
      .map((w) => w.totalMaintenanceMarginUsdt)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const latestWalletUpdate = wallets.reduce((max, w) => Math.max(max, w.updatedAt || 0), 0);

    const consolidatedWallet: WalletSnapshot = {
      source: anyLiveWallet ? 'BYBIT_UNIFIED' : 'PAPER_LEDGER',
      totalEquityUsdt: Number(wallets.reduce((s, w) => s + w.totalEquityUsdt, 0).toFixed(2)),
      availableBalanceUsdt: Number(
        wallets.reduce((s, w) => s + w.availableBalanceUsdt, 0).toFixed(2)
      ),
      totalMarginBalanceUsdt: Number(
        wallets.reduce((s, w) => s + w.totalMarginBalanceUsdt, 0).toFixed(2)
      ),
      cumulativeFundingUsdt: Number(
        wallets.reduce((s, w) => s + w.cumulativeFundingUsdt, 0).toFixed(4)
      ),
      ...(mergedCoins.length > 0 ? { coins: mergedCoins } : {}),
      ...(anyCollateralTelemetry
        ? {
            btcSpotQty: Number(btcSpotQtySum.toFixed(6)),
            btcSpotValueUsdt: Number(btcSpotValSum.toFixed(2)),
            collateralValueRatio: avgCollateralRatio,
            usdtWalletBalance: Number(usdtWalletSum.toFixed(2)),
            usdtBorrowBalance: Number(usdtBorrowSum.toFixed(2)),
            estimatedBorrowAprPct: maxBorrowApr,
          }
        : {}),
      ...(imRateSamples.length > 0 ? { accountImRatePct: Math.max(...imRateSamples) } : {}),
      ...(mmRateSamples.length > 0 ? { accountMmRatePct: Math.max(...mmRateSamples) } : {}),
      ...(maintMarginSamples.length > 0
        ? {
            totalMaintenanceMarginUsdt: Number(
              maintMarginSamples.reduce((s, v) => s + v, 0).toFixed(2)
            ),
          }
        : {}),
      updatedAt: latestWalletUpdate || Date.now(),
    };

    const totalActiveAlgos = runtimes.reduce(
      (sum, rt) => sum + rt.executionService.getActiveAlgoCount(),
      0
    );

    const defaultAgentRuns = defaultRt.agentDeskService.getRecentRuns(12);
    const totalPendingProposals = runtimes.reduce(
      (sum, rt) => sum + rt.agentDeskService.getPendingProposalCount(),
      0
    );

    return {
      selectedAccountId: CONSOLIDATED_ACCOUNT_ID,
      selectedAccountName: `All Accounts (${runtimes.length})`,
      isConsolidated: true,
      activeAccount: null,
      accounts: summaries,
      config: defaultRt.portfolioService.getConfig(),
      kpis,
      wallet: consolidatedWallet,
      wsHealth: this.getScopedWsHealth(null),
      tickers: this.marketData.getTickers(),
      orderbooks: this.marketData.getOrderbooks(),
      sleeves: allSleeves,
      positions: allPositions,
      netExposures: mergeNetSymbolExposures(
        runtimes.map((rt) => rt.executionService.getNetSymbolExposures())
      ),
      recentOrders: allOrders,
      recentFills: allFills.slice(0, 120),
      executionStats: mergeExecutionStats(allFills, totalActiveAlgos),
      fundingEvents: allFunding,
      recentTrades: this.hydrateTradesWithJournals(allTrades.slice(0, 150)),
      equityHistory: mergedHistory,
      monthlyReturns: computeConsolidatedMonthlyReturns(allTrades, kpis.startingEquity),
      dailyReturns: computeConsolidatedDailyReturns(allTrades, kpis.startingEquity),
      recentLogs: allLogs,
      agentRuns: defaultAgentRuns,
      pendingProposalCount: totalPendingProposals,
      alertRules: this.listAlertRules(CONSOLIDATED_ACCOUNT_ID),
      customStrategies: this.strategyRepo.listSummaries(),
      unreadNotificationCount: this.notificationRepo.getUnreadCount(),
      serverTime: Date.now(),
    };
  }

  public getTickerUpdatePayload(accountId?: string) {
    const summaries = this.getAccountSummaries();
    const target =
      !accountId || accountId === CONSOLIDATED_ACCOUNT_ID
        ? CONSOLIDATED_ACCOUNT_ID
        : this.runtimes.has(accountId)
          ? accountId
          : CONSOLIDATED_ACCOUNT_ID;

    if (target !== CONSOLIDATED_ACCOUNT_ID) {
      const rt = this.getRuntime(target);
      const positions = rt.execRepo.getPositions((sym) => this.marketData.getPrice(sym));
      return {
        selectedAccountId: rt.record.id,
        accounts: summaries,
        tickers: this.marketData.getTickers(),
        orderbooks: this.marketData.getOrderbooks(),
        positions,
        kpis: rt.portfolioService.computeKpis(),
        wsHealth: this.getScopedWsHealth(rt),
        serverTime: Date.now(),
      };
    }

    const runtimes = this.getAllRuntimes();
    const allPositions: Position[] = runtimes
      .flatMap((rt) => rt.execRepo.getPositions((sym) => this.marketData.getPrice(sym)))
      .sort((a, b) => b.openedAt - a.openedAt);
    const allTrades: TradeRecord[] = runtimes
      .flatMap((rt) => rt.execRepo.getTrades({ limit: 400 }))
      .sort((a, b) => b.closedAt - a.closedAt);
    const mergedHistory = mergeEquityHistories(
      runtimes.map((rt) => rt.portfolioRepo.getEquityHistory(200)),
      200
    );

    const nowMs = Date.now();
    const activeTimeframes = runtimes.map((rt) => rt.portfolioService.getPrimaryTimeframe());
    const nextCandleCloseMs =
      activeTimeframes.length > 0
        ? Math.min(...activeTimeframes.map((tf) => getNextCandleCloseMs(nowMs, tf)))
        : getNextCandleCloseMs(nowMs, '4H');

    const kpis = computeConsolidatedKpis({
      summaries,
      allPositions,
      allTrades,
      mergedHistory,
      nextCandleCloseMs,
    });

    return {
      selectedAccountId: CONSOLIDATED_ACCOUNT_ID,
      accounts: summaries,
      tickers: this.marketData.getTickers(),
      orderbooks: this.marketData.getOrderbooks(),
      positions: allPositions,
      kpis,
      wsHealth: this.getScopedWsHealth(null),
      serverTime: Date.now(),
    };
  }

  public getChartPayload(
    symbol: TradingSymbol,
    timeframe?: Timeframe,
    accountId?: string
  ): ChartPayload {
    if (accountId && accountId !== CONSOLIDATED_ACCOUNT_ID && this.runtimes.has(accountId)) {
      return this.getRuntime(accountId).portfolioService.getChartPayload(symbol, timeframe);
    }

    const defaultRt = this.getRuntime(this.getDefaultAccountId());
    const effectiveTf =
      timeframe ??
      (symbol === 'BTCUSDT' ? defaultRt.portfolioService.getConfig().btcTimeframeOverride : '4H');
    const candles = this.marketData.getCandles(symbol, effectiveTf, 260);
    const indicators = computeSeriesIndicators(candles);
    const runtimes = this.getAllRuntimes();
    const activePositions = runtimes
      .flatMap((rt) =>
        rt.execRepo
          .getPositions((sym) => this.marketData.getPrice(sym))
          .filter((p) => p.symbol === symbol)
      )
      .sort((a, b) => b.openedAt - a.openedAt);
    const trades = runtimes
      .flatMap((rt) => rt.execRepo.getTrades({ symbol, limit: 60 }))
      .sort((a, b) => b.closedAt - a.closedAt)
      .slice(0, 120);

    return {
      accountId: CONSOLIDATED_ACCOUNT_ID,
      symbol,
      timeframe: effectiveTf,
      candles,
      indicators,
      activePositions,
      trades,
    };
  }

  public getTrades(filters?: {
    accountId?: string;
    symbol?: TradingSymbol;
    side?: 'LONG' | 'SHORT';
    exitReason?: ExitReason;
    startTs?: number;
    endTs?: number;
    tag?: string;
    reviewed?: 'ALL' | 'REVIEWED' | 'UNREVIEWED';
    search?: string;
    includeUta?: boolean;
    limit?: number;
  }): TradeRecord[] {
    const limit = filters?.limit ?? 200;
    let combined: TradeRecord[] = [];

    if (filters?.accountId === 'UTA_PORTFOLIO') {
      combined = this.utaIntegration
        ? this.utaIntegration.listClosedTrades({
            symbol: filters.symbol,
            side: filters.side,
            exitReason: filters.exitReason,
            startTs: filters.startTs,
            endTs: filters.endTs,
            limit,
          })
        : [];
    } else if (filters?.accountId && filters.accountId !== CONSOLIDATED_ACCOUNT_ID) {
      combined = this.getRuntime(filters.accountId).execRepo.getTrades({
        symbol: filters.symbol,
        side: filters.side,
        limit: Math.max(limit, 400),
      });
    } else {
      combined = this.getAllRuntimes().flatMap((rt) =>
        rt.execRepo.getTrades({
          symbol: filters?.symbol,
          side: filters?.side,
          limit: Math.max(limit, 400),
        })
      );
      if (filters?.includeUta && this.utaIntegration) {
        combined = combined.concat(
          this.utaIntegration.listClosedTrades({
            symbol: filters.symbol,
            side: filters.side,
            exitReason: filters.exitReason,
            startTs: filters.startTs,
            endTs: filters.endTs,
            limit: Math.max(limit, 400),
          })
        );
      }
    }

    let hydrated = this.hydrateTradesWithJournals(combined);

    if (filters?.exitReason) {
      hydrated = hydrated.filter((t) => t.exitReason === filters.exitReason);
    }
    if (typeof filters?.startTs === 'number' && Number.isFinite(filters.startTs)) {
      hydrated = hydrated.filter((t) => t.closedAt >= filters.startTs!);
    }
    if (typeof filters?.endTs === 'number' && Number.isFinite(filters.endTs)) {
      hydrated = hydrated.filter((t) => t.closedAt <= filters.endTs!);
    }
    if (filters?.tag) {
      const targetTag = filters.tag.trim().toLowerCase();
      hydrated = hydrated.filter((t) =>
        (t.journal?.tags ?? []).some((tag) => tag.toLowerCase() === targetTag)
      );
    }
    if (filters?.reviewed === 'REVIEWED') {
      hydrated = hydrated.filter((t) => Boolean(t.journal?.reviewedAt));
    } else if (filters?.reviewed === 'UNREVIEWED') {
      hydrated = hydrated.filter((t) => !t.journal?.reviewedAt);
    }
    if (filters?.search) {
      const q = filters.search.trim().toLowerCase();
      if (q) {
        hydrated = hydrated.filter(
          (t) =>
            t.symbol.toLowerCase().includes(q) ||
            t.sleeveId.toLowerCase().includes(q) ||
            (t.accountName ?? '').toLowerCase().includes(q) ||
            t.exitReason.toLowerCase().includes(q) ||
            (t.journal?.notes ?? '').toLowerCase().includes(q) ||
            (t.journal?.tags ?? []).some((tag) => tag.toLowerCase().includes(q))
        );
      }
    }

    return hydrated.sort((a, b) => b.closedAt - a.closedAt).slice(0, limit);
  }

  public getOrdersAndFills(accountId?: string, limit: number = 100) {
    if (accountId && accountId !== CONSOLIDATED_ACCOUNT_ID) {
      const rt = this.getRuntime(accountId);
      return {
        orders: rt.execRepo.getRecentOrders(limit),
        fills: rt.execRepo.getRecentFills(limit),
        executionStats: rt.executionService.getExecutionStats(),
        netExposures: rt.executionService.getNetSymbolExposures(),
        wallet: rt.executionService.getWalletSnapshot(),
      };
    }
    const state = this.getDashboardState(CONSOLIDATED_ACCOUNT_ID);
    return {
      orders: state.recentOrders.slice(0, limit),
      fills: state.recentFills.slice(0, limit),
      executionStats: state.executionStats,
      netExposures: state.netExposures,
      wallet: state.wallet,
    };
  }

  public getFunding(accountId?: string, limit: number = 100) {
    if (accountId && accountId !== CONSOLIDATED_ACCOUNT_ID) {
      const rt = this.getRuntime(accountId);
      return {
        fundingEvents: rt.execRepo.getFundingEvents(limit),
        cumulativeFundingUsdt: rt.execRepo.getCumulativeFundingUsdt(),
      };
    }
    const state = this.getDashboardState(CONSOLIDATED_ACCOUNT_ID);
    return {
      fundingEvents: state.fundingEvents.slice(0, limit),
      cumulativeFundingUsdt: state.kpis.cumulativeFundingUsdt,
    };
  }

  public getLogs(accountId?: string, limit: number = 120): SystemLog[] {
    if (accountId && accountId !== CONSOLIDATED_ACCOUNT_ID) {
      return this.getRuntime(accountId).portfolioRepo.getRecentLogs(limit);
    }
    return this.getAllRuntimes()
      .flatMap((rt) => rt.portfolioRepo.getRecentLogs(limit))
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, limit);
  }

  public getStrategyActions(filters?: {
    accountId?: string;
    category?: StrategyActionCategory;
    outcome?: StrategyActionOutcome;
    symbol?: string;
    search?: string;
    limit?: number;
    offset?: number;
  }): StrategyActionHistoryResponse {
    const scope =
      filters?.accountId && filters.accountId !== CONSOLIDATED_ACCOUNT_ID && this.runtimes.has(filters.accountId)
        ? filters.accountId
        : CONSOLIDATED_ACCOUNT_ID;

    if (scope !== CONSOLIDATED_ACCOUNT_ID) {
      const rt = this.getRuntime(scope);
      const { total, actions } = rt.portfolioRepo.getStrategyActions(filters);
      const stats = rt.portfolioRepo.getStrategyActionStats();
      return { accountId: scope, total, stats, actions };
    }

    const runtimes = this.getAllRuntimes();
    const limit = Math.max(1, Math.min(500, filters?.limit ?? 150));
    const offset = Math.max(0, filters?.offset ?? 0);
    const perAccountFetch = Math.min(500, limit + offset);

    let total = 0;
    const mergedActions: StrategyActionRecord[] = [];
    const uniqueCoins = new Set<string>();
    const stats: StrategyActionStats = {
      totalEvents: 0,
      scansCount: 0,
      entriesCount: 0,
      exitsCount: 0,
      skippedCount: 0,
      rebalancesCount: 0,
      riskCount: 0,
      uniqueCoinsScanned: 0,
      lastActionAt: null,
    };

    for (const rt of runtimes) {
      const res = rt.portfolioRepo.getStrategyActions({
        category: filters?.category,
        outcome: filters?.outcome,
        symbol: filters?.symbol,
        search: filters?.search,
        limit: perAccountFetch,
        offset: 0,
      });
      total += res.total;
      mergedActions.push(...res.actions);
      const s = rt.portfolioRepo.getStrategyActionStats();
      stats.totalEvents += s.totalEvents;
      stats.scansCount += s.scansCount;
      stats.entriesCount += s.entriesCount;
      stats.exitsCount += s.exitsCount;
      stats.skippedCount += s.skippedCount;
      stats.rebalancesCount += s.rebalancesCount;
      stats.riskCount += s.riskCount;
      if (s.lastActionAt !== null && (stats.lastActionAt === null || s.lastActionAt > stats.lastActionAt)) {
        stats.lastActionAt = s.lastActionAt;
      }
      for (const act of res.actions) {
        if (act.symbol) uniqueCoins.add(act.symbol);
        for (const sym of act.symbolsScanned) uniqueCoins.add(sym);
      }
    }

    mergedActions.sort((a, b) => (b.timestamp !== a.timestamp ? b.timestamp - a.timestamp : b.id - a.id));
    stats.uniqueCoinsScanned = uniqueCoins.size;

    return {
      accountId: CONSOLIDATED_ACCOUNT_ID,
      total,
      stats,
      actions: mergedActions.slice(offset, offset + limit),
    };
  }

  public async runStrategyScanSnapshot(accountId?: string): Promise<StrategyActionRecord[]> {
    const targets =
      !accountId || accountId === CONSOLIDATED_ACCOUNT_ID
        ? this.getAllRuntimes()
        : [this.getRuntime(accountId)];
    const records: StrategyActionRecord[] = [];
    for (const rt of targets) {
      const rec = await rt.portfolioService.runStrategyScanSnapshot();
      records.push(rec);
    }
    return records;
  }

  public async createAccount(input: CreateBybitAccountInput): Promise<AccountSummary> {
    if (input.mode === 'MAINNET' && input.confirmationText !== 'ENABLE MAINNET') {
      throw new Error('Explicit confirmation text "ENABLE MAINNET" is required to create a MAINNET account');
    }

    let encryptedCredentials: string | null = null;
    let apiKeyMasked = '';
    let envPrefix = '';

    if (input.credentialSource === 'STORED') {
      const apiKey = input.apiKey?.trim() ?? '';
      const apiSecret = input.apiSecret?.trim() ?? '';
      if (!apiKey || !apiSecret) {
        throw new Error('Both Bybit API Key and API Secret are required when using Stored Credentials');
      }
      encryptedCredentials = encryptCredentials({ apiKey, apiSecret }, this.encryptionKey);
      apiKeyMasked = maskApiKey(apiKey);
    } else if (input.credentialSource === 'ENV') {
      envPrefix = input.envPrefix.trim();
      if (!envPrefix) {
        throw new Error('Environment variable prefix (e.g. BYBIT_SUB1) is required for ENV credentials');
      }
      const resolved = resolveAccountCredentials({
        credentialSource: 'ENV',
        envPrefix,
        encryptedCredentials: null,
        encryptionKey: this.encryptionKey,
      });
      apiKeyMasked = resolved.apiKeyMasked;
      if (input.mode !== 'PAPER' && !resolved.hasCredentials) {
        throw new Error(
          `Environment variables ${envPrefix}_API_KEY and ${envPrefix}_API_SECRET are not set on the server`
        );
      }
    } else if (input.mode !== 'PAPER') {
      throw new Error(
        `${input.mode} accounts require either Stored Credentials or an Environment Variable prefix`
      );
    }

    const now = Date.now();
    const id = slugifyAccountId(input.name);
    const row: StoredBybitAccountRow = {
      id,
      name: input.name.trim(),
      label: input.label.trim(),
      bybitUid: input.bybitUid.trim(),
      mode: input.mode,
      credentialSource: input.credentialSource,
      envPrefix,
      encryptedCredentials,
      apiKeyMasked,
      recvWindow: input.recvWindow,
      initialPaperEquity: input.initialPaperEquity,
      isDefault: this.runtimes.size === 0,
      createdAt: now,
      updatedAt: now,
    };

    this.accountRepo.insertAccount(row);
    const runtime = this.createRuntime(row, {
      preset: input.preset,
      riskProfile: input.riskProfile,
      orderMode: input.orderMode,
    });
    this.runtimes.set(id, runtime);

    await runtime.portfolioService.initializePortfolio();
    if (row.mode !== 'PAPER' && runtime.bybitClient.hasCredentials()) {
      runtime.bybitClient.connectPrivateWs();
      await this.refreshAccountPortfolio(id).catch(() => undefined);
    }

    runtime.portfolioService.log(
      'INFO',
      'Accounts',
      `Configured Bybit account "${row.name}" (${row.mode}, ${input.preset}, ${input.orderMode})`
    );
    this.hooks.onStateChanged(id);

    const summary = this.getAccountSummaries().find((a) => a.id === id);
    if (!summary) {
      throw new Error('Failed to load newly created account summary');
    }
    return summary;
  }

  public async updateAccount(
    accountId: string,
    input: UpdateBybitAccountInput
  ): Promise<AccountSummary> {
    const rt = this.getRuntime(accountId);
    const prev = rt.record;

    const nextMode = input.mode ?? prev.mode;
    if (
      nextMode === 'MAINNET' &&
      prev.mode !== 'MAINNET' &&
      input.confirmationText !== 'ENABLE MAINNET'
    ) {
      throw new Error('Explicit confirmation text "ENABLE MAINNET" is required to switch to MAINNET');
    }

    const nextSource = input.credentialSource ?? prev.credentialSource;
    let nextEnvPrefix = input.envPrefix !== undefined ? input.envPrefix.trim() : prev.envPrefix;
    let nextEncrypted = prev.encryptedCredentials;
    let nextMasked = prev.apiKeyMasked;

    if (input.clearStoredCredentials) {
      nextEncrypted = null;
      nextMasked = '';
    }

    if (nextSource === 'NONE') {
      nextEnvPrefix = '';
      nextEncrypted = null;
      nextMasked = '';
    } else if (nextSource === 'ENV') {
      nextEncrypted = null;
      if (!nextEnvPrefix) {
        throw new Error('Environment variable prefix is required for ENV credentials');
      }
      const envCheck = resolveAccountCredentials({
        credentialSource: 'ENV',
        envPrefix: nextEnvPrefix,
        encryptedCredentials: null,
        encryptionKey: this.encryptionKey,
      });
      nextMasked = envCheck.apiKeyMasked;
    } else if (nextSource === 'STORED') {
      nextEnvPrefix = '';
      const hasNewKey = Boolean(input.apiKey?.trim());
      const hasNewSecret = Boolean(input.apiSecret?.trim());
      if (hasNewKey !== hasNewSecret) {
        throw new Error('Provide both API Key and API Secret together when rotating credentials');
      }
      if (hasNewKey && hasNewSecret) {
        nextEncrypted = encryptCredentials(
          { apiKey: input.apiKey!.trim(), apiSecret: input.apiSecret!.trim() },
          this.encryptionKey
        );
        nextMasked = maskApiKey(input.apiKey!.trim());
      } else if (!nextEncrypted) {
        throw new Error('Both Bybit API Key and API Secret are required when enabling Stored Credentials');
      }
    }

    const resolvedNext = resolveAccountCredentials({
      credentialSource: nextSource,
      envPrefix: nextEnvPrefix,
      encryptedCredentials: nextEncrypted,
      encryptionKey: this.encryptionKey,
    });

    if (nextMode !== 'PAPER' && !resolvedNext.hasCredentials) {
      throw new Error(
        `Cannot set account "${input.name ?? prev.name}" to ${nextMode} without valid Bybit API credentials`
      );
    }

    const updatedRecord: StoredBybitAccountRow = {
      ...prev,
      name: input.name?.trim() || prev.name,
      label: input.label !== undefined ? input.label.trim() : prev.label,
      bybitUid: input.bybitUid !== undefined ? input.bybitUid.trim() : prev.bybitUid,
      mode: nextMode,
      credentialSource: nextSource,
      envPrefix: nextEnvPrefix,
      encryptedCredentials: nextEncrypted,
      apiKeyMasked: resolvedNext.apiKeyMasked || nextMasked,
      recvWindow: input.recvWindow ?? prev.recvWindow,
      initialPaperEquity: input.initialPaperEquity ?? prev.initialPaperEquity,
      updatedAt: Date.now(),
    };

    this.accountRepo.updateAccount(updatedRecord);
    rt.record = updatedRecord;
    rt.portfolioService.setAccountName(updatedRecord.name);
    rt.portfolioService.syncAccountMode(updatedRecord.mode);

    if (input.initialPaperEquity !== undefined && input.initialPaperEquity !== prev.initialPaperEquity) {
      rt.portfolioService.updateInitialPaperEquity(input.initialPaperEquity);
    }

    const credentialsOrModeChanged =
      prev.mode !== updatedRecord.mode ||
      prev.credentialSource !== updatedRecord.credentialSource ||
      prev.envPrefix !== updatedRecord.envPrefix ||
      prev.encryptedCredentials !== updatedRecord.encryptedCredentials ||
      prev.recvWindow !== updatedRecord.recvWindow;

    if (credentialsOrModeChanged) {
      rt.bybitClient.disconnectPrivateWs();
      rt.bybitClient.updateCredentials(
        updatedRecord.mode,
        resolvedNext.apiKey,
        resolvedNext.apiSecret,
        updatedRecord.recvWindow
      );
      if (updatedRecord.mode !== 'PAPER' && resolvedNext.hasCredentials) {
        rt.bybitClient.connectPrivateWs();
        await this.refreshAccountPortfolio(accountId).catch(() => undefined);
      }
    }

    rt.portfolioService.log(
      'INFO',
      'Accounts',
      `Updated Bybit account "${updatedRecord.name}" (${updatedRecord.mode}, ${updatedRecord.credentialSource})`
    );
    this.hooks.onStateChanged(accountId);

    const summary = this.getAccountSummaries().find((a) => a.id === accountId);
    if (!summary) {
      throw new Error('Failed to load updated account summary');
    }
    return summary;
  }

  public deleteAccount(accountId: string): { deletedAccountId: string } {
    if (this.runtimes.size <= 1) {
      throw new Error('Cannot delete the last remaining trading account');
    }
    const rt = this.getRuntime(accountId);
    if (isAccountBoundToUta(accountId)) {
      throw new Error(
        `Account "${rt.record.name}" is currently bound to the isolated UTA 7-Engine Portfolio. Unbind it in Multi-Sleeve Portfolios before deleting this account.`
      );
    }
    rt.executionService.shutdown();
    rt.portfolioService.shutdown();
    rt.bybitClient.disconnect();
    this.runtimes.delete(accountId);
    this.lastAlertEvalAt.delete(accountId);
    this.privateWsDisconnectedSinceMs.delete(accountId);
    this.alertRuleRepo.deleteByAccount(accountId);
    this.accountRepo.deleteAccountCascade(accountId);
    this.syncCustomStrategyActiveFlags();

    // Sync isDefault flag on remaining in-memory records
    for (const row of this.accountRepo.listAccounts()) {
      const mem = this.runtimes.get(row.id);
      if (mem) {
        mem.record = row;
      }
    }

    this.logToDefault('WARN', 'Accounts', `Deleted trading account "${rt.record.name}"`);
    this.hooks.onStateChanged(CONSOLIDATED_ACCOUNT_ID);
    return { deletedAccountId: accountId };
  }

  public async testAccountConnection(accountId: string): Promise<AccountConnectionTestResult> {
    const rt = this.getRuntime(accountId);
    const mode = rt.portfolioService.getConfig().mode;
    const started = Date.now();

    if (mode === 'PAPER') {
      const wallet = rt.executionService.getWalletSnapshot();
      return {
        ok: true,
        accountId,
        mode,
        latencyMs: Math.max(1, Date.now() - started),
        totalEquityUsdt: wallet.totalEquityUsdt,
        availableBalanceUsdt: wallet.availableBalanceUsdt,
        message: 'Paper simulation ledger active and synced with live market feed',
      };
    }

    if (!rt.bybitClient.hasCredentials()) {
      return {
        ok: false,
        accountId,
        mode,
        latencyMs: Math.max(1, Date.now() - started),
        totalEquityUsdt: null,
        availableBalanceUsdt: null,
        message: 'No Bybit API key and secret configured for this account',
      };
    }

    try {
      const hadPriorLiveWallet = rt.execRepo.getWalletSnapshot()?.source === 'BYBIT_UNIFIED';
      await rt.bybitClient.syncServerTime();
      const balance = await rt.bybitClient.fetchWalletBalance();
      rt.executionService.handlePrivateWallet(balance);
      if (balance.totalEquityUsdt > 0) {
        rt.portfolioService.syncLiveEquityBaseline(balance.totalEquityUsdt, hadPriorLiveWallet);
      }
      rt.portfolioService.recordEquitySnapshot();
      const latencyMs = Math.max(1, Date.now() - started);
      rt.portfolioService.log(
        'INFO',
        'Accounts',
        `Bybit ${mode} connection verified for "${rt.record.name}" (equity=$${balance.totalEquityUsdt}, ${latencyMs}ms)`
      );
      this.hooks.onStateChanged(accountId);
      return {
        ok: true,
        accountId,
        mode,
        latencyMs,
        totalEquityUsdt: balance.totalEquityUsdt,
        availableBalanceUsdt: balance.availableBalanceUsdt,
        message: `Connected to Bybit V5 ${mode} Unified Trading Account`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Bybit authentication failed';
      rt.portfolioService.log(
        'WARN',
        'Accounts',
        `Bybit ${mode} connection test failed for "${rt.record.name}": ${msg}`
      );
      return {
        ok: false,
        accountId,
        mode,
        latencyMs: Math.max(1, Date.now() - started),
        totalEquityUsdt: null,
        availableBalanceUsdt: null,
        message: msg,
      };
    }
  }

  /**
   * Pulls and updates the latest live portfolio (wallet balances, coin holdings,
   * open perpetual positions, and equity snapshot) from Bybit V5 for a single account.
   */
  public async refreshAccountPortfolio(accountId: string): Promise<AccountPortfolioRefreshResult> {
    const rt = this.getRuntime(accountId);
    const hadPriorLiveWallet = rt.execRepo.getWalletSnapshot()?.source === 'BYBIT_UNIFIED';
    const result = await rt.executionService.pullPortfolioFromBybit({
      accountName: rt.record.name,
    });

    if (result.ok && result.totalEquityUsdt !== null && result.totalEquityUsdt > 0) {
      rt.portfolioService.syncLiveEquityBaseline(result.totalEquityUsdt, hadPriorLiveWallet);
    }

    rt.portfolioService.refreshAllSleeveIndicators();
    rt.portfolioService.checkAndUpdateDrawdownBreaker();
    rt.portfolioService.recordEquitySnapshot();

    rt.portfolioService.log(
      result.ok ? 'INFO' : 'WARN',
      'PortfolioSync',
      `[${rt.record.name}] ${result.message}`
    );
    this.hooks.onStateChanged(accountId);
    return result;
  }

  /**
   * Pulls and updates the latest portfolio across all configured Bybit accounts in parallel.
   */
  public async refreshAllAccountPortfolios(): Promise<PortfolioRefreshResponse> {
    const runtimes = this.getAllRuntimes();
    const results = await Promise.all(
      runtimes.map((rt) => this.refreshAccountPortfolio(rt.record.id))
    );
    const refreshedCount = results.filter((r) => r.ok).length;
    const failedCount = results.length - refreshedCount;
    this.hooks.onStateChanged(CONSOLIDATED_ACCOUNT_ID);
    return {
      ok: failedCount === 0,
      refreshedCount,
      failedCount,
      results,
      message: formatPortfolioRefreshSummaryMessage(results),
    };
  }

  public toggleAccountPause(accountId: string, paused: boolean): AccountSummary {
    const rt = this.getRuntime(accountId);
    rt.portfolioService.setPaused(paused);
    const summary = this.getAccountSummaries().find((a) => a.id === accountId);
    if (!summary) {
      throw new Error('Account not found');
    }
    return summary;
  }

  public copyStrategyBetweenAccounts(targetAccountId: string, sourceAccountId: string): AccountSummary {
    if (targetAccountId === sourceAccountId) {
      throw new Error('Source and target accounts must be different');
    }
    const target = this.getRuntime(targetAccountId);
    if (isAccountBoundToUta(targetAccountId)) {
      throw new Error(
        `Account "${target.record.name}" is currently bound to the isolated UTA 7-Engine Portfolio. Unbind it in Multi-Sleeve Portfolios before copying a single-account strategy into it.`
      );
    }
    const source = this.getRuntime(sourceAccountId);
    const srcCfg = source.portfolioService.getConfig();

    const sharedParams = {
      riskProfile: srcCfg.riskProfile,
      riskPerTradePct: srcCfg.riskPerTradePct,
      maxLeverage: srcCfg.maxLeverage,
      slAtrMultiplier: srcCfg.slAtrMultiplier,
      slMinDistancePct: srcCfg.slMinDistancePct,
      slMaxDistancePct: srcCfg.slMaxDistancePct,
      tpRMultiple: srcCfg.tpRMultiple,
      useTrailingAtrStop: srcCfg.useTrailingAtrStop,
      trailingAtrMultiplier: srcCfg.trailingAtrMultiplier,
      orderMode: srcCfg.orderMode,
      postOnlyTimeoutSec: srcCfg.postOnlyTimeoutSec,
      postOnlyFallback: srcCfg.postOnlyFallback,
      chaseMaxAttempts: srcCfg.chaseMaxAttempts,
      chaseIntervalSec: srcCfg.chaseIntervalSec,
      chaseMaxDriftBps: srcCfg.chaseMaxDriftBps,
      twapSlices: srcCfg.twapSlices,
      twapIntervalSec: srcCfg.twapIntervalSec,
      btcTimeframeOverride: srcCfg.btcTimeframeOverride,
      maxDailyDrawdownPct: srcCfg.maxDailyDrawdownPct,
      maxGrossLeverageCap: srcCfg.maxGrossLeverageCap,
      tradingSymbols: srcCfg.tradingSymbols,
    };

    if (srcCfg.preset === 'CUSTOM_STRATEGY' && srcCfg.activeCustomStrategyId) {
      const stored = this.strategyRepo.getById(srcCfg.activeCustomStrategyId);
      if (!stored || !stored.spec) {
        throw new Error(
          `Cannot copy custom strategy "${srcCfg.activeCustomStrategyId}" because its specification is unavailable`
        );
      }
      target.portfolioService.activateCustomStrategy(stored.spec);
      this.strategyRepo.setActive(stored.spec.id);
      target.portfolioService.updateConfig(sharedParams);
    } else {
      target.portfolioService.updateConfig({
        preset: srcCfg.preset,
        ...sharedParams,
      });
      this.syncCustomStrategyActiveFlags();
    }
    target.portfolioService.log(
      'INFO',
      'Accounts',
      `Copied strategy & execution parameters from "${source.record.name}" into "${target.record.name}"`
    );
    this.hooks.onStateChanged(targetAccountId);

    const summary = this.getAccountSummaries().find((a) => a.id === targetAccountId);
    if (!summary) {
      throw new Error('Target account not found');
    }
    return summary;
  }

  public listAlertRules(accountId?: string): AlertRule[] {
    const lookup = (id: string) => this.runtimes.get(id)?.record.name;
    if (!accountId || accountId === CONSOLIDATED_ACCOUNT_ID) {
      return this.alertRuleRepo.listRules(undefined, lookup);
    }
    const rt = this.getRuntime(accountId);
    return this.alertRuleRepo.listRules(rt.record.id, lookup);
  }

  public createAlertRule(accountId: string | undefined, input: CreateAlertRuleInput): AlertRule {
    const targetId =
      !accountId || accountId === CONSOLIDATED_ACCOUNT_ID
        ? this.getDefaultAccountId()
        : this.getRuntime(accountId).record.id;
    const rt = this.getRuntime(targetId);
    const rule = this.alertRuleRepo.createRule(targetId, input, (id) => this.runtimes.get(id)?.record.name);
    rt.portfolioService.log(
      'INFO',
      'AlertRule',
      `Created alert rule: ${rule.ruleType}${rule.symbol ? ` ${rule.symbol}` : ''} @ ${rule.threshold}${rule.ruleType === 'DRAWDOWN_ABOVE' ? '%' : ''}`
    );
    this.hooks.onStateChanged(targetId);
    return rule;
  }

  public updateAlertRule(ruleId: string, patch: UpdateAlertRuleInput): AlertRule {
    const updated = this.alertRuleRepo.updateRule(
      ruleId,
      patch,
      (id) => this.runtimes.get(id)?.record.name
    );
    if (!updated) {
      throw new Error('Alert rule not found');
    }
    this.hooks.onStateChanged(updated.accountId);
    return updated;
  }

  public deleteAlertRule(ruleId: string): { deletedRuleId: string } {
    const existing = this.alertRuleRepo.getById(ruleId);
    if (!existing) {
      throw new Error('Alert rule not found');
    }
    this.alertRuleRepo.deleteRule(ruleId);
    this.hooks.onStateChanged(existing.accountId);
    return { deletedRuleId: ruleId };
  }

  public resetPaperAccount(accountId: string): AccountSummary {
    const rt = this.getRuntime(accountId);
    if (rt.record.mode !== 'PAPER') {
      throw new Error('Only PAPER accounts can be reset');
    }
    rt.portfolioService.resetPaperLedger(rt.record.initialPaperEquity);
    this.hooks.onStateChanged(accountId);

    const summary = this.getAccountSummaries().find((a) => a.id === accountId);
    if (!summary) {
      throw new Error('Account not found');
    }
    return summary;
  }

  public async triggerKillSwitch(accountId?: string): Promise<HardenedKillSwitchReport> {
    const targets =
      !accountId || accountId === CONSOLIDATED_ACCOUNT_ID
        ? this.getAllRuntimes()
        : [this.getRuntime(accountId)];

    let cancelledOrders = 0;
    let closedPositions = 0;
    let pausedSleeves = 0;
    let orphanPositionsSwept = 0;
    const stepsSet = new Set<'CANCEL_ORDERS' | 'CLOSE_POSITIONS' | 'PAUSE_SLEEVES'>();

    for (const rt of targets) {
      const rep = await rt.executionService.triggerGlobalKillSwitch(() =>
        rt.portfolioService.markBotPaused()
      );
      cancelledOrders += rep.cancelledOrders;
      closedPositions += rep.closedPositions;
      pausedSleeves += rep.pausedSleeves;
      orphanPositionsSwept += rep.orphanPositionsSwept;
      for (const step of rep.stepsExecuted) {
        stepsSet.add(step);
      }
      rt.portfolioService.recordEquitySnapshot();
    }

    this.hooks.onStateChanged(accountId ?? CONSOLIDATED_ACCOUNT_ID);
    return {
      cancelledOrders,
      closedPositions,
      pausedSleeves,
      orphanPositionsSwept,
      stepsExecuted: Array.from(stepsSet),
    };
  }

  public shutdown(): void {
    if (this.alertHeartbeatTimer) {
      clearInterval(this.alertHeartbeatTimer);
      this.alertHeartbeatTimer = null;
    }
    if (this.aiDeskSchedulerTimer) {
      clearInterval(this.aiDeskSchedulerTimer);
      this.aiDeskSchedulerTimer = null;
    }
    for (const rt of this.runtimes.values()) {
      rt.executionService.shutdown();
      rt.portfolioService.shutdown();
      rt.bybitClient.disconnect();
    }
  }
}
