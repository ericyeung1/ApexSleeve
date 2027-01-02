import assert from 'node:assert/strict';
import test from 'node:test';
import { buildIdlsV2FullNeutralQuarterlyExampleSpec } from '../../../shared/schemas/strategySpec';
import {
  type BotConfig,
  type Position,
  type SleeveState,
} from '../../../shared/schemas/trading';
import { openDatabase } from '../../db/database';
import { AlertService } from '../alerts/alertService';
import {
  formatBybitNumber,
  type BybitRealtimeOrder,
} from '../market-data/bybitClient';
import { MarketDataRepository } from '../market-data/marketDataRepository';
import { MarketDataService } from '../market-data/marketDataService';
import { PortfolioRepository } from '../portfolio/portfolioRepository';
import { PortfolioService } from '../portfolio/portfolioService';
import { ExecutionRepository } from './executionRepository';
import { ExecutionService } from './executionService';

function makeAlertService(): AlertService {
  return new AlertService(() => '', '', '', () => {});
}

function makeConfig(overrides: Partial<BotConfig> = {}): BotConfig {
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
    postOnlyTimeoutSec: 1,
    postOnlyFallback: 'MARKET',
    chaseMaxAttempts: 2,
    chaseIntervalSec: 1,
    chaseMaxDriftBps: 25,
    twapSlices: 3,
    twapIntervalSec: 1,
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
    customStrategyId: null,
    ...overrides,
  };
}

function makePosition(overrides: Partial<Position> = {}): Position {
  return {
    id: 'pos-eth-1',
    sleeveId: 'ETHUSDT_KELTNER',
    symbol: 'ETHUSDT',
    engine: 'KELTNER_BREAKOUT',
    side: 'LONG',
    qty: 1,
    entryPrice: 3000,
    markPrice: 3000,
    stopLoss: 2880,
    takeProfit: 3360,
    trailingStopPrice: null,
    slDistancePct: 4,
    leverage: 3,
    notionalUsdt: 3000,
    marginUsdt: 1000,
    unrealizedPnl: 0,
    unrealizedPnlPct: 0,
    exchangeOrderId: 'ord-pos-1',
    openedAt: Date.now() - 1000,
    ...overrides,
  };
}

function makeMarketDataStub(price: number = 3000) {
  let currentPrice = price;
  return {
    setPrice(p: number) {
      currentPrice = p;
    },
    getPrice: () => currentPrice,
    getInstrument: (symbol: string) => ({
      symbol,
      qtyStep: 0.01,
      minOrderQty: 0.01,
      tickSize: 0.1,
      maxLeverage: 25,
    }),
    getOrderbook: (symbol: string) => ({
      symbol,
      bidPrice: currentPrice - 0.1,
      bidSize: 50,
      askPrice: currentPrice + 0.1,
      askSize: 50,
      midPrice: currentPrice,
      spreadBps: 0.67,
      imbalance: 0,
      updatedAt: Date.now(),
    }),
    getSpreadBps: () => 0.67,
    getFundingSnapshot: () => null,
    getDeliveryTimeMs: () => null,
    getHoursUntilDelisting: () => null,
  };
}

test('Audit 1: formatBybitNumber prevents scientific notation on micro-priced assets', () => {
  assert.equal(formatBybitNumber(5e-7), '0.0000005');
  assert.equal(formatBybitNumber(0.0000001234), '0.0000001234');
  assert.equal(formatBybitNumber(125.5), '125.5');
  assert.equal(formatBybitNumber(0), '0');
});

test('Audit 2: openSleevePosition blocks duplicate entries while a Post-Only order is already in flight', async () => {
  const db = openDatabase(':memory:');
  const execRepo = new ExecutionRepository(db);
  const sleeve = makeSleeve();
  execRepo.replaceSleeves([sleeve]);

  const placedOrders: Array<Record<string, unknown>> = [];
  const bybitMock = {
    ensureMarginModeAndLeverage: async () => {},
    placeOrder: async (params: Record<string, unknown>) => {
      placedOrders.push(params);
      return { orderId: `ord-${placedOrders.length}`, orderLinkId: String(params.orderLinkId) };
    },
    cancelOrder: async () => {},
    fetchRealtimeOrders: async () => [],
    setTradingStop: async () => {},
  };

  const config = makeConfig({ orderMode: 'POST_ONLY_LIMIT', postOnlyTimeoutSec: 60 });
  const service = new ExecutionService(
    execRepo,
    makeMarketDataStub(3000) as never,
    bybitMock as never,
    makeAlertService(),
    () => config,
    () => 20000,
    () => {}
  );

  try {
    await service.openSleevePosition({
      sleeve,
      side: 'LONG',
      entryPrice: 3000,
      atr14: 60,
      timestamp: Date.now(),
    });
    await service.openSleevePosition({
      sleeve,
      side: 'LONG',
      entryPrice: 3000,
      atr14: 60,
      timestamp: Date.now() + 100,
    });

    assert.equal(placedOrders.length, 1, 'Second overlapping entry must be blocked while Post-Only is pending');
  } finally {
    service.shutdown();
    db.close();
  }
});

