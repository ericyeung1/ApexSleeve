import assert from 'node:assert/strict';
import test from 'node:test';
import { buildIdlsV2FullNeutralQuarterlyExampleSpec } from '../../../shared/schemas/strategySpec';
import {
  BotConfigSchema,
  MAX_TRADING_SYMBOLS_PER_ACCOUNT,
  UpdateBotConfigInputSchema,
  type BotConfig,
  type Position,
  type SleeveState,
} from '../../../shared/schemas/trading';
import type { AppEnv } from '../../config/env';
import { openDatabase } from '../../db/database';
import { AccountManager } from '../accounts/accountManager';
import { AlertService } from '../alerts/alertService';
import type { BybitRealtimeOrder } from '../market-data/bybitClient';
import { PortfolioRepository } from '../portfolio/portfolioRepository';
import { PortfolioService } from '../portfolio/portfolioService';
import { UtaPortfolioService } from '../uta-portfolio/utaPortfolioService';
import { ExecutionRepository } from './executionRepository';
import { ExecutionService } from './executionService';

function makeLiveConfig(overrides: Partial<BotConfig> = {}): BotConfig {
  return {
    mode: 'DEMO',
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
    orderMode: 'MARKET',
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
    botPaused: false,
    dailyDrawdownTripped: false,
    lastRebalanceAt: Date.now(),
    discordWebhookUrl: '',
    telegramEnabled: false,
    tradingSymbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'DOGEUSDT'],
    ...overrides,
  };
}

function makeSleeve(overrides: Partial<SleeveState> = {}): SleeveState {
  return {
    id: 'ETHUSDT_KELTNER',
    symbol: 'ETHUSDT',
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
    ema20: 3000,
    atr14: 60,
    keltnerUpper: 3120,
    keltnerLower: 2880,
    supertrendValue: 2900,
    supertrendDir: 1,
    ema200: 2800,
    lastEvaluatedCloseTime: 1700000000000,
    ...overrides,
  };
}

function makeMarketDataStub(price: number = 3000) {
  return {
    getPrice: () => price,
    getInstrument: (symbol: string) => ({
      symbol,
      qtyStep: 0.01,
      minOrderQty: 0.01,
      tickSize: 0.1,
      maxLeverage: 25,
    }),
    getOrderbook: (symbol: string) => ({
      symbol,
      bidPrice: price - 0.1,
      bidSize: 50,
      askPrice: price + 0.1,
      askSize: 50,
      midPrice: price,
      spreadBps: 0.67,
      imbalance: 0,
      updatedAt: Date.now(),
    }),
    getTickers: () => ({
      ETHUSDT: { symbol: 'ETHUSDT', price, change24hPct: 0, updatedAt: Date.now() },
      BTCUSDT: { symbol: 'BTCUSDT', price: 90000, change24hPct: 0, updatedAt: Date.now() },
    }),
    getOrderbooks: () => ({}),
    getCandles: () => [],
    getFundingSnapshot: () => null,
    getSpreadBps: () => 0.67,
    getHoursUntilDelisting: () => null,
    ensureSymbolsLoaded: () => {},
    getWsHealth: () => ({
      publicWsConnected: false,
      privateWsConnected: false,
      privateWsAuthenticated: false,
      feedSource: 'SIMULATED_FALLBACK' as const,
      lastTickAt: null,
      lastPrivateEventAt: null,
      clockSkewMs: 0,
      reconnectCount: 0,
      privateReconnectCount: 0,
      latencyMs: 0,
    }),
    shutdown: () => {},
  };
}

test('Phase 4.1: Failed live placeOrder inside closeSleevePosition keeps SQLite position, records no TradeRecord/FILLED close order, and throws + alerts', async () => {
  const db = openDatabase(':memory:');
  try {
    const execRepo = new ExecutionRepository(db, 'acct-live', 'Live Desk');
    const sleeve = makeSleeve({ currentSide: 'LONG' });
    execRepo.replaceSleeves([sleeve]);

    const position: Position = {
      id: 'pos-eth-1',
      sleeveId: sleeve.id,
      symbol: 'ETHUSDT',
      engine: 'KELTNER_BREAKOUT',
      side: 'LONG',
      qty: 1.5,
      entryPrice: 3000,
      markPrice: 3050,
      stopLoss: 2880,
      takeProfit: 3360,
      trailingStopPrice: null,
      leverage: 2,
      notionalUsdt: 4500,
      marginUsdt: 2250,
      unrealizedPnl: 75,
      unrealizedPnlPct: 3.33,
      slDistancePct: 4,
      exchangeOrderId: 'ex-open-1',
      openedAt: 1700000000000,
    };
    execRepo.upsertPosition(position);

    const alertsSent: Array<{ type: string; title: string; body: string }> = [];
    const alertStub = {
      sendAlert: async (type: string, title: string, body: string) => {
        alertsSent.push({ type, title, body });
      },
    } as unknown as AlertService;

    const logs: Array<{ level: string; comp: string; msg: string }> = [];
    const bybitStub = {
      hasCredentials: () => true,
      placeOrder: async () => {
        throw new Error('Bybit 503 service unavailable');
      },
    };

    const config = makeLiveConfig({ mode: 'MAINNET' });
    const service = new ExecutionService(
      execRepo,
      makeMarketDataStub(3050) as never,
      bybitStub as never,
      alertStub,
      () => config,
      () => 10000,
      (level, comp, msg) => logs.push({ level, comp, msg })
    );

    await assert.rejects(
      () =>
        service.closeSleevePosition({
          position,
          exitPrice: 3050,
          reason: 'MANUAL_CLOSE',
          timestamp: 1700001000000,
        }),
      /Bybit 503 service unavailable/
    );

    // Position MUST remain tracked in SQLite for retry/reconciliation
    const surviving = execRepo.getPositionBySleeveId(sleeve.id);
    assert.ok(surviving, 'SQLite position must remain after failed live close');
    assert.equal(surviving?.qty, 1.5);

    // Sleeve currentSide must NOT be cleared
    const updatedSleeve = execRepo.getSleeveById(sleeve.id);
    assert.equal(updatedSleeve?.currentSide, 'LONG');

    // No TradeRecord and no FILLED close order inserted
    assert.equal(execRepo.getTrades({ limit: 20 }).length, 0);
    assert.equal(execRepo.getRecentOrders(20).length, 0);

    // Alert and ERROR log must have been emitted
    assert.ok(logs.some((l) => l.level === 'ERROR' && l.msg.includes('Bybit close order failed')));
    assert.ok(alertsSent.some((a) => a.type === 'ERROR' && a.title.includes('Close Order Failed')));
  } finally {
    db.close();
  }
});

