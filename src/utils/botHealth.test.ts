import assert from 'node:assert/strict';
import test from 'node:test';
import type { DashboardState } from '../../shared/schemas/trading';
import {
  createDefaultUtaPortfolioSpec,
  type UtaPortfolioStateResponse,
} from '../../shared/schemas/utaPortfolioSpec';
import {
  evaluateSingleStrategyHealth,
  evaluateUtaPortfolioHealth,
  formatRelativeAge,
  getMarketFeedStatusDisplay,
} from './botHealth';

const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);

function makeDashboardState(overrides?: Partial<DashboardState>): DashboardState {
  return {
    selectedAccountId: 'acct-1',
    selectedAccountName: 'Main Demo',
    isConsolidated: false,
    activeAccount: {
      id: 'acct-1',
      name: 'Main Demo',
      label: '',
      bybitUid: '1001',
      mode: 'DEMO',
      credentialSource: 'STORED',
      envPrefix: '',
      apiKeyMasked: 'abcd...1234',
      hasCredentials: true,
      recvWindow: 5000,
      initialPaperEquity: 10000,
      isDefault: true,
      createdAt: NOW - 86_400_000,
      updatedAt: NOW - 60_000,
    },
    accounts: [
      {
        id: 'acct-1',
        name: 'Main Demo',
        label: '',
        bybitUid: '1001',
        mode: 'DEMO',
        credentialSource: 'STORED',
        envPrefix: '',
        apiKeyMasked: 'abcd...1234',
        hasCredentials: true,
        recvWindow: 5000,
        initialPaperEquity: 10000,
        isDefault: true,
        createdAt: NOW - 86_400_000,
        updatedAt: NOW - 60_000,
        totalEquity: 10500,
        startingEquity: 10000,
        dailyPnl: 120,
        dailyPnlPct: 1.15,
        unrealizedPnl: 40,
        realizedPnl: 80,
        cumulativeFundingUsdt: 0,
        activeGrossLeverage: 1.2,
        winRatePct: 55,
        profitFactor: 1.8,
        totalTrades: 12,
        openPositionCount: 1,
        enabledSleeveCount: 2,
        totalSleeveCount: 2,
        preset: 'D34_ST34_ISO1Pct',
        riskProfile: 'BALANCED',
        orderMode: 'POST_ONLY_LIMIT',
        botPaused: false,
        dailyDrawdownTripped: false,
        privateWsConnected: true,
        privateWsAuthenticated: true,
        equitySharePct: 100,
        lastSyncedAt: NOW - 15_000,
      },
    ],
    config: {
      mode: 'DEMO',
      preset: 'D34_ST34_ISO1Pct',
      riskProfile: 'BALANCED',
      riskPerTradePct: 1,
      maxLeverage: 5,
      slAtrMultiplier: 2.5,
      slMinDistancePct: 1.5,
      slMaxDistancePct: 10,
      tpRMultiple: 3,
      useTrailingAtrStop: false,
      trailingAtrMultiplier: 2.5,
      orderMode: 'POST_ONLY_LIMIT',
      postOnlyTimeoutSec: 30,
      postOnlyFallback: 'MARKET',
      chaseMaxAttempts: 4,
      chaseIntervalSec: 5,
      chaseMaxDriftBps: 25,
      twapSlices: 4,
      twapIntervalSec: 15,
      btcTimeframeOverride: '4H',
      maxDailyDrawdownPct: 5,
      disableDrawdownAutoFlatten: false,
      maxGrossLeverageCap: 5,
      utaMaxMmRatePct: 65,
      utaMaxBorrowUsdt: 0,
      autoDeleverageEnabled: true,
      delistingGuardHours: 48,
      maxEntrySpreadBps: 50,
      dailyDigestEnabled: false,
      botPaused: false,
      dailyDrawdownTripped: false,
      lastRebalanceAt: NOW - 3_600_000,
      discordWebhookUrl: '',
      telegramEnabled: false,
      tradingSymbols: ['BTCUSDT', 'ETHUSDT'],
      activeCustomStrategyId: null,
    },
    kpis: {
      totalEquity: 10500,
      startingEquity: 10000,
      dailyPnl: 120,
      dailyPnlPct: 1.15,
      unrealizedPnl: 40,
      cumulativeFundingUsdt: 0,
      activeGrossLeverage: 1.2,
      winRatePct: 55,
      totalTrades: 12,
      profitFactor: 1.8,
      maxDrawdownPct: 3.1,
      nextCandleCloseMs: NOW + 3_600_000,
    },
    wallet: {
      source: 'BYBIT_UNIFIED',
      totalEquityUsdt: 10500,
      availableBalanceUsdt: 8000,
      totalMarginBalanceUsdt: 10500,
      cumulativeFundingUsdt: 0,
      updatedAt: NOW - 15_000,
    },
    wsHealth: {
      publicWsConnected: true,
      privateWsConnected: true,
      privateWsAuthenticated: true,
      preferredFeed: 'AUTO',
      feedSource: 'BYBIT_DEMO',
      lastTickAt: NOW - 5_000,
      lastPrivateEventAt: NOW - 20_000,
      clockSkewMs: 120,
      reconnectCount: 0,
      privateReconnectCount: 0,
      latencyMs: 42,
    },
    tickers: {},
    orderbooks: {},
    sleeves: [
      {
        id: 'BTCUSDT_4H',
        symbol: 'BTCUSDT',
        engine: 'DONCHIAN_SUPERTREND',
        timeframe: '4H',
        enabled: true,
        allocatedEquity: 5000,
        realizedPnl: 80,
        unrealizedPnl: 40,
        currentSide: 'LONG',
        rawSignal: 1,
        lockoutDirection: null,
        lockoutReason: null,
        ema20: 90000,
        atr14: 1200,
        keltnerUpper: null,
        keltnerLower: null,
        supertrendValue: 88000,
        supertrendDir: 1,
        ema200: 84000,
        lastEvaluatedCloseTime: NOW - 30 * 60_000,
      },
    ],
    positions: [],
    netExposures: [
      {
        symbol: 'BTCUSDT',
        virtualLongQty: 0.1,
        virtualShortQty: 0,
        virtualNetQty: 0.1,
        virtualNetSide: 'LONG',
        exchangeSide: 'LONG',
        exchangeQty: 0.1,
        exchangeAvgPrice: 90000,
        exchangeStopCount: 1,
        driftQty: 0,
        status: 'SYNCED',
        activeSleeves: [],
      },
    ],
    recentOrders: [],
    recentFills: [],
    executionStats: {
      totalFills: 0,
      makerFills: 0,
      takerFills: 0,
      makerFillRatePct: 0,
      avgSlippageBps: 0,
      totalSlippageUsdt: 0,
      estimatedFeeSavingsUsdt: 0,
      avgChaseAttempts: 0,
      activeAlgoOrders: 0,
      bySymbol: [],
    },
    fundingEvents: [],
    recentTrades: [],
    equityHistory: [],
    monthlyReturns: [],
    dailyReturns: [],
    recentLogs: [],
    agentRuns: [],
    pendingProposalCount: 0,
    alertRules: [],
    customStrategies: [],
    serverTime: NOW,
    ...overrides,
  };
}