test('Audit 3: TWAP protects partial fills on mid-TWAP failure with full-qty stop-loss', async () => {
  const db = openDatabase(':memory:');
  const execRepo = new ExecutionRepository(db);
  const sleeve = makeSleeve();
  execRepo.replaceSleeves([sleeve]);

  const tradingStops: Array<{ symbol: string; sl: number; size?: number }> = [];
  let sliceCount = 0;
  const bybitMock = {
    ensureMarginModeAndLeverage: async () => {},
    placeOrder: async (params: Record<string, unknown>) => {
      sliceCount += 1;
      if (sliceCount === 2) {
        throw new Error('Simulated Bybit slice-2 network error');
      }
      return { orderId: `twap-ord-${sliceCount}`, orderLinkId: String(params.orderLinkId) };
    },
    setTradingStop: async (symbol: string, sl: number, _tp: number | null, opts?: { size?: number }) => {
      tradingStops.push({ symbol, sl, size: opts?.size });
    },
  };

  const config = makeConfig({ orderMode: 'TWAP_SLICE', twapSlices: 3, twapIntervalSec: 0.02 as unknown as number });
  const service = new ExecutionService(
    execRepo,
    makeMarketDataStub(3000) as never,
    bybitMock as never,
    makeAlertService(),
    () => config,
    () => 20000,
    () => {}
  );

  try {
    await service.openSleevePosition({
      sleeve,
      side: 'LONG',
      entryPrice: 3000,
      atr14: 60,
      timestamp: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 80));

    const pos = execRepo.getPositionBySleeveId(sleeve.id);
    assert.ok(pos, 'Partial TWAP fill must be finalized as a tracked position, not orphaned');
    assert.ok(pos.qty > 0, 'Tracked position qty must reflect filled slice 1');
    assert.equal(tradingStops.length, 1, 'Exchange stop-loss must be pushed immediately for partial TWAP fill');
    assert.equal(tradingStops[0].size, pos.qty, 'Exchange stop-loss size must cover 100% of filled qty');
  } finally {
    service.shutdown();
    db.close();
  }
});

test('Audit 4: evaluateLiveStops never pushes a trailing stop looser than the hard stop-loss', async () => {
  const db = openDatabase(':memory:');
  const execRepo = new ExecutionRepository(db);
  const sleeve = makeSleeve({ atr14: 60 });
  execRepo.replaceSleeves([sleeve]);

  // Hard SL = 2880 (2.0x ATR below 3000), initial trailing = 2850 (2.5x ATR below 3000 -> LOOSER than hard SL!)
  execRepo.upsertPosition(
    makePosition({
      sleeveId: sleeve.id,
      stopLoss: 2880,
      trailingStopPrice: 2850,
    })
  );

  const pushedStops: Array<{ sl: number; slTriggerBy?: string }> = [];
  const bybitMock = {
    setTradingStop: async (
      _symbol: string,
      sl: number,
      _tp: number | null,
      opts?: { slTriggerBy?: string }
    ) => {
      pushedStops.push({ sl, slTriggerBy: opts?.slTriggerBy });
    },
  };

  const md = makeMarketDataStub(3000);
  const config = makeConfig({ useTrailingAtrStop: true, trailingAtrMultiplier: 2.5 });
  const service = new ExecutionService(
    execRepo,
    md as never,
    bybitMock as never,
    makeAlertService(),
    () => config,
    () => 20000,
    () => {}
  );

  try {
    // Price ticks to 3020 -> nextTrail = 3020 - 150 = 2870, STILL looser than hard SL 2880
    await service.evaluateLiveStops('ETHUSDT', 3020);
    assert.equal(
      pushedStops.length,
      0,
      'Must NOT push trailing stop 2870 to Bybit while hard SL 2880 is tighter'
    );

    // Price rallies to 3100 -> nextTrail = 3100 - 150 = 2950 > hard SL 2880 -> MUST push!
    await service.evaluateLiveStops('ETHUSDT', 3100);
    assert.equal(pushedStops.length, 1, 'Must push trailing stop once it strictly tightens beyond hard SL');
    assert.equal(pushedStops[0].sl, 2950);
    assert.equal(pushedStops[0].slTriggerBy, 'MarkPrice');
  } finally {
    service.shutdown();
    db.close();
  }
});