test('Phase 4.2: finalizeFilledPosition preserves concurrent SleeveState updates and deduplicates fills when privateExecution arrives later with execId', async () => {
  const db = openDatabase(':memory:');
  try {
    const execRepo = new ExecutionRepository(db, 'acct-dedup', 'Dedup Desk');
    const staleSleeve = makeSleeve({
      allocatedEquity: 5000,
      realizedPnl: 0,
      enabled: true,
      lockoutDirection: null,
    });
    execRepo.replaceSleeves([staleSleeve]);

    let capturedOrderLinkId = '';
    const bybitStub = {
      hasCredentials: () => true,
      ensureMarginModeAndLeverage: async () => {},
      placeOrder: async (req: { orderLinkId?: string }) => {
        capturedOrderLinkId = req.orderLinkId ?? '';
        // Simulate concurrent SleeveState update (e.g. funding settlement + lockout/disable)
        // landing in SQLite BEFORE finalizeFilledPosition writes currentSide
        const current = execRepo.getSleeveById(staleSleeve.id)!;
        execRepo.updateSleeve({
          ...current,
          allocatedEquity: 5123.45,
          realizedPnl: 123.45,
          enabled: false,
          lockoutDirection: 'SHORT',
        });
        return { orderId: 'bybit-mkt-1001', orderLinkId: capturedOrderLinkId };
      },
    };

    const config = makeLiveConfig({ mode: 'DEMO', orderMode: 'MARKET' });
    const service = new ExecutionService(
      execRepo,
      makeMarketDataStub(3000) as never,
      bybitStub as never,
      new AlertService(() => '', '', '', () => {}),
      () => config,
      () => 10000,
      () => {}
    );

    const pos = await service.openSleevePosition({
      sleeve: staleSleeve,
      side: 'LONG',
      entryPrice: 3000,
      atr14: 60,
      timestamp: 1700002000000,
    });
    assert.ok(pos, 'live market position should open');

    // Concurrent SleeveState updates must be preserved alongside currentSide = 'LONG'
    const sleeveAfterOpen = execRepo.getSleeveById(staleSleeve.id)!;
    assert.equal(sleeveAfterOpen.currentSide, 'LONG');
    assert.equal(sleeveAfterOpen.allocatedEquity, 5123.45);
    assert.equal(sleeveAfterOpen.realizedPnl, 123.45);
    assert.equal(sleeveAfterOpen.enabled, false);
    assert.equal(sleeveAfterOpen.lockoutDirection, 'SHORT');

    // Initially 1 synthetic fill exists (exec_id = NULL)
    const fillsBeforeWs = execRepo.getRecentFills(20);
    assert.equal(fillsBeforeWs.length, 1);

    // Private WS execution arrives later with real execId for the same live order
    await service.handlePrivateExecution({
      execId: 'bybit-exec-9991',
      orderId: 'bybit-mkt-1001',
      orderLinkId: capturedOrderLinkId,
      symbol: 'ETHUSDT',
      side: 'Buy',
      execType: 'Trade',
      stopOrderType: '',
      execQty: pos.qty,
      execPrice: 3001.2,
      execFee: 0.42,
      feeRate: 0.00055,
      isMaker: false,
      closedSize: 0,
      execTime: 1700002000500,
    });

    // Must still have exactly 1 fill (replaced synthetic fill, not double-inserted)
    const fillsAfterWs = execRepo.getRecentFills(20);
    assert.equal(fillsAfterWs.length, 1);
    assert.equal(fillsAfterWs[0].fillPrice, 3001.2);
    assert.equal(fillsAfterWs[0].feeUsdt, 0.42);
    assert.equal(execRepo.hasExecId('bybit-exec-9991'), true);

    // Replaying the same execId again must remain idempotent
    await service.handlePrivateExecution({
      execId: 'bybit-exec-9991',
      orderId: 'bybit-mkt-1001',
      orderLinkId: capturedOrderLinkId,
      symbol: 'ETHUSDT',
      side: 'Buy',
      execType: 'Trade',
      stopOrderType: '',
      execQty: pos.qty,
      execPrice: 3001.2,
      execFee: 0.42,
      feeRate: 0.00055,
      isMaker: false,
      closedSize: 0,
      execTime: 1700002000500,
    });
    assert.equal(execRepo.getRecentFills(20).length, 1);

    // Order filledQty must not be doubled
    const orderAfterWs = execRepo.getOrderByExchangeOrLinkId('bybit-mkt-1001', capturedOrderLinkId);
    assert.ok(orderAfterWs);
    assert.equal(orderAfterWs?.filledQty, pos.qty);
    assert.equal(orderAfterWs?.remainingQty, 0);
  } finally {
    db.close();
  }
});