function makeUtaState(overrides?: {
  mode?: UtaPortfolioStateResponse['spec']['mode'];
  enabled?: boolean;
  runtime?: Partial<UtaPortfolioStateResponse['runtime']>;
  subaccount?: Partial<UtaPortfolioStateResponse['spec']['subaccount']>;
  recentLogs?: UtaPortfolioStateResponse['recentLogs'];
  safetyWarnings?: UtaPortfolioStateResponse['safetyWarnings'];
}): UtaPortfolioStateResponse {
  const spec = createDefaultUtaPortfolioSpec();
  spec.mode = overrides?.mode ?? 'BACKTEST_ONLY';
  spec.enabled = overrides?.enabled ?? false;
  if (overrides?.subaccount) {
    spec.subaccount = { ...spec.subaccount, ...overrides.subaccount };
  }
  return {
    spec,
    computedGrossTarget: 3.3,
    runtime: {
      active: spec.enabled && spec.mode !== 'BACKTEST_ONLY',
      mode: spec.mode,
      schedulerRunning: false,
      liveClientConnected: false,
      encryptionKeyConfigured: true,
      lastEvaluatedAt: null,
      lastRebalanceDateUtc: null,
      last4hClosedBarMs: null,
      last1dClosedBarMs: null,
      lastLiveReconcileAt: null,
      paperEquityUsdt: 2000,
      paperUsdtCashUsdt: 2000,
      paperSpotBtcQty: 0,
      premCacheSymbols: 10,
      premCacheBars: 6000,
      premServiceIdle: true,
      lastTickAt: null,
      lastSuccessTickAt: null,
      lastTickStatus: null,
      lastTickError: null,
      consecutiveTickErrors: 0,
      recentErrorCount1h: 0,
      hasUsableCredentials: false,
      ...overrides?.runtime,
    },
    safetyWarnings: overrides?.safetyWarnings ?? [],
    positions: [],
    recentRuns: [],
    recentLogs: overrides?.recentLogs ?? [],
    availableSubaccounts: [],
  };
}

