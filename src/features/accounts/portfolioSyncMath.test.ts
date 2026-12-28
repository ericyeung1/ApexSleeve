import test from 'node:test';
import assert from 'node:assert/strict';
import type { Position, SleeveState, WalletSnapshot } from '../../../shared/schemas/trading';
import type { BybitPositionSnapshot } from '../market-data/bybitClient';
import {
  buildBybitSyncSleeveId,
  computeBybitPositionSyncPlan,
  formatPortfolioRefreshSummaryMessage,
  mergeConsolidatedWalletCoins,
  normalizeWalletCoinHoldings,
  shouldSyncLiveEquityBaseline,
} from './portfolioSyncMath';

function makeLocalPosition(overrides: Partial<Position> = {}): Position {
  return {
    id: 'pos-1',
    accountId: 'acct-1',
    accountName: 'Main Bybit',
    sleeveId: 'BTCUSDT_A',
    symbol: 'BTCUSDT',
    engine: 'KELTNER_BREAKOUT',
    side: 'LONG',
    qty: 0.1,
    entryPrice: 90000,
    markPrice: 91000,
    stopLoss: 88000,
    takeProfit: 96000,
    trailingStopPrice: null,
    leverage: 3,
    notionalUsdt: 9100,
    marginUsdt: 3033.33,
    unrealizedPnl: 100,
    unrealizedPnlPct: 3.3,
    slDistancePct: 2.22,
    exchangeOrderId: 'ord-1',
    openedAt: 1700000000000,
    cumulativeFundingUsdt: 0,
    fundingIntervalHour: 8,
    ...overrides,
  };
}