test('Phase 4.3: Post-Only error/timeout calls fetchRealtimeOrders before Market fallback (aborts if order exists/filled, falls back only on confirmed absence)', async () => {
  // Case A: placeOrder times out, but fetchRealtimeOrders confirms the Limit order was already FILLED
  {
    const db = openDatabase(':memory:');
    try {
      const execRepo = new ExecutionRepository(db, 'acct-po-exists', 'PO Exists');
      const sleeve = makeSleeve();
      execRepo.replaceSleeves([sleeve]);

      const placeOrderCalls: Array<{ orderType: string; orderLinkId?: string }> = [];
      const realtimeQueries: Array<{ symbol?: string; orderLinkId?: string }> = [];

      const bybitStub = {
        hasCredentials: () => true,
        ensureMarginModeAndLeverage: async () => {},
        placeOrder: async (req: { orderType: string; orderLinkId?: string }) => {
          placeOrderCalls.push({ orderType: req.orderType, orderLinkId: req.orderLinkId });
          throw new Error('Request timeout after 10000ms');
        },
        fetchRealtimeOrders: async (params?: { symbol?: string; orderLinkId?: string }): Promise<BybitRealtimeOrder[]> => {
          realtimeQueries.push(params ?? {});
          return [
            {
              orderId: 'bybit-po-already-filled',
              orderLinkId: params?.orderLinkId ?? '',
              symbol: 'ETHUSDT',
              side: 'Buy',
              orderStatus: 'Filled',
              qty: 1.0,
              cumExecQty: 1.0,
              leavesQty: 0,
              avgPrice: 2999.9,
              price: 2999.9,
              stopOrderType: '',
              triggerPrice: null,
              reduceOnly: false,
            },
          ];
        },
      };

      const config = makeLiveConfig({
        mode: 'DEMO',
        orderMode: 'POST_ONLY_LIMIT',
        postOnlyFallback: 'MARKET',
      });
      const service = new ExecutionService(
        execRepo,
        makeMarketDataStub(3000) as never,
        bybitStub as never,
        new AlertService(() => '', '', '', () => {}),
        () => config,
        () => 10000,
        () => {}
      );

      const pos = await service.openSleevePosition({
        sleeve,
        side: 'LONG',
        entryPrice: 3000,
        atr14: 60,
        timestamp: 1700003000000,
      });

      assert.equal(realtimeQueries.length, 1, 'must verify order via fetchRealtimeOrders first');
      assert.equal(realtimeQueries[0].symbol, 'ETHUSDT');
      assert.ok(realtimeQueries[0].orderLinkId);
      assert.equal(placeOrderCalls.length, 1, 'must NOT issue a Market fallback when order already filled');
      assert.equal(placeOrderCalls[0].orderType, 'Limit');
      assert.ok(pos, 'existing filled order should be finalized as position');
      assert.equal(pos?.exchangeOrderId, 'bybit-po-already-filled');
      assert.equal(pos?.entryPrice, 2999.9);
      service.shutdown();
    } finally {
      db.close();
    }
  }

  // Case B: placeOrder throws, fetchRealtimeOrders confirms absence -> Market fallback proceeds
  {
    const db = openDatabase(':memory:');
    try {
      const execRepo = new ExecutionRepository(db, 'acct-po-absent', 'PO Absent');
      const sleeve = makeSleeve();
      execRepo.replaceSleeves([sleeve]);

      const placeOrderCalls: Array<{ orderType: string; orderLinkId?: string }> = [];
      let realtimeQueryCount = 0;

      const bybitStub = {
        hasCredentials: () => true,
        ensureMarginModeAndLeverage: async () => {},
        placeOrder: async (req: { orderType: string; orderLinkId?: string }) => {
          placeOrderCalls.push({ orderType: req.orderType, orderLinkId: req.orderLinkId });
          if (req.orderType === 'Limit') {
            throw new Error('EC_PostOnlyWillTakeLiquidity');
          }
          return { orderId: 'bybit-mkt-fallback-1', orderLinkId: req.orderLinkId ?? '' };
        },
        fetchRealtimeOrders: async (): Promise<BybitRealtimeOrder[]> => {
          realtimeQueryCount += 1;
          return [];
        },
      };

      const config = makeLiveConfig({
        mode: 'DEMO',
        orderMode: 'POST_ONLY_LIMIT',
        postOnlyFallback: 'MARKET',
      });
      const service = new ExecutionService(
        execRepo,
        makeMarketDataStub(3000) as never,
        bybitStub as never,
        new AlertService(() => '', '', '', () => {}),
        () => config,
        () => 10000,
        () => {}
      );

      const pos = await service.openSleevePosition({
        sleeve,
        side: 'LONG',
        entryPrice: 3000,
        atr14: 60,
        timestamp: 1700003100000,
      });

      assert.equal(realtimeQueryCount, 1);
      assert.equal(placeOrderCalls.length, 2, 'should issue Market fallback after confirmed absence');
      assert.equal(placeOrderCalls[0].orderType, 'Limit');
      assert.equal(placeOrderCalls[1].orderType, 'Market');
      assert.ok(pos);
      assert.equal(pos?.exchangeOrderId, 'bybit-mkt-fallback-1');
      service.shutdown();
    } finally {
      db.close();
    }
  }
});

