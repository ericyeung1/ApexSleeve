import crypto from 'crypto';
import type Database from 'better-sqlite3';
import {
  BindUtaSubaccountInputSchema,
  computeEnabledGrossTarget,
  PROTECTED_LIVE_RUN_ID,
  UpdateUtaConfigPatchSchema,
  UtaLabRunRequestSchema,
  type BindUtaSubaccountInput,
  type UpdateUtaConfigPatch,
  type UtaLabRunDetail,
  type UtaLabRunRequest,
  type UtaLabRunSummary,
  type UtaPortfolioPosition,
  type UtaPortfolioSpec,
  type UtaPortfolioStateResponse,
  type UtaSleeveId,
} from '../../../shared/schemas/utaPortfolioSpec';
import type { AppEnv } from '../../config/env';
import type { AccountManager, AccountRuntime } from '../accounts/accountManager';
import {
  deriveEncryptionKey,
  encryptCredentials,
  maskApiKey,
} from '../accounts/credentialCrypto';
import { AlertService } from '../alerts/alertService';
import { BybitV5Client } from '../market-data/bybitClient';
import type { MarketDataService } from '../market-data/marketDataService';
import { PremDataService } from './premDataService';
import {
  buildUtaSafetyWarnings,
  computeDailyRebalanceAndBorrowCosts,
} from './utaPortfolioEngine';
import { runIsolatedUtaPortfolioBacktest } from './utaPortfolioLabRunner';
import { UtaPortfolioRepository } from './utaPortfolioRepo';

export const UTA_LIVE_CONFIRMATION_PHRASE = 'ENABLE_UTA_LIVE';

export interface ProtectedAccountCheckResult {
  blocked: boolean;
  reason: string | null;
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
 */
export class UtaPortfolioService {
  public readonly repo: UtaPortfolioRepository;
  public readonly premData: PremDataService;
  private readonly encryptionKey: Buffer;
  private readonly alertService: AlertService;
  private dedicatedBybitClient: BybitV5Client | null = null;
  private schedulerTimer: NodeJS.Timeout | null = null;

  constructor(
    db: Database.Database,
    private readonly accountManager: Pick<
      AccountManager,
      'getAllRuntimes' | 'getRuntime' | 'hasAccount'
    >,
    private readonly marketData: Pick<
      MarketDataService,
      'getPrice' | 'getInstrument' | 'getCandles' | 'getTickers'
    >,
    publicBybitClient: Pick<BybitV5Client, 'getPublicRestBaseUrl'>,
    env: Pick<
      AppEnv,
      'ACCOUNT_ENCRYPTION_KEY' | 'APP_AUTH_SECRET' | 'TELEGRAM_BOT_TOKEN' | 'TELEGRAM_CHAT_ID' | 'DISCORD_WEBHOOK_URL'
    >
  ) {
    this.repo = new UtaPortfolioRepository(db);
    this.premData = new PremDataService(this.repo, publicBybitClient);

    const keyMaterial =
      env.ACCOUNT_ENCRYPTION_KEY.trim() ||
      env.APP_AUTH_SECRET.trim() ||
      'uta-portfolio-isolated-fallback-key';
    this.encryptionKey = deriveEncryptionKey(keyMaterial);

    this.alertService = new AlertService(
      () => env.DISCORD_WEBHOOK_URL ?? '',
      env.TELEGRAM_BOT_TOKEN ?? '',
      env.TELEGRAM_CHAT_ID ?? '',
      (level, component, message) => {
        this.repo.appendLog(level, `UTA:${component}`, message);
      }
    );

    // Enforce startup safety: if previously persisted as LIVE without valid dedicated subaccount,
    // immediately force back to PAPER + disabled at boot so startup can never place live orders.
    const stored = this.repo.getOrCreateConfig();
    if (stored.spec.mode === 'LIVE' && !this.hasValidDedicatedSubaccount(stored.spec)) {
      const safeSpec: UtaPortfolioSpec = {
        ...stored.spec,
        mode: 'PAPER',
        enabled: false,
      };
      this.repo.saveConfig(safeSpec);
      this.repo.appendLog(
        'RISK',
        'StartupSafety',
        'Disabled UTA portfolio at startup because no valid dedicated subaccount is bound.'
      );
    }
  }