function makeSleeve(id: string, symbol: Position['symbol']): SleeveState {
  return {
    id,
    accountId: 'acct-1',
    accountName: 'Main Bybit',
    symbol,
    engine: 'KELTNER_BREAKOUT',
    timeframe: '4H',
    enabled: true,
    allocatedEquity: 5000,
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
}

test('normalizeWalletCoinHoldings filters dust and sorts by USD value descending', () => {
  const holdings = normalizeWalletCoinHoldings([
    {
      coin: 'doge',
      walletBalance: 0,
      equity: 0,
      borrowAmount: 0,
      usdValue: 0,
      availableToWithdraw: 0,
    },
    {
      coin: 'btc',
      walletBalance: 0.25,
      equity: 0.25,
      borrowAmount: 0,
      usdValue: 22500.456,
      availableToWithdraw: 0.25,
      collateralSwitch: true,
    },
    {
      coin: 'USDT',
      walletBalance: 35000.12,
      equity: 35000.12,
      borrowAmount: 0,
      usdValue: 35000.12,
      availableToWithdraw: 28000,
      collateralSwitch: true,
    },
    {
      coin: 'SOL',
      walletBalance: 50,
      equity: 50,
      borrowAmount: 0,
      usdValue: 9500,
      availableToWithdraw: 50,
    },
  ]);

  assert.equal(holdings.length, 3);
  assert.deepEqual(
    holdings.map((c) => c.coin),
    ['USDT', 'BTC', 'SOL']
  );
  assert.equal(holdings[1].usdValue, 22500.46);
  assert.equal(holdings[1].collateralSwitch, true);
});

test('mergeConsolidatedWalletCoins sums coin balances across accounts', () => {
  const w1: WalletSnapshot = {
    source: 'BYBIT_UNIFIED',
    totalEquityUsdt: 15000,
    availableBalanceUsdt: 10000,
    totalMarginBalanceUsdt: 15000,
    cumulativeFundingUsdt: 0,
    coins: [
      {
        coin: 'USDT',
        walletBalance: 10000,
        equity: 10000,
        usdValue: 10000,
        borrowAmount: 0,
        availableToWithdraw: 8000,
        collateralSwitch: true,
      },
      {
        coin: 'BTC',
        walletBalance: 0.05,
        equity: 0.05,
        usdValue: 5000,
        borrowAmount: 0,
        availableToWithdraw: 0.05,
        collateralSwitch: true,
      },
    ],
    updatedAt: 1700000000000,
  };
  const w2: WalletSnapshot = {
    source: 'BYBIT_UNIFIED',
    totalEquityUsdt: 12000,
    availableBalanceUsdt: 9000,
    totalMarginBalanceUsdt: 12000,
    cumulativeFundingUsdt: 0,
    coins: [
      {
        coin: 'USDT',
        walletBalance: 7000,
        equity: 7000,
        usdValue: 7000,
        borrowAmount: 500,
        availableToWithdraw: 6000,
        collateralSwitch: true,
      },
      {
        coin: 'ETH',
        walletBalance: 2,
        equity: 2,
        usdValue: 5000,
        borrowAmount: 0,
        availableToWithdraw: 2,
      },
    ],
    updatedAt: 1700000000000,
  };

  const merged = mergeConsolidatedWalletCoins([w1, w2]);
  assert.equal(merged.length, 3);
  assert.equal(merged[0].coin, 'USDT');
  assert.equal(merged[0].usdValue, 17000);
  assert.equal(merged[0].borrowAmount, 500);
});

test('computeBybitPositionSyncPlan imports untracked Bybit position as EXCHANGE_SYNC', () => {
  const remote: BybitPositionSnapshot[] = [
    {
      symbol: 'ETHUSDT',
      side: 'Buy',
      size: 2.5,
      avgPrice: 3200,
      markPrice: 3320,
      leverage: 5,
      stopLoss: 3050,
      takeProfit: 3600,
      unrealisedPnl: 300,
    },
  ];

  const plan = computeBybitPositionSyncPlan({
    remotePositions: remote,
    localPositions: [],
    sleeves: [makeSleeve('ETHUSDT_A', 'ETHUSDT')],
    accountId: 'acct-1',
    accountName: 'Main Bybit',
    nowMs: 1700000100000,
  });

  assert.equal(plan.importedCount, 1);
  assert.equal(plan.updatedCount, 0);
  assert.equal(plan.closedCount, 0);
  assert.equal(plan.toUpsert.length, 1);
  assert.equal(plan.toUpsert[0].sleeveId, buildBybitSyncSleeveId('ETHUSDT'));
  assert.equal(plan.toUpsert[0].engine, 'EXCHANGE_SYNC');
  assert.equal(plan.toUpsert[0].side, 'LONG');
  assert.equal(plan.toUpsert[0].qty, 2.5);
  assert.equal(plan.toUpsert[0].unrealizedPnl, 300);
});

test('computeBybitPositionSyncPlan updates single matching strategy sleeve and removes closed positions', () => {
  const localBtc = makeLocalPosition({
    sleeveId: 'BTCUSDT_A',
    symbol: 'BTCUSDT',
    side: 'LONG',
    qty: 0.1,
    entryPrice: 90000,
  });
  const localSolClosedOnBybit = makeLocalPosition({
    id: 'pos-sol',
    sleeveId: 'SOLUSDT_A',
    symbol: 'SOLUSDT',
    side: 'SHORT',
    qty: 20,
    entryPrice: 180,
  });

  const remote: BybitPositionSnapshot[] = [
    {
      symbol: 'BTCUSDT',
      side: 'Buy',
      size: 0.15,
      avgPrice: 90500,
      markPrice: 92000,
      leverage: 4,
      stopLoss: 88500,
      takeProfit: 97000,
      unrealisedPnl: 225,
    },
  ];

  const plan = computeBybitPositionSyncPlan({
    remotePositions: remote,
    localPositions: [localBtc, localSolClosedOnBybit],
    sleeves: [makeSleeve('BTCUSDT_A', 'BTCUSDT'), makeSleeve('SOLUSDT_A', 'SOLUSDT')],
    accountId: 'acct-1',
    accountName: 'Main Bybit',
    nowMs: 1700000200000,
  });

  assert.equal(plan.updatedCount, 1);
  assert.equal(plan.closedCount, 1);
  assert.equal(plan.importedCount, 0);
  assert.deepEqual(plan.toDeleteSleeveIds, ['SOLUSDT_A']);
  assert.equal(plan.toUpsert.length, 1);
  assert.equal(plan.toUpsert[0].sleeveId, 'BTCUSDT_A');
  assert.equal(plan.toUpsert[0].qty, 0.15);
  assert.equal(plan.toUpsert[0].entryPrice, 90500);
  assert.ok(
    plan.sleeveSideUpdates.some((u) => u.sleeveId === 'SOLUSDT_A' && u.currentSide === null)
  );
});

test('computeBybitPositionSyncPlan preserves multi-sleeve attribution and imports residual external qty', () => {
  const sleeveA = makeLocalPosition({
    id: 'p-a',
    sleeveId: 'BTCUSDT_A',
    symbol: 'BTCUSDT',
    side: 'LONG',
    qty: 0.1,
  });
  const sleeveB = makeLocalPosition({
    id: 'p-b',
    sleeveId: 'BTCUSDT_B',
    symbol: 'BTCUSDT',
    engine: 'SUPERTREND_EMA200',
    side: 'LONG',
    qty: 0.1,
  });

  const remote: BybitPositionSnapshot[] = [
    {
      symbol: 'BTCUSDT',
      side: 'Buy',
      size: 0.35,
      avgPrice: 90000,
      markPrice: 91000,
      leverage: 3,
      stopLoss: null,
      takeProfit: null,
      unrealisedPnl: 350,
    },
  ];

  const plan = computeBybitPositionSyncPlan({
    remotePositions: remote,
    localPositions: [sleeveA, sleeveB],
    sleeves: [makeSleeve('BTCUSDT_A', 'BTCUSDT'), makeSleeve('BTCUSDT_B', 'BTCUSDT')],
    accountId: 'acct-1',
    accountName: 'Main Bybit',
    nowMs: 1700000300000,
  });

  assert.equal(plan.importedCount, 1);
  assert.equal(plan.toUpsert.length, 3);
  const residual = plan.toUpsert.find((p) => p.sleeveId === buildBybitSyncSleeveId('BTCUSDT'));
  assert.ok(residual);
  assert.equal(residual.qty, 0.15);
});

test('shouldSyncLiveEquityBaseline aligns live accounts still on default paper equity', () => {
  const firstLivePull = shouldSyncLiveEquityBaseline({
    mode: 'DEMO',
    liveEquityUsdt: 100000,
    initialPaperEquity: 25000,
    startingEquity: 25000,
    dayStartEquity: 25000,
    tradeCount: 0,
    hadPriorLiveWalletSnapshot: false,
  });
  assert.equal(firstLivePull.syncStartingEquity, true);
  assert.equal(firstLivePull.syncDayStartEquity, true);
  assert.equal(firstLivePull.syncSleeveAllocations, true);

  const paperDecision = shouldSyncLiveEquityBaseline({
    mode: 'PAPER',
    liveEquityUsdt: 100000,
    initialPaperEquity: 25000,
    startingEquity: 25000,
    dayStartEquity: 25000,
    tradeCount: 0,
    hadPriorLiveWalletSnapshot: false,
  });
  assert.equal(paperDecision.syncStartingEquity, false);

  const alreadyLiveWithTrades = shouldSyncLiveEquityBaseline({
    mode: 'MAINNET',
    liveEquityUsdt: 52400,
    initialPaperEquity: 25000,
    startingEquity: 50000,
    dayStartEquity: 51000,
    tradeCount: 12,
    hadPriorLiveWalletSnapshot: true,
  });
  assert.equal(alreadyLiveWithTrades.syncStartingEquity, false);
  assert.equal(alreadyLiveWithTrades.syncDayStartEquity, false);
});

test('formatPortfolioRefreshSummaryMessage handles single, all-ok, and partial failure', () => {
  const single = formatPortfolioRefreshSummaryMessage([
    {
      ok: true,
      accountId: 'a1',
      accountName: 'Demo',
      mode: 'DEMO',
      walletSynced: true,
      positionsSynced: true,
      totalEquityUsdt: 100000,
      availableBalanceUsdt: 95000,
      openPositionCount: 2,
      importedPositions: 1,
      updatedPositions: 1,
      closedPositions: 0,
      coinCount: 3,
      latencyMs: 145,
      syncedAt: Date.now(),
      message: 'Synced Demo ($100,000.00)',
    },
  ]);
  assert.equal(single, 'Synced Demo ($100,000.00)');

  const partial = formatPortfolioRefreshSummaryMessage([
    {
      ok: true,
      accountId: 'a1',
      accountName: 'Paper',
      mode: 'PAPER',
      walletSynced: true,
      positionsSynced: true,
      totalEquityUsdt: 25000,
      availableBalanceUsdt: 25000,
      openPositionCount: 1,
      importedPositions: 0,
      updatedPositions: 0,
      closedPositions: 0,
      coinCount: 1,
      latencyMs: 5,
      syncedAt: Date.now(),
      message: 'OK',
    },
    {
      ok: false,
      accountId: 'a2',
      accountName: 'Live',
      mode: 'MAINNET',
      walletSynced: false,
      positionsSynced: false,
      totalEquityUsdt: null,
      availableBalanceUsdt: null,
      openPositionCount: 0,
      importedPositions: 0,
      updatedPositions: 0,
      closedPositions: 0,
      coinCount: 0,
      latencyMs: 220,
      syncedAt: Date.now(),
      message: 'Invalid API key',
    },
  ]);
  assert.equal(partial, 'Refreshed 1/2 accounts (1 failed).');
});

test('ExecutionService.pullPortfolioFromBybit persists wallet coins, imports live positions, and removes closed positions in SQLite', async () => {
  const { openDatabase } = await import('../../db/database');
  const { ExecutionRepository } = await import('../execution/executionRepository');
  const { ExecutionService } = await import('../execution/executionService');
  const { AlertService } = await import('../alerts/alertService');

  const db = openDatabase(':memory:');
  const execRepo = new ExecutionRepository(db, 'acct-demo', 'Bybit Demo Desk');
  execRepo.replaceSleeves([makeSleeve('BTCUSDT_A', 'BTCUSDT')]);

  const loadedSymbols: string[] = [];
  const marketDataStub = {
    getPrice: (sym: string) => (sym === 'BTCUSDT' ? 92000 : sym === 'ETHUSDT' ? 3350 : 100),
    getInstrument: (sym: string) => ({
      symbol: sym,
      qtyStep: 0.001,
      minOrderQty: 0.001,
      tickSize: 0.1,
      maxLeverage: 50,
    }),
    getOrderbook: () => ({ bidPrice: 91999, askPrice: 92001 }),
    ensureSymbolsLoaded: (syms: string[]) => {
      loadedSymbols.push(...syms);
    },
  };

  let remotePositionsResponse: BybitPositionSnapshot[] = [
    {
      symbol: 'ETHUSDT',
      side: 'Buy',
      size: 1.5,
      avgPrice: 3200,
      markPrice: 3350,
      leverage: 5,
      stopLoss: 3000,
      takeProfit: 3700,
      unrealisedPnl: 225,
    },
  ];

  const bybitStub = {
    hasCredentials: () => true,
    syncServerTime: async () => 0,
    fetchWalletBalance: async () => ({
      totalEquityUsdt: 48250.5,
      availableBalanceUsdt: 39100.25,
      totalMarginBalanceUsdt: 48250.5,
      btcSpotQty: 0.1,
      btcSpotValueUsdt: 9200,
      usdtWalletBalance: 39050.5,
      usdtBorrowBalance: 0,
      accountImRatePct: 12.4,
      accountMmRatePct: 3.1,
      totalMaintenanceMarginUsdt: 1495.77,
      coins: [
        {
          coin: 'USDT',
          walletBalance: 39050.5,
          equity: 39050.5,
          borrowAmount: 0,
          usdValue: 39050.5,
          availableToWithdraw: 35000,
          collateralSwitch: true,
        },
        {
          coin: 'BTC',
          walletBalance: 0.1,
          equity: 0.1,
          borrowAmount: 0,
          usdValue: 9200,
          availableToWithdraw: 0.1,
          collateralSwitch: true,
        },
      ],
      timestamp: 1700001000000,
    }),
    fetchSpotCollateralInfo: async () => ({
      currency: 'BTC',
      collateralSwitch: true,
      collateralRatio: 0.95,
      borrowAmount: 0,
      hourlyBorrowRate: 0,
      estimatedBorrowAprPct: 0,
    }),
    fetchOpenPositions: async () => remotePositionsResponse,
    fetchRealtimeOrders: async () => [],
  };

  const config = {
    mode: 'DEMO' as const,
    preset: '8Sleeve_Dual' as const,
    riskProfile: 'BALANCED' as const,
    riskPerTradePct: 6,
    maxLeverage: 5,
    slAtrMultiplier: 1.5,
    slMinDistancePct: 1.5,
    slMaxDistancePct: 8,
    tpRMultiple: 2.5,
    useTrailingAtrStop: false,
    trailingAtrMultiplier: 2,
    orderMode: 'POST_ONLY_LIMIT' as const,
    postOnlyTimeoutSec: 30,
    postOnlyFallback: 'MARKET' as const,
    chaseMaxAttempts: 4,
    chaseIntervalSec: 5,
    chaseMaxDriftBps: 25,
    twapSlices: 4,
    twapIntervalSec: 15,
    btcTimeframeOverride: '4H' as const,
    maxDailyDrawdownPct: 10,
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
    activeCustomStrategyId: null,
    discordWebhookUrl: '',
    telegramEnabled: false,
    telegramConfigured: false,
    lastRebalanceAt: 1700000000000,
    tradingSymbols: ['BTCUSDT', 'ETHUSDT'],
  };

  const alertService = new AlertService(() => '', '', '', () => {});
  const service = new ExecutionService(
    execRepo,
    marketDataStub as never,
    bybitStub as never,
    alertService,
    () => config,
    () => 48250.5,
    () => {}
  );

  // Pull #1: imports wallet coins, UTA margin rates, and live ETHUSDT position
  const res1 = await service.pullPortfolioFromBybit({ accountName: 'Bybit Demo Desk' });
  assert.equal(res1.ok, true);
  assert.equal(res1.walletSynced, true);
  assert.equal(res1.positionsSynced, true);
  assert.equal(res1.totalEquityUsdt, 48250.5);
  assert.equal(res1.coinCount, 2);
  assert.equal(res1.importedPositions, 1);
  assert.equal(res1.openPositionCount, 1);
  assert.ok(loadedSymbols.includes('ETHUSDT'));

  const savedWallet = execRepo.getWalletSnapshot();
  assert.ok(savedWallet);
  assert.equal(savedWallet.source, 'BYBIT_UNIFIED');
  assert.equal(savedWallet.totalEquityUsdt, 48250.5);
  assert.equal(savedWallet.accountMmRatePct, 3.1);
  assert.equal(savedWallet.accountImRatePct, 12.4);
  assert.equal(savedWallet.coins?.length, 2);
  assert.equal(savedWallet.coins?.[0].coin, 'USDT');

  const savedPositions = execRepo.getPositions();
  assert.equal(savedPositions.length, 1);
  assert.equal(savedPositions[0].sleeveId, 'BYBIT_SYNC_ETHUSDT');
  assert.equal(savedPositions[0].engine, 'EXCHANGE_SYNC');
  assert.equal(savedPositions[0].qty, 1.5);

  // Pull #2: position closed externally on Bybit -> removed cleanly from SQLite
  remotePositionsResponse = [];
  const res2 = await service.pullPortfolioFromBybit({ accountName: 'Bybit Demo Desk' });
  assert.equal(res2.ok, true);
  assert.equal(res2.closedPositions, 1);
  assert.equal(res2.openPositionCount, 0);
  assert.equal(execRepo.getPositions().length, 0);

  db.close();
});