test('Phase 4.4: Bidirectional UTA protection rejects activating IDLS_V2 on an account bound to UTA', async () => {
  const db = openDatabase(':memory:');
  const envStub: AppEnv = {
    PORT: 3000,
    NODE_ENV: 'test',
    TRADING_MODE: 'PAPER',
    SQLITE_PATH: ':memory:',
    INITIAL_PAPER_EQUITY: 25000,
    BYBIT_API_KEY: '',
    BYBIT_API_SECRET: '',
    BYBIT_RECV_WINDOW: 5000,
    APP_AUTH_SECRET: 'test-phase4-auth-secret-material-32chars',
    ACCOUNT_ENCRYPTION_KEY: 'test-phase4-encryption-key-material-32chars',
    DISCORD_WEBHOOK_URL: '',
    TELEGRAM_BOT_TOKEN: '',
    TELEGRAM_CHAT_ID: '',
    APP_URL: 'http://localhost:3000',
  };

  const marketDataStub = makeMarketDataStub(3000);
  const accountManager = new AccountManager(db, marketDataStub as never, envStub);
  await accountManager.initializeAll();

  const utaService = new UtaPortfolioService(
    db,
    accountManager,
    marketDataStub as never,
    {} as never,
    envStub
  );

  try {
    // Bind UTA 7-Engine Portfolio to the non-protected paper subaccount ("sub-keltner-alpha")
    utaService.bindDedicatedSubaccount({
      dedicatedSubaccountId: 'uta-ded-sub-001',
      subaccountLabel: 'UTA Dedicated 7-Engine',
      bybitUid: '99887766',
      linkedApexAccountId: 'sub-keltner-alpha',
      recvWindow: 5000,
    });

    // Save the IDLS_V2 strategy spec into StrategyRepository
    const idlsSpec = buildIdlsV2FullNeutralQuarterlyExampleSpec();
    accountManager.getStrategyRepository().create(idlsSpec);

    // Attempting to activate IDLS_V2 on the UTA-bound account MUST be rejected
    await assert.rejects(
      () => accountManager.activateCustomStrategy(idlsSpec.id, 'sub-keltner-alpha'),
      /already bound to the isolated UTA 7-Engine Portfolio/i
    );

    // Activating on an UNBOUND account ("default") still succeeds
    const res = await accountManager.activateCustomStrategy(idlsSpec.id, 'default');
    assert.equal(res.accountId, 'default');
  } finally {
    utaService.shutdown();
    accountManager.shutdown();
    db.close();
  }
});

test('Phase 4.5: PortfolioService emits unique decrementing negative fallback IDs and aligns tradingSymbols cap with shared schema', () => {
  const db = openDatabase(':memory:');
  try {
    const portfolioRepo = new PortfolioRepository(db, 'acct-fallback', 'Fallback Desk');
    const execRepo = new ExecutionRepository(db, 'acct-fallback', 'Fallback Desk');
    const portfolioService = new PortfolioService(
      portfolioRepo,
      execRepo,
      makeMarketDataStub(3000) as never,
      {
        accountId: 'acct-fallback',
        accountName: 'Fallback Desk',
        mode: 'PAPER',
        initialPaperEquity: 25000,
        discordWebhookUrl: '',
        telegramEnabled: false,
        hasBybitCredentials: () => false,
      }
    );

    // Force portfolioRepo.recordStrategyAction to fail to exercise the fallback ID path
    const repoMutable = portfolioRepo as unknown as {
      recordStrategyAction: () => never;
    };
    repoMutable.recordStrategyAction = () => {
      throw new Error('SQLITE_BUSY');
    };

    const a1 = portfolioService.recordStrategyAction({
      category: 'SCAN',
      actionType: 'SCAN_1',
      outcome: 'SCANNED',
      summary: 'first fallback',
    });
    const a2 = portfolioService.recordStrategyAction({
      category: 'SCAN',
      actionType: 'SCAN_2',
      outcome: 'SCANNED',
      summary: 'second fallback',
    });

    assert.equal(a1.id, -1);
    assert.equal(a2.id, -2);
    assert.notEqual(a1.id, a2.id);

    // Schema & runtime tradingSymbols cap use the same single source of truth
    const manySymbols = Array.from({ length: 205 }, (_, i) => `COIN${i}USDT`);
    assert.equal(
      UpdateBotConfigInputSchema.safeParse({ tradingSymbols: manySymbols }).success,
      true
    );
    const tooManySymbols = Array.from(
      { length: MAX_TRADING_SYMBOLS_PER_ACCOUNT + 1 },
      (_, i) => `COIN${i}USDT`
    );
    assert.equal(
      BotConfigSchema.safeParse(makeLiveConfig({ tradingSymbols: tooManySymbols })).success,
      false
    );
    portfolioService.shutdown();
  } finally {
    db.close();
  }
});