  private hasValidDedicatedSubaccount(spec: UtaPortfolioSpec): boolean {
    if (!spec.subaccount.dedicatedSubaccountId.trim()) return false;
    const hasCreds = spec.subaccount.hasStoredCredentials;
    const hasLinked = Boolean(spec.subaccount.linkedApexAccountId);
    if (!hasCreds && !hasLinked) return false;

    if (spec.subaccount.linkedApexAccountId && this.accountManager.hasAccount(spec.subaccount.linkedApexAccountId)) {
      const rt = this.accountManager.getRuntime(spec.subaccount.linkedApexAccountId);
      const check = checkAccountProtectedFromUta(rt);
      if (check.blocked) return false;
    }
    return true;
  }

  private assertSubaccountNotProtected(input: {
    dedicatedSubaccountId?: string;
    bybitUid?: string;
    linkedApexAccountId?: string | null;
  }): void {
    const runtimes = this.accountManager.getAllRuntimes();
    const targetSubId = (input.dedicatedSubaccountId ?? '').trim().toLowerCase();
    const targetUid = (input.bybitUid ?? '').trim().toLowerCase();
    const targetLinked = (input.linkedApexAccountId ?? '').trim();

    if (targetSubId.includes(PROTECTED_LIVE_RUN_ID.toLowerCase())) {
      throw new Error(
        `Refused: subaccount identifier references protected strategy ${PROTECTED_LIVE_RUN_ID}.`
      );
    }

    for (const rt of runtimes) {
      const protection = checkAccountProtectedFromUta(rt);
      if (!protection.blocked) continue;

      if (targetLinked && rt.record.id === targetLinked) {
        throw new Error(protection.reason ?? 'Account is protected from UTA portfolio attachment.');
      }
      if (targetSubId && rt.record.id.toLowerCase() === targetSubId) {
        throw new Error(protection.reason ?? 'Subaccount ID collides with a protected live account.');
      }
      if (
        targetUid &&
        rt.record.bybitUid.trim() &&
        rt.record.bybitUid.trim().toLowerCase() === targetUid
      ) {
        throw new Error(
          `Refused: Bybit UID "${input.bybitUid}" belongs to protected account "${rt.record.name}" running ${PROTECTED_LIVE_RUN_ID}.`
        );
      }
    }
  }

  public getState(): UtaPortfolioStateResponse {
    const stored = this.repo.getOrCreateConfig();
    const spec = stored.spec;
    const premStats = this.premData.getCacheStats();
    const runtimes = this.accountManager.getAllRuntimes();

    const availableSubaccounts = runtimes.map((rt) => {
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
        lastEvaluatedAt: stored.lastEvaluatedAt,
        lastRebalanceDateUtc: stored.lastRebalanceDateUtc,
        paperEquityUsdt: stored.paperEquityUsdt,
        paperUsdtCashUsdt: stored.paperUsdtCashUsdt,
        paperSpotBtcQty: stored.paperSpotBtcQty,
        premCacheSymbols: premStats.symbols,
        premCacheBars: premStats.bars,
        premServiceIdle: this.premData.getIsIdle(),
      },
      safetyWarnings: buildUtaSafetyWarnings(spec),
      positions: this.repo.listPositions(),
      recentRuns: this.repo.listLabRuns(15),
      recentLogs: this.repo.listLogs(40),
      availableSubaccounts,
    };
  }

  public bindDedicatedSubaccount(rawInput: BindUtaSubaccountInput): UtaPortfolioStateResponse {
    const input = BindUtaSubaccountInputSchema.parse(rawInput);

    // Hard safety gate: never attach to the account running 20261226_IDLS_V2_BTC_NEUTRAL_Q_SAVED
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
        this.encryptionKey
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

    this.repo.saveConfig(nextSpec, { credentialsEnc });
    this.repo.appendLog(
      'INFO',
      'Subaccount',
      `Bound dedicated Bybit subaccount "${input.subaccountLabel}" (${input.dedicatedSubaccountId}).`
    );
    return this.getState();
  }