test('Audit 5: multi-fill STOP_TRIGGER closes only its target sleeve at VWAP and never closes a sibling sleeve', async () => {
  const db = openDatabase(':memory:');
  const execRepo = new ExecutionRepository(db);
  const sleeveA = makeSleeve({ id: 'ETHUSDT_KELTNER', symbol: 'ETHUSDT', engine: 'KELTNER_BREAKOUT' });
  const sleeveB = makeSleeve({ id: 'ETHUSDT_SUPERTREND', symbol: 'ETHUSDT', engine: 'SUPERTREND_EMA200' });
  execRepo.replaceSleeves([sleeveA, sleeveB]);

  execRepo.upsertPosition(
    makePosition({
      id: 'pos-a',
      sleeveId: sleeveA.id,
      engine: 'KELTNER_BREAKOUT',
      qty: 2,
      notionalUsdt: 6000,
      marginUsdt: 2000,
    })
  );
  execRepo.upsertPosition(
    makePosition({
      id: 'pos-b',
      sleeveId: sleeveB.id,
      engine: 'SUPERTREND_EMA200',
      qty: 3,
      notionalUsdt: 9000,
      marginUsdt: 3000,
    })
  );

  const service = new ExecutionService(
    execRepo,
    makeMarketDataStub(2880) as never,
    {} as never,
    makeAlertService(),
    () => makeConfig(),
    () => 20000,
    () => {}
  );

  try {
    // Partial fill 1 of 2 for sleeveA stop order (1.0 of 2.0 ETH @ 2881)
    await service.handlePrivateExecution({
      execId: 'exec-sl-1',
      orderId: 'stop-multi-1',
      orderLinkId: '',
      symbol: 'ETHUSDT',
      side: 'Sell',
      execType: 'Trade',
      execQty: 1,
      execPrice: 2881,
      execFee: 1.5,
      feeRate: 0.00055,
      isMaker: false,
      stopOrderType: 'StopLoss',
      closedSize: 1,
      execTime: Date.now(),
    });
    assert.ok(execRepo.getPositionBySleeveId(sleeveA.id), 'Sleeve A should stay open until full stop qty fills');
    assert.ok(execRepo.getPositionBySleeveId(sleeveB.id), 'Sibling Sleeve B must remain untouched');

    // Partial fill 2 of 2 (remaining 1.0 of 2.0 ETH @ 2879) -> closes Sleeve A at VWAP 2880
    await service.handlePrivateExecution({
      execId: 'exec-sl-2',
      orderId: 'stop-multi-1',
      orderLinkId: '',
      symbol: 'ETHUSDT',
      side: 'Sell',
      execType: 'Trade',
      execQty: 1,
      execPrice: 2879,
      execFee: 1.5,
      feeRate: 0.00055,
      isMaker: false,
      stopOrderType: 'StopLoss',
      closedSize: 1,
      execTime: Date.now() + 50,
    });
    assert.equal(execRepo.getPositionBySleeveId(sleeveA.id), null, 'Sleeve A must close after final partial fill');
    assert.ok(execRepo.getPositionBySleeveId(sleeveB.id), 'Sibling Sleeve B must remain open');

    // Stray 3rd duplicate/dust frame for the same stop orderId must NEVER close Sleeve B
    await service.handlePrivateExecution({
      execId: 'exec-sl-3',
      orderId: 'stop-multi-1',
      orderLinkId: '',
      symbol: 'ETHUSDT',
      side: 'Sell',
      execType: 'Trade',
      execQty: 0.01,
      execPrice: 2879,
      execFee: 0.02,
      feeRate: 0.00055,
      isMaker: false,
      stopOrderType: 'StopLoss',
      closedSize: 0.01,
      execTime: Date.now() + 100,
    });
    assert.ok(execRepo.getPositionBySleeveId(sleeveB.id), 'Sibling Sleeve B must NEVER be closed by already-handled stop orderId');
  } finally {
    service.shutdown();
    db.close();
  }
});