test('Cleanup: Post-Only fallback requires exact orderLinkId match and handlePrivateExecution recomputes weighted avgFillPrice on split fills', async () => {
  // Part 1: Unrelated order in realtimeOrders[0] with different orderLinkId must NOT block Market fallback
  {
    const db = openDatabase(':memory:');
    try {
      const execRepo = new ExecutionRepository(db, 'acct-po-exact', 'PO Exact');
      const sleeve = makeSleeve();
      execRepo.replaceSleeves([sleeve]);

      const placeOrderCalls: Array<{ orderType: string }> = [];
      const bybitStub = {
        hasCredentials: () => true,
        ensureMarginModeAndLeverage: async () => {},
        placeOrder: async (req: { orderType: string; orderLinkId?: string }) => {
          placeOrderCalls.push({ orderType: req.orderType });
          if (req.orderType === 'Limit') {
            throw new Error('EC_PostOnlyWillTakeLiquidity');
          }
          return { orderId: 'bybit-mkt-exact-1', orderLinkId: req.orderLinkId ?? '' };
        },
        fetchRealtimeOrders: async (): Promise<BybitRealtimeOrder[]> => [
          {
            orderId: 'unrelated-order-999',
            orderLinkId: 'some-other-link-id',
            symbol: 'ETHUSDT',
            side: 'Buy',
            orderStatus: 'Filled',
            qty: 1,
            cumExecQty: 1,
            leavesQty: 0,
            avgPrice: 3000,
            price: 3000,
            stopOrderType: '',
            triggerPrice: null,
            reduceOnly: false,
          },
        ],
      };

      const config = makeLiveConfig({
        mode: 'DEMO',
        orderMode: 'POST_ONLY_LIMIT',
        postOnlyFallback: 'MARKET',
      });
      const service = new ExecutionService(
        execRepo,
        makeMarketDataStub(3000) as never,
        bybitStub as never,
        new AlertService(() => '', '', '', () => {}),
        () => config,
        () => 10000,
        () => {}
      );

      const pos = await service.openSleevePosition({
        sleeve,
        side: 'LONG',
        entryPrice: 3000,
        atr14: 60,
        timestamp: 1700005000000,
      });

      assert.equal(placeOrderCalls.length, 2, 'Unrelated realtimeOrders[0] must not suppress Market fallback');
      assert.equal(pos?.exchangeOrderId, 'bybit-mkt-exact-1');
      service.shutdown();
    } finally {
      db.close();
    }
  }

  // Part 2: Additional split fills on an already-finalized order recompute weighted avgFillPrice
  {
    const db = openDatabase(':memory:');
    try {
      const execRepo = new ExecutionRepository(db, 'acct-split-avg', 'Split Avg');
      const sleeve = makeSleeve();
      execRepo.replaceSleeves([sleeve]);

      const config = makeLiveConfig({ mode: 'DEMO', orderMode: 'MARKET' });
      const service = new ExecutionService(
        execRepo,
        makeMarketDataStub(3000) as never,
        { hasCredentials: () => true } as never,
        new AlertService(() => '', '', '', () => {}),
        () => config,
        () => 10000,
        () => {}
      );

      const finalize = (
        service as unknown as {
          finalizeFilledPosition: (params: Record<string, unknown>) => unknown;
        }
      ).finalizeFilledPosition.bind(service);

      finalize({
        orderId: 'ord-split-1',
        exchangeOrderId: 'ex-split-1',
        orderLinkId: 'lnk-split-1',
        sleeve,
        side: 'LONG',
        qty: 1.0,
        fillPrice: 3000,
        benchmarkPrice: 3000,
        stopLoss: 2900,
        takeProfit: 3200,
        trailingStopPrice: null,
        slDistance: 100,
        effectiveLeverage: 2,
        orderType: 'MARKET',
        isMaker: false,
        reduceOnly: false,
        timestamp: 1700006000000,
        isReplay: false,
      });

      // Split 1: 0.4 @ 3010 (replaces synthetic fill)
      await service.handlePrivateExecution({
        execId: 'exec-split-a',
        orderId: 'ex-split-1',
        orderLinkId: 'lnk-split-1',
        symbol: 'ETHUSDT',
        side: 'Buy',
        execType: 'Trade',
        execQty: 0.4,
        execPrice: 3010,
        execFee: 0.6,
        feeRate: 0.0005,
        isMaker: false,
        stopOrderType: '',
        closedSize: 0,
        execTime: 1700006001000,
      });

      // Split 2: 0.6 @ 3020 => weighted avg = (0.4 * 3010 + 0.6 * 3020) / 1.0 = 3016
      await service.handlePrivateExecution({
        execId: 'exec-split-b',
        orderId: 'ex-split-1',
        orderLinkId: 'lnk-split-1',
        symbol: 'ETHUSDT',
        side: 'Buy',
        execType: 'Trade',
        execQty: 0.6,
        execPrice: 3020,
        execFee: 0.9,
        feeRate: 0.0005,
        isMaker: false,
        stopOrderType: '',
        closedSize: 0,
        execTime: 1700006002000,
      });

      const order = execRepo.getOrderById('ord-split-1');
      assert.ok(order);
      assert.ok(
        Math.abs((order.avgFillPrice ?? 0) - 3016) < 1e-6,
        `Expected weighted avgFillPrice 3016, got ${order.avgFillPrice}`
      );
      const summary = execRepo.getOrderFillSummary('ord-split-1');
      assert.equal(summary.count, 2);
      assert.ok(Math.abs(summary.totalQty - 1.0) < 1e-6);
      service.shutdown();
    } finally {
      db.close();
    }
  }
});

// ---------------------------------------------------------------------------
// 7. Active Strategy Safety Audit Regressions
// ---------------------------------------------------------------------------