test('formatRelativeAge formats seconds, minutes, hours, days, and never', () => {
  assert.equal(formatRelativeAge(null, NOW), 'Never');
  assert.equal(formatRelativeAge(NOW - 3_000, NOW), 'Just now');
  assert.equal(formatRelativeAge(NOW - 45_000, NOW), '45s ago');
  assert.equal(formatRelativeAge(NOW - 12 * 60_000, NOW), '12m ago');
  assert.equal(formatRelativeAge(NOW - 5 * 3_600_000, NOW), '5h ago');
  assert.equal(formatRelativeAge(NOW - 3 * 86_400_000, NOW), '3d ago');
});

test('evaluateSingleStrategyHealth: reports HEALTHY when live DEMO bot is connected and synced', () => {
  const health = evaluateSingleStrategyHealth(makeDashboardState(), NOW);
  assert.equal(health.level, 'HEALTHY');
  assert.equal(health.badgeLabel, 'HEALTHY');
  assert.equal(health.issues.length, 0);
});

test('evaluateSingleStrategyHealth: reports PAUSED when botPaused is true', () => {
  const base = makeDashboardState();
  base.config.botPaused = true;
  const health = evaluateSingleStrategyHealth(base, NOW);
  assert.equal(health.level, 'PAUSED');
  assert.ok(health.issues.some((i) => i.actionId === 'resume'));
});

test('evaluateSingleStrategyHealth: reports ERROR on drawdown breaker, missing stop, or simulated fallback', () => {
  const breaker = makeDashboardState();
  breaker.config.dailyDrawdownTripped = true;
  assert.equal(evaluateSingleStrategyHealth(breaker, NOW).level, 'ERROR');

  const missingStop = makeDashboardState();
  missingStop.netExposures[0].status = 'MISSING_STOP';
  const stopHealth = evaluateSingleStrategyHealth(missingStop, NOW);
  assert.equal(stopHealth.level, 'ERROR');
  assert.ok(stopHealth.issues.some((i) => i.title.includes('stop-loss')));

  const fallback = makeDashboardState();
  fallback.wsHealth.feedSource = 'SIMULATED_FALLBACK';
  assert.equal(evaluateSingleStrategyHealth(fallback, NOW).level, 'ERROR');

  const okxPaper = makeDashboardState();
  okxPaper.config.mode = 'PAPER';
  if (okxPaper.activeAccount) okxPaper.activeAccount.mode = 'PAPER';
  okxPaper.accounts[0].mode = 'PAPER';
  okxPaper.wsHealth.feedSource = 'OKX_PUBLIC_FALLBACK';
  const okxPaperHealth = evaluateSingleStrategyHealth(okxPaper, NOW);
  assert.equal(okxPaperHealth.level, 'HEALTHY');
  assert.ok(okxPaperHealth.checks.some((c) => c.id === 'public-ws' && c.value.includes('OKX Fallback')));
  assert.ok(okxPaperHealth.subline.includes('OKX live fallback'));

  const okxDemo = makeDashboardState();
  okxDemo.wsHealth.feedSource = 'OKX_PUBLIC_FALLBACK';
  assert.equal(evaluateSingleStrategyHealth(okxDemo, NOW).level, 'WARNING');
});

test('getMarketFeedStatusDisplay surfaces OKX Fallback Live, Bybit WS Live, Simulated, and Reconnecting states', () => {
  const baseWs = makeDashboardState().wsHealth;

  const bybitLive = getMarketFeedStatusDisplay(baseWs, true);
  assert.equal(bybitLive.label, 'Bybit WS: Live');
  assert.equal(bybitLive.isFallback, false);
  assert.equal(bybitLive.dotTone, 'green');

  const okxLive = getMarketFeedStatusDisplay(
    { ...baseWs, preferredFeed: 'AUTO', feedSource: 'OKX_PUBLIC_FALLBACK', publicWsConnected: true },
    true
  );
  assert.equal(okxLive.label, 'OKX Fallback: Live');
  assert.equal(okxLive.isOkxFallback, true);
  assert.equal(okxLive.isFallback, true);
  assert.equal(okxLive.dotTone, 'green');
  assert.equal(okxLive.textTone, 'amber');

  const okxExplicit = getMarketFeedStatusDisplay(
    { ...baseWs, preferredFeed: 'OKX', feedSource: 'OKX_PUBLIC_FALLBACK', publicWsConnected: true },
    true
  );
  assert.equal(okxExplicit.label, 'OKX Feed: Live');
  assert.equal(okxExplicit.isOkxFallback, true);
  assert.equal(okxExplicit.isFallback, false);
  assert.equal(okxExplicit.dotTone, 'green');
  assert.equal(okxExplicit.textTone, 'green');

  const bybitPinnedOffline = getMarketFeedStatusDisplay(
    { ...baseWs, preferredFeed: 'BYBIT', feedSource: 'BYBIT_LIVE', publicWsConnected: false },
    true
  );
  assert.equal(bybitPinnedOffline.label, 'Bybit WS: Offline');
  assert.equal(bybitPinnedOffline.dotTone, 'red');

  const sim = getMarketFeedStatusDisplay(
    { ...baseWs, feedSource: 'SIMULATED_FALLBACK', publicWsConnected: true },
    true
  );
  assert.equal(sim.label, 'Feed: Simulated');
  assert.equal(sim.isSimulatedFallback, true);

  const down = getMarketFeedStatusDisplay({ ...baseWs, publicWsConnected: false }, true);
  assert.equal(down.label, 'Bybit WS: Reconnecting');
  assert.equal(down.dotTone, 'red');

  const socketDown = getMarketFeedStatusDisplay(baseWs, false);
  assert.equal(socketDown.label, 'Stream: Reconnecting');
  assert.equal(socketDown.dotTone, 'red');
});