test('Audit 6: Post-Only timeout re-checks exchange after cancel failure and prevents double Market fill', async () => {
  const db = openDatabase(':memory:');
  const execRepo = new ExecutionRepository(db);
  const sleeve = makeSleeve();
  execRepo.replaceSleeves([sleeve]);

  const placedOrders: Array<Record<string, unknown>> = [];
  let fetchCount = 0;
  const bybitMock = {
    ensureMarginModeAndLeverage: async () => {},
    placeOrder: async (params: Record<string, unknown>) => {
      placedOrders.push(params);
      return { orderId: `po-ord-${placedOrders.length}`, orderLinkId: String(params.orderLinkId) };
    },
    cancelOrder: async () => {
      throw new Error('Order already filled (110001)');
    },
    fetchRealtimeOrders: async (): Promise<BybitRealtimeOrder[]> => {
      fetchCount += 1;
      if (fetchCount === 1) {
        return [
          {
            orderId: 'po-ord-1',
            orderLinkId: String(placedOrders[0]?.orderLinkId ?? ''),
            symbol: 'ETHUSDT',
            side: 'Buy',
            orderStatus: 'New',
            qty: 2.5,
            cumExecQty: 0,
            leavesQty: 2.5,
            avgPrice: null,
            price: 2999.9,
            stopOrderType: '',
            triggerPrice: null,
            reduceOnly: false,
          },
        ];
      }
      return [
        {
          orderId: 'po-ord-1',
          orderLinkId: String(placedOrders[0]?.orderLinkId ?? ''),
          symbol: 'ETHUSDT',
          side: 'Buy',
          orderStatus: 'Filled',
          qty: 2.5,
          cumExecQty: 2.5,
          leavesQty: 0,
          avgPrice: 2999.9,
          price: 2999.9,
          stopOrderType: '',
          triggerPrice: null,
          reduceOnly: false,
        },
      ];
    },
    setTradingStop: async () => {},
  };

  const config = makeConfig({
    orderMode: 'POST_ONLY_LIMIT',
    postOnlyTimeoutSec: 0.03 as unknown as number,
    postOnlyFallback: 'MARKET',
  });
  const service = new ExecutionService(
    execRepo,
    makeMarketDataStub(3000) as never,
    bybitMock as never,
    makeAlertService(),
    () => config,
    () => 20000,
    () => {}
  );

  try {
    await service.openSleevePosition({
      sleeve,
      side: 'LONG',
      entryPrice: 3000,
      atr14: 60,
      timestamp: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 90));

    assert.equal(placedOrders.length, 1, 'Must NOT place a duplicate Market fallback order when post-cancel query shows Filled');
    const pos = execRepo.getPositionBySleeveId(sleeve.id);
    assert.ok(pos, 'Filled Post-Only maker position must be finalized');
    assert.equal(pos.qty, 2.5);
  } finally {
    service.shutdown();
    db.close();
  }
});

test('Audit 7: partialCloseSleevePosition credits Spot Overlay cash in PAPER and survives setTradingStop error in LIVE', async () => {
  // Case A: PAPER mode with Spot Overlay enabled
  {
    const db = openDatabase(':memory:');
    const execRepo = new ExecutionRepository(db);
    const sleeve = makeSleeve();
    execRepo.replaceSleeves([sleeve]);

    const config = makeConfig({ mode: 'PAPER' });
    const md = makeMarketDataStub(3100);
    const service = new ExecutionService(
      execRepo,
      md as never,
      {} as never,
      makeAlertService(),
      () => config,
      () => 10000,
      () => {}
    );
    try {
      service.initPaperSpotCollateral(
        10000,
        {
          enabled: true,
          symbol: 'BTCUSDT',
          targetWeight: 0.5,
          rebalanceFreq: 'MONTHLY',
          btcHaircutPct: 5,
          usdtBorrowAprPct: 12,
          spotFeeBps: 10,
        },
        90000
      );
      const beforeCash = service.getPaperSpotOverlayState()!.usdtCash;

      execRepo.upsertPosition(
        makePosition({
          sleeveId: sleeve.id,
          qty: 2,
          markPrice: 3100,
          notionalUsdt: 6000,
          marginUsdt: 2000,
          unrealizedPnl: 200,
          unrealizedPnlPct: 10,
        })
      );

      const res = await service.partialCloseSleevePosition({ sleeveId: sleeve.id, closePct: 50 });
      const afterCash = service.getPaperSpotOverlayState()!.usdtCash;
      assert.ok(res.trade.netPnl > 0);
      assert.equal(afterCash, Number((beforeCash + res.trade.netPnl).toFixed(2)));
    } finally {
      service.shutdown();
      db.close();
    }
  }

  // Case B: LIVE/DEMO mode where setTradingStop throws after placeOrder succeeded
  {
    const db = openDatabase(':memory:');
    const execRepo = new ExecutionRepository(db);
    const sleeve = makeSleeve();
    execRepo.replaceSleeves([sleeve]);

    const bybitMock = {
      placeOrder: async () => ({ orderId: 'pcl-1', orderLinkId: 'pcl-link-1' }),
      setTradingStop: async () => {
        throw new Error('Bybit 34040 not modified');
      },
    };
    const config = makeConfig({ mode: 'DEMO' });
    const service = new ExecutionService(
      execRepo,
      makeMarketDataStub(3100) as never,
      bybitMock as never,
      makeAlertService(),
      () => config,
      () => 10000,
      () => {}
    );
    try {
      execRepo.upsertPosition(
        makePosition({
          sleeveId: sleeve.id,
          qty: 2,
          markPrice: 3100,
          notionalUsdt: 6000,
          marginUsdt: 2000,
          unrealizedPnl: 200,
          unrealizedPnlPct: 10,
        })
      );

      const res = await service.partialCloseSleevePosition({ sleeveId: sleeve.id, closePct: 50 });
      assert.ok(res.remainingPosition, 'Remaining position must still exist after 50% trim');
      assert.equal(res.remainingPosition.qty, 1, 'Local position must still shrink to 1 after Bybit market close succeeded');
      assert.equal(execRepo.getPositionBySleeveId(sleeve.id)?.qty, 1);
    } finally {
      service.shutdown();
      db.close();
    }
  }
});