test('PortfolioService.setPaused(false), updateConfig({ botPaused: false }), and resetDrawdownBreaker do not crash and enforce UTA binding', async () => {
  const db = openDatabase(':memory:');
  let acctMgr: AccountManager | null = null;
  let uta: UtaPortfolioService | null = null;
  let exec: ExecutionService | null = null;
  let svc: PortfolioService | null = null;
  try {
    const portfolioRepo = new PortfolioRepository(db, 'acct-audit-resume', 'Audit Resume Desk');
    const execRepo = new ExecutionRepository(db, 'acct-audit-resume', 'Audit Resume Desk');
    const mdStub = makeMarketDataStub(3000);
    svc = new PortfolioService(portfolioRepo, execRepo, mdStub as never, {
      accountId: 'acct-audit-resume',
      accountName: 'Audit Resume Desk',
      mode: 'PAPER',
      initialPaperEquity: 10000,
      discordWebhookUrl: '',
      telegramEnabled: false,
      hasBybitCredentials: false,
    });
    exec = new ExecutionService(
      execRepo,
      mdStub as never,
      { hasCredentials: () => false } as never,
      new AlertService(() => '', '', '', () => {}),
      () => svc!.getConfig(),
      () => svc!.getTotalEquity(),
      () => {}
    );
    svc.attachExecutionService(exec, { onStateChanged: () => {}, onLogAppended: () => {} });

    // Unbound account can resume via setPaused, updateConfig, and resetDrawdownBreaker without crashing
    assert.equal(svc.getConfig().botPaused, true);
    const resumed = svc.setPaused(false);
    assert.equal(resumed.botPaused, false);
    const pausedAgain = svc.updateConfig({ botPaused: true });
    assert.equal(pausedAgain.botPaused, true);
    const resumedViaConfig = svc.updateConfig({ botPaused: false });
    assert.equal(resumedViaConfig.botPaused, false);
    const resetCfg = svc.resetDrawdownBreaker();
    assert.equal(resetCfg.dailyDrawdownTripped, false);
    assert.equal(resetCfg.botPaused, false);

    // When bound to UTA portfolio, resume throws and resetDrawdownBreaker keeps botPaused=true
    const env = {
      PORT: 3000,
      TRADING_MODE: 'PAPER',
      INITIAL_PAPER_EQUITY: 10000,
      DB_PATH: ':memory:',
      BYBIT_API_KEY: '',
      BYBIT_API_SECRET: '',
      BYBIT_RECV_WINDOW: 5000,
      APP_AUTH_SECRET: 'audit-test-secret-key-0123456789',
      ACCOUNT_ENCRYPTION_KEY: 'audit-test-enc-key-0123456789',
      DISCORD_WEBHOOK_URL: '',
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_CHAT_ID: '',
    } as unknown as AppEnv;
    acctMgr = new AccountManager(db, mdStub as never, env);
    await acctMgr.initializeAll();
    uta = new UtaPortfolioService(
      db,
      acctMgr,
      mdStub as never,
      { getPublicRestBaseUrl: () => 'https://api.bybit.com' } as never,
      env
    );
    uta.bindDedicatedSubaccount({
      dedicatedSubaccountId: 'acct-audit-resume',
      subaccountLabel: 'Isolated Audit Sub',
      bybitUid: '99887766',
      linkedApexAccountId: null,
      recvWindow: 5000,
    });

    assert.throws(() => svc!.setPaused(false), /bound to the isolated UTA 7-Engine Portfolio/i);
    assert.throws(
      () => svc!.updateConfig({ botPaused: false }),
      /bound to the isolated UTA 7-Engine Portfolio/i
    );
    const afterReset = svc.resetDrawdownBreaker();
    assert.equal(afterReset.botPaused, true);
  } finally {
    uta?.shutdown();
    acctMgr?.shutdown();
    exec?.shutdown();
    svc?.shutdown();
    db.close();
  }
});

test('Paused bot skips scheduled Spot BTC collateral rebalance on confirmed benchmark candle close', async () => {
  const db = openDatabase(':memory:');
  let svc: PortfolioService | null = null;
  try {
    const portfolioRepo = new PortfolioRepository(db, 'acct-spot-pause', 'Spot Pause Desk');
    const execRepo = new ExecutionRepository(db, 'acct-spot-pause', 'Spot Pause Desk');
    const mdStub = makeMarketDataStub(90000);
    svc = new PortfolioService(portfolioRepo, execRepo, mdStub as never, {
      accountId: 'acct-spot-pause',
      accountName: 'Spot Pause Desk',
      mode: 'PAPER',
      initialPaperEquity: 10000,
      discordWebhookUrl: '',
      telegramEnabled: false,
      hasBybitCredentials: false,
    });

    let rebalanceCalls = 0;
    const execStub = {
      initPaperSpotCollateral: () => {},
      clearPaperSpotCollateral: () => {},
      syncPaperSpotOverlayConfig: () => {},
      getPersistedLastSpotRebalanceAt: () => 0,
      recordSpotRebalanceTimestamp: () => {},
      getPaperSpotOverlayState: () => null,
      getWalletSnapshot: () => null,
      rebalanceSpotCollateral: async () => {
        rebalanceCalls += 1;
        return { action: 'BUY', reason: 'mock' };
      },
      shutdown: () => {},
    };
    svc.attachExecutionService(execStub as never, {
      onStateChanged: () => {},
      onLogAppended: () => {},
    });

    // Use a FIXED strategy with spotCollateralOverlay enabled and benchmark BTCUSDT (not in sleeves)
    const spec = buildIdlsV2FullNeutralQuarterlyExampleSpec();
    const fixedSpec = {
      ...spec,
      id: 'fixed-spot-overlay-test',
      universe: {
        ...spec.universe,
        symbolMode: 'FIXED' as const,
        symbols: ['ETHUSDT'],
        benchmarkSymbol: 'BTCUSDT',
        timeframe: '1D' as const,
      },
      spotCollateralOverlay: {
        ...spec.spotCollateralOverlay!,
        enabled: true,
        symbol: 'BTCUSDT' as const,
        targetWeight: 0.75,
        rebalanceFreq: 'MONTHLY' as const,
        btcHaircutPct: 5,
      },
    };
    svc.activateCustomStrategy(fixedSpec);
    svc.setPaused(true);

    // Confirmed BTCUSDT 1D candle well after activation -> must NOT rebalance while paused
    await svc.onConfirmedClosedCandle({
      symbol: 'BTCUSDT',
      timeframe: '1D',
      openTime: Date.UTC(2027, 0, 10, 0, 0, 0),
      closeTime: Date.UTC(2027, 0, 11, 0, 0, 0),
      open: 90000,
      high: 91000,
      low: 89000,
      close: 90500,
      volume: 1000,
      confirmed: true,
    });
    assert.equal(rebalanceCalls, 0, 'Paused bot must never trigger Spot BTC collateral rebalance');
  } finally {
    svc?.shutdown();
    db.close();
  }
});

