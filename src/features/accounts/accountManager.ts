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
  FillRecord,
  FundingEvent,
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
  TradeRecord,
  TradingMode,
  TradingSymbol,
  UpdateAlertRuleInput,
  UpdateBybitAccountInput,
  WalletSnapshot,
  WsHealth,
} from '../../../shared/schemas/trading';
import type { AppEnv } from '../../config/env';
import { MultiAgentDeskService } from '../agents/agentDeskService';
import { AgentRepository } from '../agents/agentRepository';
import { evaluateAlertRules } from '../alerts/alertRuleEngine';
import { AlertRuleRepository } from '../alerts/alertRuleRepository';
import { AlertService } from '../alerts/alertService';
import { ExecutionRepository } from '../execution/executionRepository';
import { ExecutionService, type HardenedKillSwitchReport } from '../execution/executionService';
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
}

function getNextCloseMsForTimeframe(nowMs: number, timeframe: string): number {
  const hours =
    timeframe === '1H' ? 1 : timeframe === '2H' ? 2 : timeframe === '4H' ? 4 : timeframe === '12H' ? 12 : 24;
  const intervalMs = hours * 60 * 60 * 1000;
  return (Math.floor(nowMs / intervalMs) + 1) * intervalMs;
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
  private readonly strategyRepo: StrategyRepository;
  private readonly lastAlertEvalAt = new Map<string, number>();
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
    this.strategyRepo = new StrategyRepository(db);
    const keyMaterial =
      env.ACCOUNT_ENCRYPTION_KEY.trim() ||
      env.APP_AUTH_SECRET.trim() ||
      this.accountRepo.getOrCreateServerSecretHex('account_credential_key');
    this.encryptionKey = deriveEncryptionKey(keyMaterial);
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
    const targetId =
      accountId && accountId !== CONSOLIDATED_ACCOUNT_ID && this.runtimes.has(accountId)
        ? accountId
        : this.getDefaultAccountId();

    this.strategyRepo.deactivate(strategyId);
    for (const rt of this.runtimes.values()) {
      const cfg = rt.portfolioService.getConfig();
      if (
        cfg.preset === 'CUSTOM_STRATEGY' &&
        (!strategyId || cfg.activeCustomStrategyId === strategyId)
      ) {
        rt.portfolioService.deactivateCustomStrategy('8Sleeve_Dual');
      }
    }
    this.hooks.onStateChanged(targetId);
    return targetId;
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
      this.env.TELEGRAM_BOT_TOKEN,
      this.env.TELEGRAM_CHAT_ID,
      (level, comp, msg) => portfolioService.log(level, comp, msg)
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
          this.lastAlertEvalAt.set(rt.record.id, nowMs);
          const rules = this.alertRuleRepo.listRules(rt.record.id);
          if (rules.length > 0) {
            const dayStart = rt.portfolioService.getDayStartEquity();
            const currentEq = rt.portfolioService.getTotalEquity();
            const currentDdPct =
              dayStart > 0 ? Math.max(0, Number((((dayStart - currentEq) / dayStart) * 100).toFixed(2))) : 0;
            const events = evaluateAlertRules({
              rules,
              tickers,
              currentDrawdownPct: currentDdPct,
              nowMs,
            });
            for (const ev of events) {
              this.alertRuleRepo.markTriggered(ev.rule.id, nowMs);
              rt.portfolioService.log('RISK', 'AlertRule', `[${rt.record.name}] ${ev.message}`, {
                ruleId: ev.rule.id,
                ruleType: ev.rule.ruleType,
                symbol: ev.rule.symbol,
                threshold: ev.rule.threshold,
                observedValue: ev.observedValue,
              });
              void rt.alertService
                .sendAlert('RISK', `[${rt.record.name}] ${ev.title}`, ev.message)
                .catch((err) => {
                  rt.portfolioService.log(
                    'WARN',
                    'AlertRule',
                    `Failed to dispatch alert rule notification: ${
                      err instanceof Error ? err.message : String(err)
                    }`
                  );
                });
              closedAny = true;
            }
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
        selectedAccountId: rt.record.id,
        selectedAccountName: rt.record.name,
        isConsolidated: false,
        activeAccount: this.toPublicAccount(rt),
        accounts: summaries,
        wsHealth: this.getScopedWsHealth(rt),
        alertRules: this.listAlertRules(rt.record.id),
        customStrategies: this.strategyRepo.listSummaries(),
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
        ? Math.min(...activeTimeframes.map((tf) => getNextCloseMsForTimeframe(nowMs, tf)))
        : getNextCloseMsForTimeframe(nowMs, '4H');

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
      recentTrades: allTrades.slice(0, 150),
      equityHistory: mergedHistory,
      monthlyReturns: computeConsolidatedMonthlyReturns(allTrades, kpis.startingEquity),
      dailyReturns: computeConsolidatedDailyReturns(allTrades, kpis.startingEquity),
      recentLogs: allLogs,
      agentRuns: defaultAgentRuns,
      pendingProposalCount: totalPendingProposals,
      alertRules: this.listAlertRules(CONSOLIDATED_ACCOUNT_ID),
      customStrategies: this.strategyRepo.listSummaries(),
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
        ? Math.min(...activeTimeframes.map((tf) => getNextCloseMsForTimeframe(nowMs, tf)))
        : getNextCloseMsForTimeframe(nowMs, '4H');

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
    limit?: number;
  }): TradeRecord[] {
    if (filters?.accountId && filters.accountId !== CONSOLIDATED_ACCOUNT_ID) {
      return this.getRuntime(filters.accountId).execRepo.getTrades({
        symbol: filters.symbol,
        side: filters.side,
        limit: filters.limit ?? 200,
      });
    }
    const limit = filters?.limit ?? 200;
    return this.getAllRuntimes()
      .flatMap((rt) =>
        rt.execRepo.getTrades({
          symbol: filters?.symbol,
          side: filters?.side,
          limit,
        })
      )
      .sort((a, b) => b.closedAt - a.closedAt)
      .slice(0, limit);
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
    rt.executionService.shutdown();
    rt.portfolioService.shutdown();
    rt.bybitClient.disconnect();
    this.runtimes.delete(accountId);
    this.alertRuleRepo.deleteByAccount(accountId);
    this.accountRepo.deleteAccountCascade(accountId);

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
    const source = this.getRuntime(sourceAccountId);
    const srcCfg = source.portfolioService.getConfig();

    target.portfolioService.updateConfig({
      preset: srcCfg.preset,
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
    });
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
    for (const rt of this.runtimes.values()) {
      rt.executionService.shutdown();
      rt.portfolioService.shutdown();
      rt.bybitClient.disconnect();
    }
  }
}