test('Audit 8: PortfolioService preserves CUSTOM_STRATEGY sleeves on symbol update and resetPaperLedger', async () => {
  const db = openDatabase(':memory:');
  const marketRepo = new MarketDataRepository(db);
  const bybitStub = {
    setMode: () => {},
    connectPublicWs: () => {},
    disconnectPublicWs: () => {},
    disconnect: () => {},
    subscribePublicSymbols: () => [],
    unsubscribePublicSymbols: () => [],
    subscribePublicTimeframe: () => {},
    getSubscribedPublicSymbols: () => [],
  };
  const marketData = new MarketDataService(
    marketRepo,
    bybitStub as never,
    { onPriceTick: () => {}, onCandleClosed: () => {}, onLog: () => {} },
    'PAPER'
  );
  const execRepo = new ExecutionRepository(db);
  const portfolioRepo = new PortfolioRepository(db);
  const portfolio = new PortfolioService(portfolioRepo, execRepo, marketData, {
    mode: 'PAPER',
    initialPaperEquity: 10000,
    discordWebhookUrl: '',
    telegramEnabled: false,
    hasBybitCredentials: false,
    accountId: 'audit-custom-acc',
    accountName: 'Audit Custom',
  });
  const execution = new ExecutionService(
    execRepo,
    marketData,
    bybitStub as never,
    makeAlertService(),
    () => portfolio.getConfig(),
    () => portfolio.getTotalEquity(),
    () => {}
  );
  portfolio.attachExecutionService(execution, {
    onStateChanged: () => {},
    onLogAppended: () => {},
  });

  try {
    const spec = buildIdlsV2FullNeutralQuarterlyExampleSpec();
    spec.universe.symbolMode = 'FIXED';
    spec.universe.symbols = ['ETHUSDT', 'SOLUSDT'];
    portfolio.activateCustomStrategy(spec);

    // 1. Update trading symbols while CUSTOM_STRATEGY is active -> sleeves MUST remain CUSTOM_SPEC
    portfolio.updateConfig({ tradingSymbols: ['ETHUSDT', 'SOLUSDT', 'DOGEUSDT'] });
    const afterUpdate = execRepo.getSleeves();
    assert.equal(afterUpdate.length, 3);
    assert.equal(portfolio.getConfig().preset, 'CUSTOM_STRATEGY');
    assert.equal(portfolio.getConfig().activeCustomStrategyId, spec.id);
    assert.ok(
      afterUpdate.every((s) => s.engine === 'CUSTOM_SPEC' && s.timeframe === spec.universe.timeframe),
      'updateConfig(tradingSymbols) must preserve CUSTOM_SPEC sleeves'
    );

    // 2. Reset paper ledger -> sleeves MUST remain CUSTOM_SPEC and Spot Overlay re-initialized
    portfolio.resetPaperLedger(25000);
    const afterReset = execRepo.getSleeves();
    assert.equal(afterReset.length, 3);
    assert.ok(
      afterReset.every((s) => s.engine === 'CUSTOM_SPEC' && s.timeframe === spec.universe.timeframe),
      'resetPaperLedger must preserve CUSTOM_SPEC sleeves'
    );
    const overlay = execution.getPaperSpotOverlayState();
    assert.ok(overlay?.enabled, 'resetPaperLedger must re-initialize paperSpotOverlay for active custom spec');
  } finally {
    portfolio.shutdown();
    execution.shutdown();
    marketData.shutdown();
    db.close();
  }
});