test('Drawdown bypass warning/action is emitted at most once per UTC day across repeated price ticks', () => {
  const db = openDatabase(':memory:');
  let exec: ExecutionService | null = null;
  let svc: PortfolioService | null = null;
  try {
    const portfolioRepo = new PortfolioRepository(db, 'acct-dd-throttle', 'DD Throttle Desk');
    const execRepo = new ExecutionRepository(db, 'acct-dd-throttle', 'DD Throttle Desk');
    const mdStub = makeMarketDataStub(3000);
    svc = new PortfolioService(portfolioRepo, execRepo, mdStub as never, {
      accountId: 'acct-dd-throttle',
      accountName: 'DD Throttle Desk',
      mode: 'PAPER',
      initialPaperEquity: 10000,
      discordWebhookUrl: '',
      telegramEnabled: false,
      hasBybitCredentials: false,
    });
    exec = new ExecutionService(
      execRepo,
      mdStub as never,
      { hasCredentials: () => false } as never,
      new AlertService(() => '', '', '', () => {}),
      () => svc!.getConfig(),
      () => svc!.getTotalEquity(),
      () => {}
    );
    svc.attachExecutionService(exec, { onStateChanged: () => {}, onLogAppended: () => {} });

    // Seed sleeve with large loss so drawdown > 10%, disable auto-flatten, unpause bot
    execRepo.replaceSleeves([makeSleeve({ allocatedEquity: 8000, realizedPnl: -2000 })]);
    svc.updateConfig({
      botPaused: false,
      maxDailyDrawdownPct: 10,
      disableDrawdownAutoFlatten: true,
    });

    // Simulate 5 consecutive price ticks hitting drawdown threshold
    for (let i = 0; i < 5; i += 1) {
      svc.checkAndUpdateDrawdownBreaker();
    }

    const actions = portfolioRepo
      .getStrategyActions({ category: 'RISK', limit: 20 })
      .actions.filter((a) => a.actionType === 'DRAWDOWN_THRESHOLD_BYPASSED');
    assert.equal(
      actions.length,
      1,
      `Expected DRAWDOWN_THRESHOLD_BYPASSED to be logged once per UTC day, got ${actions.length}`
    );
  } finally {
    exec?.shutdown();
    svc?.shutdown();
    db.close();
  }
});

test('Non-PAPER mode blocks switching preset/strategy or deactivating when live positions are open, while refreshing same strategy preserves them', () => {
  const db = openDatabase(':memory:');
  let exec: ExecutionService | null = null;
  let svc: PortfolioService | null = null;
  try {
    const portfolioRepo = new PortfolioRepository(db, 'acct-live-guard', 'Live Guard Desk');
    const execRepo = new ExecutionRepository(db, 'acct-live-guard', 'Live Guard Desk');
    const mdStub = makeMarketDataStub(3000);
    svc = new PortfolioService(portfolioRepo, execRepo, mdStub as never, {
      accountId: 'acct-live-guard',
      accountName: 'Live Guard Desk',
      mode: 'DEMO',
      initialPaperEquity: 10000,
      discordWebhookUrl: '',
      telegramEnabled: false,
      hasBybitCredentials: true,
    });
    exec = new ExecutionService(
      execRepo,
      mdStub as never,
      { hasCredentials: () => true } as never,
      new AlertService(() => '', '', '', () => {}),
      () => svc!.getConfig(),
      () => svc!.getTotalEquity(),
      () => {}
    );
    svc.attachExecutionService(exec, { onStateChanged: () => {}, onLogAppended: () => {} });

    const specA = {
      ...buildIdlsV2FullNeutralQuarterlyExampleSpec(),
      id: 'demo-custom-a',
      name: 'Demo Custom A',
      universe: {
        ...buildIdlsV2FullNeutralQuarterlyExampleSpec().universe,
        symbolMode: 'FIXED' as const,
        symbols: ['ETHUSDT'],
      },
    };
    const specB = { ...specA, id: 'demo-custom-b', name: 'Demo Custom B' };

    // Activate specA while flat
    svc.activateCustomStrategy(specA);
    const sleeveA = execRepo.getSleeves()[0];
    assert.ok(sleeveA);

    // Open a DEMO position
    const openPos: Position = {
      id: 'pos-demo-eth-1',
      sleeveId: sleeveA.id,
      symbol: 'ETHUSDT',
      engine: 'CUSTOM_SPEC',
      side: 'SHORT',
      qty: 1,
      entryPrice: 3000,
      markPrice: 3000,
      stopLoss: 3300,
      takeProfit: 2400,
      trailingStopPrice: null,
      leverage: 1,
      notionalUsdt: 3000,
      marginUsdt: 3000,
      unrealizedPnl: 0,
      unrealizedPnlPct: 0,
      slDistancePct: 10,
      exchangeOrderId: 'demo-ord-1',
      openedAt: Date.now(),
    };
    execRepo.upsertPosition(openPos);

    // Switching to another strategy, deactivating, or switching preset must all throw and preserve position
    assert.throws(() => svc!.activateCustomStrategy(specB), /Close 1 open DEMO position/);
    assert.throws(() => svc!.deactivateCustomStrategy('8Sleeve_Dual'), /Close 1 open DEMO position/);
    assert.throws(() => svc!.updateConfig({ preset: '4Coin_Keltner' }), /Close 1 open DEMO position/);
    assert.equal(execRepo.getPositions().length, 1);

    // Refreshing the SAME strategy (specA) succeeds and preserves the open position
    svc.activateCustomStrategy({ ...specA, name: 'Demo Custom A (Updated)' });
    assert.equal(execRepo.getPositions().length, 1);
    assert.equal(execRepo.getPositions()[0].symbol, 'ETHUSDT');
  } finally {
    exec?.shutdown();
    svc?.shutdown();
    db.close();
  }
});