  public unbindDedicatedSubaccount(): UtaPortfolioStateResponse {
    const stored = this.repo.getOrCreateConfig();
    const nextSpec: UtaPortfolioSpec = {
      ...stored.spec,
      mode: stored.spec.mode === 'LIVE' ? 'PAPER' : stored.spec.mode,
      enabled: stored.spec.mode === 'LIVE' ? false : stored.spec.enabled,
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
    this.stopLiveClient();
    this.repo.saveConfig(nextSpec, { credentialsEnc: null });
    this.repo.appendLog(
      'WARN',
      'Subaccount',
      'Unbound dedicated subaccount and reverted mode out of LIVE.'
    );
    return this.getState();
  }

  public updateConfig(rawPatch: UpdateUtaConfigPatch): UtaPortfolioStateResponse {
    const patch = UpdateUtaConfigPatchSchema.parse(rawPatch);
    const stored = this.repo.getOrCreateConfig();
    const curr = stored.spec;

    const nextMode = patch.mode ?? curr.mode;
    const nextEnabled = patch.enabled ?? curr.enabled;

    // Enforce dedicated subaccount + confirmation phrase before enabling LIVE mode
    if (nextMode === 'LIVE') {
      this.assertSubaccountNotProtected({
        dedicatedSubaccountId: curr.subaccount.dedicatedSubaccountId,
        bybitUid: curr.subaccount.bybitUid,
        linkedApexAccountId: curr.subaccount.linkedApexAccountId,
      });

      if (!this.hasValidDedicatedSubaccount(curr)) {
        throw new Error(
          'LIVE mode blocked: bind a dedicated Bybit subaccount ID and API key (separate from 20261226_IDLS_V2_BTC_NEUTRAL_Q_SAVED) before enabling LIVE mode.'
        );
      }

      if (curr.mode !== 'LIVE' && patch.confirmationText !== UTA_LIVE_CONFIRMATION_PHRASE) {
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

    this.repo.saveConfig(nextSpec);
    this.repo.appendLog(
      nextMode === 'LIVE' ? 'RISK' : 'INFO',
      'Config',
      `Updated UTA portfolio: mode=${nextSpec.mode}, enabled=${String(nextSpec.enabled)}, grossTarget=${nextSpec.grossTargetLeverage.toFixed(2)}x`
    );

    if (nextSpec.mode === 'LIVE' && nextSpec.enabled) {
      void this.alertService.sendAlert(
        'RISK',
        'UTA 7-Engine Portfolio LIVE Enabled',
        `Subaccount: ${nextSpec.subaccount.subaccountLabel} (${nextSpec.subaccount.dedicatedSubaccountId}) | Gross Target: ${nextSpec.grossTargetLeverage.toFixed(2)}x`
      );
    } else {
      this.stopLiveClient();
    }

    return this.getState();
  }

  /**
   * Explicitly fetches 4H premium index data for top symbols ONLY when triggered by
   * the user or an active UTA engine. Never runs automatically at startup.
   */
  public async refreshPrem4hData(symbols?: string[]): Promise<{
    symbolsFetched: number;
    totalBarsCached: number;
  }> {
    const targetSymbols =
      symbols && symbols.length > 0
        ? symbols.map((s) => s.trim().toUpperCase()).filter((s) => /^[A-Z0-9]{2,20}USDT$/.test(s))
        : ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'DOGEUSDT', 'BNBUSDT', 'AVAXUSDT', 'LINKUSDT'];

    await this.premData.fetchPrem4hBatch(targetSymbols, { limit: 600 });
    const stats = this.premData.getCacheStats();
    this.repo.appendLog(
      'INFO',
      'PremData',
      `Refreshed 4H premium index cache for ${targetSymbols.length} symbols (${stats.bars} total cached bars).`
    );
    return {
      symbolsFetched: targetSymbols.length,
      totalBarsCached: stats.bars,
    };
  }

  /**
   * Executes a single isolated Paper daily 00:00 UTC rebalance evaluation snapshot
   * using read-only prices from MarketDataService. Never touches live ApexSleeve accounts.
   */
  public runPaperEvaluationSnapshot(): UtaPortfolioStateResponse {
    const stored = this.repo.getOrCreateConfig();
    const spec = stored.spec;
    const now = Date.now();
    const dateUtc = new Date(now).toISOString().slice(0, 10);

    const btcPrice = Math.max(1, this.marketData.getPrice('BTCUSDT'));
    const currentPositions = this.repo.listPositions();
    const nextPositions: UtaPortfolioPosition[] = currentPositions.filter(
      (p) => p.sleeveId !== 'SPOT_BTC'
    );

    let spotBtcQty = stored.paperSpotBtcQty;
    let usdtCash = stored.paperUsdtCashUsdt;
    let turnover = 0;

    // Rebalance Spot BTC sleeve in isolated paper ledger
    const currentEquity = Math.max(100, usdtCash + spotBtcQty * btcPrice);
    if (spec.sleeves.SPOT_BTC.enabled) {
      const targetSpotVal = currentEquity * spec.sleeves.SPOT_BTC.weight;
      const currSpotVal = spotBtcQty * btcPrice;
      const delta = targetSpotVal - currSpotVal;
      if (Math.abs(delta) > 5) {
        spotBtcQty = Math.max(0, targetSpotVal / btcPrice);
        usdtCash -= delta;
        turnover += Math.abs(delta);
      }
      nextPositions.push({
        id: 'uta-spot-btc',
        sleeveId: 'SPOT_BTC',
        symbol: 'BTCUSDT',
        side: 'LONG',
        marginMode: 'SPOT',
        units: 1,
        qty: Number(spotBtcQty.toFixed(6)),
        entryPrice: btcPrice,
        markPrice: btcPrice,
        stopLoss: null,
        takeProfit: null,
        notionalUsdt: Number((spotBtcQty * btcPrice).toFixed(2)),
        marginUsdt: Number((spotBtcQty * btcPrice).toFixed(2)),
        effectiveLeverage: spec.sleeves.SPOT_BTC.weight,
        unrealizedPnlUsdt: 0,
        cumulativeFundingUsdt: 0,
        openedAt: now,
      });
    } else if (spotBtcQty > 0) {
      const sellVal = spotBtcQty * btcPrice;
      usdtCash += sellVal;
      turnover += sellVal;
      spotBtcQty = 0;
    }

    const costs = computeDailyRebalanceAndBorrowCosts({
      rebalanceTurnoverUsdt: turnover,
      rebalanceFeeBps: spec.rebalanceFeeBps,
      usdtCashBalance: usdtCash,
      usdtBorrowAprPct: spec.usdtBorrowAprPct,
    });
    usdtCash -= costs.rebalanceFeeUsdt + costs.dailyBorrowInterestUsdt;
    const updatedEquity = Number((usdtCash + spotBtcQty * btcPrice).toFixed(2));

    this.repo.replacePositions(nextPositions);
    this.repo.saveConfig(spec, {
      paperEquityUsdt: updatedEquity,
      paperUsdtCashUsdt: Number(usdtCash.toFixed(2)),
      paperSpotBtcQty: Number(spotBtcQty.toFixed(6)),
      lastEvaluatedAt: now,
      lastRebalanceDateUtc: dateUtc,
    });
    this.repo.appendLog(
      'INFO',
      'PaperEval',
      `Evaluated ${dateUtc} UTC snapshot: equity=$${updatedEquity.toFixed(2)}, rebalFee=$${costs.rebalanceFeeUsdt.toFixed(2)}, borrowInt=$${costs.dailyBorrowInterestUsdt.toFixed(2)}`
    );

    return this.getState();
  }

  /**
   * Runs an isolated 7-sleeve backtest and persists results strictly to `uta_portfolio_runs`.
   */
  public async runLabBacktest(rawRequest: UtaLabRunRequest): Promise<UtaLabRunDetail> {
    const req = UtaLabRunRequestSchema.parse(rawRequest);
    const stored = this.repo.getOrCreateConfig();

    if (req.useLiveBybitPremFetch) {
      await this.refreshPrem4hData();
    }

    const detail = runIsolatedUtaPortfolioBacktest({
      spec: stored.spec,
      name: req.name,
      initialEquityUsdt: req.initialEquityUsdt,
      days: req.days,
      rebalanceFeeBps: req.rebalanceFeeBps ?? stored.spec.rebalanceFeeBps,
      usdtBorrowAprPct: req.usdtBorrowAprPct ?? stored.spec.usdtBorrowAprPct,
      seed: req.seed,
    });

    this.repo.saveLabRun(detail);
    this.repo.appendLog(
      'INFO',
      'LabRunner',
      `Completed UTA Lab run "${detail.name}": Final $${detail.finalEquityUsdt.toLocaleString()} | CAGR ${detail.cagrPct.toFixed(1)}% | Sharpe ${detail.sharpe.toFixed(2)} | MaxDD ${detail.maxDrawdownPct.toFixed(1)}%`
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
      this.dedicatedBybitClient.disconnect();
      this.dedicatedBybitClient = null;
    }
  }

  public shutdown(): void {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    this.stopLiveClient();
  }
}

export function createUtaRunNonce(): string {
  return crypto.randomBytes(4).toString('hex');
}