test('evaluateSingleStrategyHealth: reports WARNING on unauthenticated private WS or recent error log', () => {
  const unauth = makeDashboardState();
  unauth.accounts[0].privateWsAuthenticated = false;
  unauth.wsHealth.privateWsAuthenticated = false;
  assert.equal(evaluateSingleStrategyHealth(unauth, NOW).level, 'WARNING');

  const withErr = makeDashboardState({
    recentLogs: [
      {
        id: 1,
        timestamp: NOW - 10 * 60_000,
        level: 'ERROR',
        component: 'Exec',
        message: 'Order rejected',
      },
    ],
  });
  const errHealth = evaluateSingleStrategyHealth(withErr, NOW);
  assert.equal(errHealth.level, 'WARNING');
  assert.equal(errHealth.recentLogs.length, 1);
});

test('evaluateUtaPortfolioHealth: distinguishes IDLE, HEALTHY, PAUSED, WARNING, and ERROR clearly', () => {
  const idle = evaluateUtaPortfolioHealth(makeUtaState(), false, NOW);
  assert.equal(idle.level, 'IDLE');

  const idleDirty = evaluateUtaPortfolioHealth(makeUtaState(), true, NOW);
  assert.equal(idleDirty.level, 'WARNING');

  const paused = evaluateUtaPortfolioHealth(
    makeUtaState({ mode: 'DEMO', enabled: false }),
    false,
    NOW
  );
  assert.equal(paused.level, 'PAUSED');

  const healthy = evaluateUtaPortfolioHealth(
    makeUtaState({
      mode: 'DEMO',
      enabled: true,
      subaccount: {
        dedicatedSubaccountId: 'sub-demo',
        subaccountLabel: 'Demo Sub',
        hasStoredCredentials: true,
      },
      runtime: {
        active: true,
        schedulerRunning: true,
        liveClientConnected: true,
        encryptionKeyConfigured: true,
        hasUsableCredentials: true,
        lastTickAt: NOW - 30_000,
        lastSuccessTickAt: NOW - 30_000,
        lastTickStatus: 'OK',
        lastLiveReconcileAt: NOW - 30_000,
        premCacheBars: 5000,
        premCacheSymbols: 10,
      },
    }),
    false,
    NOW
  );
  assert.equal(healthy.level, 'HEALTHY');

  // Tick failure MUST escalate to ERROR even when schedulerRunning is true!
  const tickErr = evaluateUtaPortfolioHealth(
    makeUtaState({
      mode: 'DEMO',
      enabled: true,
      subaccount: {
        dedicatedSubaccountId: 'sub-demo',
        subaccountLabel: 'Demo Sub',
        hasStoredCredentials: true,
      },
      runtime: {
        active: true,
        schedulerRunning: true,
        liveClientConnected: true,
        encryptionKeyConfigured: true,
        hasUsableCredentials: true,
        lastTickAt: NOW - 15_000,
        lastTickStatus: 'ERROR',
        lastTickError: 'Bybit retCode 10002: invalid request timestamp',
        consecutiveTickErrors: 2,
      },
    }),
    false,
    NOW
  );
  assert.equal(tickErr.level, 'ERROR');
  assert.ok(tickErr.issues.some((i) => i.detail.includes('10002')));

  // Empty prem_4h cache with active 4H sleeves reports WARNING with fetch-prem action
  const emptyPrem = evaluateUtaPortfolioHealth(
    makeUtaState({
      mode: 'PAPER',
      enabled: true,
      runtime: {
        active: true,
        schedulerRunning: true,
        lastTickAt: NOW - 20_000,
        lastTickStatus: 'OK',
        premCacheBars: 0,
        premCacheSymbols: 0,
      },
    }),
    false,
    NOW
  );
  assert.equal(emptyPrem.level, 'WARNING');
  assert.ok(emptyPrem.issues.some((i) => i.actionId === 'fetch-prem'));
});