test('AccountManager.deactivateCustomStrategy(id, accountId) only deactivates the targeted account', async () => {
  const db = openDatabase(':memory:');
  let acctMgr: AccountManager | null = null;
  try {
    const mdStub = makeMarketDataStub(3000);
    const env = {
      PORT: 3000,
      TRADING_MODE: 'PAPER',
      INITIAL_PAPER_EQUITY: 10000,
      DB_PATH: ':memory:',
      BYBIT_API_KEY: '',
      BYBIT_API_SECRET: '',
      BYBIT_RECV_WINDOW: 5000,
      APP_AUTH_SECRET: 'audit-test-secret-key-0123456789',
      ACCOUNT_ENCRYPTION_KEY: 'audit-test-enc-key-0123456789',
      DISCORD_WEBHOOK_URL: '',
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_CHAT_ID: '',
    } as unknown as AppEnv;
    acctMgr = new AccountManager(db, mdStub as never, env);
    await acctMgr.initializeAll();

    const spec = {
      ...buildIdlsV2FullNeutralQuarterlyExampleSpec(),
      id: 'shared-custom-strat',
      name: 'Shared Custom Strategy',
      universe: {
        ...buildIdlsV2FullNeutralQuarterlyExampleSpec().universe,
        symbolMode: 'FIXED' as const,
        symbols: ['ETHUSDT'],
      },
    };
    acctMgr.getStrategyRepository().create(spec);
    await acctMgr.activateCustomStrategy(spec.id, 'default');
    await acctMgr.activateCustomStrategy(spec.id, 'sub-keltner-alpha');

    assert.equal(acctMgr.getRuntime('default').portfolioService.getConfig().activeCustomStrategyId, spec.id);
    assert.equal(
      acctMgr.getRuntime('sub-keltner-alpha').portfolioService.getConfig().activeCustomStrategyId,
      spec.id
    );

    // Deactivate ONLY on 'sub-keltner-alpha'
    acctMgr.deactivateCustomStrategy(spec.id, 'sub-keltner-alpha');
    assert.equal(
      acctMgr.getRuntime('sub-keltner-alpha').portfolioService.getConfig().activeCustomStrategyId,
      null
    );
    assert.equal(
      acctMgr.getRuntime('default').portfolioService.getConfig().activeCustomStrategyId,
      spec.id,
      'Deactivating on sub-keltner-alpha must NOT deactivate strategy on default account'
    );
  } finally {
    acctMgr?.shutdown();
    db.close();
  }
});

test('AccountManager.deleteAccount and copyStrategyBetweenAccounts reject UTA-bound accounts', async () => {
  const db = openDatabase(':memory:');
  let acctMgr: AccountManager | null = null;
  let uta: UtaPortfolioService | null = null;
  try {
    const mdStub = makeMarketDataStub(3000);
    const env = {
      PORT: 3000,
      TRADING_MODE: 'PAPER',
      INITIAL_PAPER_EQUITY: 10000,
      DB_PATH: ':memory:',
      BYBIT_API_KEY: '',
      BYBIT_API_SECRET: '',
      BYBIT_RECV_WINDOW: 5000,
      APP_AUTH_SECRET: 'audit-test-secret-key-0123456789',
      ACCOUNT_ENCRYPTION_KEY: 'audit-test-enc-key-0123456789',
      DISCORD_WEBHOOK_URL: '',
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_CHAT_ID: '',
    } as unknown as AppEnv;
    acctMgr = new AccountManager(db, mdStub as never, env);
    await acctMgr.initializeAll();
    uta = new UtaPortfolioService(
      db,
      acctMgr,
      mdStub as never,
      { getPublicRestBaseUrl: () => 'https://api.bybit.com' } as never,
      env
    );

    uta.bindDedicatedSubaccount({
      dedicatedSubaccountId: 'uta-isolated-sub',
      linkedApexAccountId: 'sub-keltner-alpha',
    });

    assert.throws(
      () => acctMgr!.deleteAccount('sub-keltner-alpha'),
      /bound to the isolated UTA 7-Engine Portfolio/
    );

    assert.throws(
      () => acctMgr!.copyStrategyBetweenAccounts('sub-keltner-alpha', 'default'),
      /bound to the isolated UTA 7-Engine Portfolio/
    );
  } finally {
    uta?.shutdown();
    acctMgr?.shutdown();
    db.close();
  }
});

