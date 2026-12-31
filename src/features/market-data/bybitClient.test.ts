import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildIdlsV2FullNeutralExampleSpec, type StrategySpec } from '../../../shared/schemas/strategySpec';
import { TradingModeSchema, WsHealthSchema } from '../../../shared/schemas/trading';
import { loadEnv } from '../../config/env';
import { openDatabase } from '../../db/database';
import { ExecutionRepository } from '../execution/executionRepository';
import { ExecutionService } from '../execution/executionService';
import type { PortfolioRepository } from '../portfolio/portfolioRepository';
import { getNextCandleCloseMs, PortfolioService } from '../portfolio/portfolioService';
import { BybitV5Client, isTradFiOrNonCryptoSymbol, isTradFiSymbolType, type BybitClientCallbacks, type BybitWalletBalance } from './bybitClient';
import { resolveFeedSourceForMode, type MarketDataService } from './marketDataService';

function createNoopCallbacks(): BybitClientCallbacks {
  return {
    onTicker: () => undefined,
    onKline: () => undefined,
    onWsHealthChange: () => undefined,
    onLog: () => undefined,
  };
}

function makeMockResponse(status: number, body: unknown, statusText = 'OK'): Response {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    text: async () => text,
    json: async () => JSON.parse(text),
  } as unknown as Response;
}

describe('DEMO mode schemas, env validation, and Bybit V5 URL routing', () => {
  it('validates DEMO in TradingModeSchema, BYBIT_DEMO in WsHealthSchema, and resolveFeedSourceForMode', () => {
    assert.equal(TradingModeSchema.parse('DEMO'), 'DEMO');
    assert.equal(TradingModeSchema.parse('TESTNET'), 'TESTNET');
    assert.equal(TradingModeSchema.parse('MAINNET'), 'MAINNET');
    assert.equal(TradingModeSchema.parse('PAPER'), 'PAPER');

    const health = WsHealthSchema.parse({
      publicWsConnected: true,
      privateWsConnected: true,
      privateWsAuthenticated: true,
      lastTickAt: Date.now(),
      lastPrivateEventAt: Date.now(),
      clockSkewMs: 0,
      reconnectCount: 0,
      privateReconnectCount: 0,
      latencyMs: 12,
      feedSource: 'BYBIT_DEMO',
    });
    assert.equal(health.feedSource, 'BYBIT_DEMO');

    assert.equal(resolveFeedSourceForMode('DEMO'), 'BYBIT_DEMO');
    assert.equal(resolveFeedSourceForMode('TESTNET'), 'BYBIT_TESTNET');
    assert.equal(resolveFeedSourceForMode('MAINNET'), 'BYBIT_LIVE');
    assert.equal(resolveFeedSourceForMode('PAPER'), 'BYBIT_LIVE');
  });

  it('requires credentials for TRADING_MODE=DEMO in loadEnv and succeeds when provided', () => {
    const prevMode = process.env.TRADING_MODE;
    const prevKey = process.env.BYBIT_API_KEY;
    const prevSecret = process.env.BYBIT_API_SECRET;
    try {
      process.env.TRADING_MODE = 'DEMO';
      process.env.BYBIT_API_KEY = '';
      process.env.BYBIT_API_SECRET = '';
      assert.throws(() => loadEnv(), /BYBIT_API_KEY is required when TRADING_MODE is DEMO/);

      process.env.BYBIT_API_KEY = 'demo_key_123';
      process.env.BYBIT_API_SECRET = 'demo_secret_456';
      const env = loadEnv();
      assert.equal(env.TRADING_MODE, 'DEMO');
    } finally {
      if (prevMode === undefined) delete process.env.TRADING_MODE;
      else process.env.TRADING_MODE = prevMode;
      if (prevKey === undefined) delete process.env.BYBIT_API_KEY;
      else process.env.BYBIT_API_KEY = prevKey;
      if (prevSecret === undefined) delete process.env.BYBIT_API_SECRET;
      else process.env.BYBIT_API_SECRET = prevSecret;
    }
  });

  it('routes public REST/WS to mainnet and private REST/WS to api-demo/stream-demo in DEMO mode', () => {
    const demoClient = new BybitV5Client(
      'DEMO',
      'demo_k',
      'demo_s',
      5000,
      createNoopCallbacks()
    );
    assert.equal(demoClient.getPublicRestBaseUrl(), 'https://api.bybit.com');
    assert.equal(demoClient.getPrivateRestBaseUrl(), 'https://api-demo.bybit.com');
    assert.equal(demoClient.getRestBaseUrl(), 'https://api-demo.bybit.com');
    assert.equal(demoClient.getPublicWsUrl(), 'wss://stream.bybit.com/v5/public/linear');
    assert.equal(demoClient.getPrivateWsUrl(), 'wss://stream-demo.bybit.com/v5/private');

    const testnetClient = new BybitV5Client(
      'TESTNET',
      'tn_k',
      'tn_s',
      5000,
      createNoopCallbacks()
    );
    assert.equal(testnetClient.getPublicRestBaseUrl(), 'https://api-testnet.bybit.com');
    assert.equal(testnetClient.getPrivateRestBaseUrl(), 'https://api-testnet.bybit.com');
    assert.equal(testnetClient.getPublicWsUrl(), 'wss://stream-testnet.bybit.com/v5/public/linear');
    assert.equal(testnetClient.getPrivateWsUrl(), 'wss://stream-testnet.bybit.com/v5/private');

    const mainnetClient = new BybitV5Client(
      'MAINNET',
      'mn_k',
      'mn_s',
      5000,
      createNoopCallbacks()
    );
    assert.equal(mainnetClient.getPublicRestBaseUrl(), 'https://api.bybit.com');
    assert.equal(mainnetClient.getPrivateRestBaseUrl(), 'https://api.bybit.com');
    assert.equal(mainnetClient.getPublicWsUrl(), 'wss://stream.bybit.com/v5/public/linear');
    assert.equal(mainnetClient.getPrivateWsUrl(), 'wss://stream.bybit.com/v5/private');
  });

  it('sends public market requests to api.bybit.com and signed private requests to api-demo.bybit.com in DEMO mode', async () => {
    const calls: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      if (url.includes('/v5/market/kline')) {
        return makeMockResponse(200, { retCode: 0, retMsg: 'OK', result: { list: [] }, time: Date.now() });
      }
      if (url.includes('/v5/market/tickers')) {
        return makeMockResponse(200, { retCode: 0, retMsg: 'OK', result: { list: [] }, time: Date.now() });
      }
      if (url.includes('/v5/market/instruments-info')) {
        return makeMockResponse(200, { retCode: 0, retMsg: 'OK', result: { list: [], nextPageCursor: '' }, time: Date.now() });
      }
      if (url.includes('/v5/market/funding/history')) {
        return makeMockResponse(200, { retCode: 0, retMsg: 'OK', result: { list: [] }, time: Date.now() });
      }
      if (url.includes('/v5/account/wallet-balance')) {
        return makeMockResponse(200, {
          retCode: 0,
          retMsg: 'OK',
          result: {
            list: [
              {
                totalEquity: '10000',
                totalAvailableBalance: '8500',
                totalMarginBalance: '9800',
                coin: [{ coin: 'USDT', walletBalance: '10000', equity: '10000', borrowAmount: '0', usdValue: '10000', availableToWithdraw: '8500' }],
              },
            ],
          },
          time: Date.now(),
        });
      }
      return makeMockResponse(200, { retCode: 0, retMsg: 'OK', result: {}, time: Date.now() });
    }) as typeof fetch;

    try {
      const client = new BybitV5Client(
        'DEMO',
        'demo_key_abc',
        'demo_secret_xyz',
        5000,
        createNoopCallbacks()
      );
      await client.fetchKlines('BTCUSDT', '4H', 10);
      await client.fetchAllLinearTickers();
      await client.fetchAllLinearInstruments();
      await client.fetchFundingHistory('BTCUSDT', Date.now() - 86400000, Date.now());
      await client.fetchWalletBalance();
      await client.setAccountMarginMode('REGULAR_MARGIN');

      assert.ok(calls.some((u) => u.startsWith('https://api.bybit.com/v5/market/kline')));
      assert.ok(calls.some((u) => u.startsWith('https://api.bybit.com/v5/market/tickers')));
      assert.ok(calls.some((u) => u.startsWith('https://api.bybit.com/v5/market/instruments-info')));
      assert.ok(calls.some((u) => u.startsWith('https://api.bybit.com/v5/market/funding/history')));
      assert.ok(calls.some((u) => u.startsWith('https://api-demo.bybit.com/v5/account/wallet-balance')));
      assert.ok(calls.some((u) => u.startsWith('https://api-demo.bybit.com/v5/account/set-margin-mode')));
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('Bybit HTTP error diagnostics', () => {
  it('surfaces Bybit response body snippet on HTTP 401 without leaking API key or secret', async () => {
    const origFetch = globalThis.fetch;
    const secret = 'SUPER_SECRET_BYBIT_TOKEN_999';
    const apiKey = 'DEMO_PUBLIC_KEY_12345';
    globalThis.fetch = (async () =>
      makeMockResponse(
        401,
        `{"retCode":10003,"retMsg":"API key is invalid for endpoint (key=${apiKey}, secret=${secret})"}`
      )) as typeof fetch;

    try {
      const client = new BybitV5Client(
        'DEMO',
        apiKey,
        secret,
        5000,
        createNoopCallbacks()
      );
      await assert.rejects(
        () => client.fetchWalletBalance(),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /HTTP 401/);
          assert.match(err.message, /API key is invalid for endpoint/);
          assert.equal(err.message.includes(secret), false, 'API secret must be redacted');
          assert.equal(err.message.includes(apiKey), false, 'API key must be redacted');
          return true;
        }
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('truncates long non-200 public error bodies to a concise snippet', async () => {
    const origFetch = globalThis.fetch;
    const longBody = `{"retCode":10006,"retMsg":"Rate limit exceeded: ${'X'.repeat(400)}"}`;
    globalThis.fetch = (async () => makeMockResponse(403, longBody)) as typeof fetch;

    try {
      const client = new BybitV5Client(
        'DEMO',
        '',
        '',
        5000,
        createNoopCallbacks()
      );
      await assert.rejects(
        () => client.fetchKlines('BTCUSDT', '4H', 5),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /HTTP 403/);
          assert.match(err.message, /Rate limit exceeded/);
          assert.ok(err.message.length < 280, `Expected concise error message, got length ${err.message.length}`);
          return true;
        }
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('Bybit UTA provisioning client methods', () => {
  it('treats already-set return codes as non-fatal no-ops and skips default collateral coins', async () => {
    const posted: Array<{ url: string; body: Record<string, unknown> }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      posted.push({ url, body });

      if (url.includes('/v5/account/set-margin-mode')) {
        return makeMockResponse(200, {
          retCode: 110026,
          retMsg: 'Margin mode is already REGULAR_MARGIN',
          result: {},
          time: Date.now(),
        });
      }
      if (url.includes('/v5/position/switch-mode')) {
        return makeMockResponse(200, {
          retCode: 110025,
          retMsg: 'Position mode is not modified',
          result: {},
          time: Date.now(),
        });
      }
      if (url.includes('/v5/account/set-collateral-switch')) {
        return makeMockResponse(200, {
          retCode: 0,
          retMsg: 'OK',
          result: {},
          time: Date.now(),
        });
      }
      return makeMockResponse(200, { retCode: 0, retMsg: 'OK', result: {}, time: Date.now() });
    }) as typeof fetch;

    try {
      const client = new BybitV5Client(
        'DEMO',
        'demo_k',
        'demo_s',
        5000,
        createNoopCallbacks()
      );

      const marginRes = await client.setAccountMarginMode('REGULAR_MARGIN');
      assert.deepEqual(
        { ok: marginRes.ok, changed: marginRes.changed, skipped: marginRes.skipped },
        { ok: true, changed: false, skipped: true }
      );

      const posRes = await client.setPositionModeOneWay('USDT');
      assert.deepEqual(
        { ok: posRes.ok, changed: posRes.changed, skipped: posRes.skipped },
        { ok: true, changed: false, skipped: true }
      );

      const usdtSkip = await client.setCollateralSwitch('USDT', true);
      const usdcSkip = await client.setCollateralSwitch('usdc', true);
      assert.equal(usdtSkip.ok, true);
      assert.equal(usdtSkip.skipped, true);
      assert.equal(usdcSkip.ok, true);
      assert.equal(usdcSkip.skipped, true);
      assert.equal(
        posted.filter((p) => p.url.includes('/v5/account/set-collateral-switch')).length,
        0,
        'USDT/USDC should not trigger a Bybit set-collateral-switch request'
      );

      const btcRes = await client.setCollateralSwitch('btc', true);
      assert.deepEqual(
        { ok: btcRes.ok, changed: btcRes.changed, skipped: btcRes.skipped },
        { ok: true, changed: true, skipped: false }
      );
      const btcPost = posted.find((p) => p.url.includes('/v5/account/set-collateral-switch'));
      assert.deepEqual(btcPost?.body, { coin: 'BTC', collateralSwitch: 'ON' });
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

function createProvisioningTestHarness(mode: 'PAPER' | 'TESTNET' | 'DEMO' | 'MAINNET', opts?: {
  marginAlreadySet?: boolean;
  posModeAlreadySet?: boolean;
  btcSpotValueUsdt?: number;
  totalEquityUsdt?: number;
}) {
  const logs: Array<{ level: string; component: string; message: string; meta?: Record<string, unknown> }> = [];
  const calls: string[] = [];
  let paperInitCalled = false;
  let rebalanceCalls = 0;

  const portfolioRepo = {
    getAccountId: () => `acct_${mode.toLowerCase()}`,
    getStoredConfig: () => null,
    saveConfig: () => undefined,
    appendLog: (level: string, component: string, message: string, meta?: Record<string, unknown>) => {
      logs.push({ level, component, message, meta });
      return {
        id: `log_${logs.length}`,
        timestamp: Date.now(),
        level,
        component,
        message,
        meta,
      };
    },
  } as unknown as PortfolioRepository;

  const execRepo = {
    getSleeves: () => [],
    getPositions: () => [],
    getWalletSnapshot: () => null,
    replaceSleeves: () => undefined,
    clearAllPositions: () => undefined,
  } as unknown as ExecutionRepository;

  const marketData = {
    getPrice: (sym: string) => (sym === 'BTCUSDT' ? 80000 : 100),
    ensureSymbolsLoaded: () => undefined,
    getCandles: () => [],
    getTickers: () => ({}),
  } as unknown as MarketDataService;

  const wallet: BybitWalletBalance = {
    totalEquityUsdt: opts?.totalEquityUsdt ?? 10000,
    availableBalanceUsdt: 8000,
    totalMarginBalanceUsdt: 9800,
    btcSpotQty: (opts?.btcSpotValueUsdt ?? 0) / 80000,
    btcSpotValueUsdt: opts?.btcSpotValueUsdt ?? 0,
    coins: [
      {
        coin: 'USDT',
        walletBalance: 10000 - (opts?.btcSpotValueUsdt ?? 0),
        equity: 10000 - (opts?.btcSpotValueUsdt ?? 0),
        borrowAmount: 0,
        usdValue: 10000 - (opts?.btcSpotValueUsdt ?? 0),
        availableToWithdraw: 8000,
      },
      ...(opts?.btcSpotValueUsdt
        ? [
            {
              coin: 'BTC',
              walletBalance: opts.btcSpotValueUsdt / 80000,
              equity: opts.btcSpotValueUsdt / 80000,
              borrowAmount: 0,
              usdValue: opts.btcSpotValueUsdt,
              availableToWithdraw: opts.btcSpotValueUsdt / 80000,
            },
          ]
        : []),
    ],
    timestamp: Date.now(),
  };

  const mockBybit = {
    hasCredentials: () => mode !== 'PAPER',
    setAccountMarginMode: async (target: string) => {
      calls.push(`margin:${target}`);
      return opts?.marginAlreadySet
        ? { ok: true, changed: false, skipped: true, message: `UTA margin mode already set to ${target}` }
        : { ok: true, changed: true, skipped: false, message: `UTA margin mode set to ${target}` };
    },
    setPositionModeOneWay: async (coin = 'USDT') => {
      calls.push(`posMode:${coin}`);
      return opts?.posModeAlreadySet
        ? { ok: true, changed: false, skipped: true, message: `Linear ${coin} position mode already One-Way` }
        : { ok: true, changed: true, skipped: false, message: `Linear ${coin} position mode set to One-Way` };
    },
    setCollateralSwitch: async (coin: string, enabled: boolean) => {
      calls.push(`collateral:${coin}:${enabled ? 'ON' : 'OFF'}`);
      return { ok: true, changed: true, skipped: false, message: `Collateral switch for ${coin} set to ${enabled ? 'ON' : 'OFF'}` };
    },
    fetchWalletBalance: async () => {
      calls.push('wallet:refresh');
      return wallet;
    },
  };

  const executionService = {
    getBybitClient: () => mockBybit,
    handlePrivateWallet: () => {
      calls.push('wallet:sync');
    },
    getPaperSpotOverlayState: () => null,
    initPaperSpotCollateral: () => {
      paperInitCalled = true;
    },
    rebalanceSpotCollateral: async () => {
      rebalanceCalls += 1;
      calls.push('spot:rebalance');
      return { action: 'BUY' as const, deltaBtc: 0.125, reason: 'Bought 0.125 BTC to reach 100% Spot weight' };
    },
  } as unknown as ExecutionService;

  const portfolio = new PortfolioService(portfolioRepo, execRepo, marketData, {
    accountId: `acct_${mode.toLowerCase()}`,
    accountName: `${mode} Desk`,
    mode,
    initialPaperEquity: 25000,
    discordWebhookUrl: '',
    telegramEnabled: false,
    hasBybitCredentials: mode !== 'PAPER',
  });
  portfolio.attachExecutionService(executionService, {
    onStateChanged: () => undefined,
    onLogAppended: () => undefined,
  });

  return {
    portfolio,
    logs,
    calls,
    getPaperInitCalled: () => paperInitCalled,
    getRebalanceCalls: () => rebalanceCalls,
  };
}

describe('PortfolioService.provisionAccountForStrategy', () => {
  const btcSpotSpec: StrategySpec = buildIdlsV2FullNeutralExampleSpec();

  it('skips exchange API calls on PAPER mode and preserves initPaperSpotCollateral', async () => {
    const harness = createProvisioningTestHarness('PAPER');
    const result = await harness.portfolio.provisionAccountForStrategy(btcSpotSpec, {
      executeInitialSpotRebalance: true,
    });

    assert.equal(result.mode, 'PAPER');
    assert.equal(harness.calls.length, 0);
    assert.equal(harness.getRebalanceCalls(), 0);
    assert.equal(harness.getPaperInitCalled(), true);
    assert.equal(result.steps.length, 1);
    assert.equal(result.steps[0].status, 'SKIPPED');
    assert.ok(harness.logs.some((l) => l.component === 'AccountProvision'));
  });

  it('provisions DEMO/TESTNET with REGULAR_MARGIN, One-Way, BTC collateral, and executes initial Spot BTC rebalance when opted in', async () => {
    for (const mode of ['DEMO', 'TESTNET'] as const) {
      const harness = createProvisioningTestHarness(mode, { btcSpotValueUsdt: 0, totalEquityUsdt: 10000 });
      assert.equal(harness.portfolio.getLastSpotRebalanceAt(), 0);

      const result = await harness.portfolio.provisionAccountForStrategy(btcSpotSpec, {
        executeInitialSpotRebalance: true,
      });

      assert.equal(result.mode, mode);
      assert.deepEqual(harness.calls, [
        'margin:REGULAR_MARGIN',
        'posMode:USDT',
        'collateral:BTC:ON',
        'wallet:refresh',
        'wallet:sync',
        'spot:rebalance',
      ]);
      assert.equal(harness.getRebalanceCalls(), 1);
      assert.ok(harness.portfolio.getLastSpotRebalanceAt() > 0);
      assert.equal(result.steps.every((s) => s.status === 'OK'), true);
      assert.ok(harness.logs.some((l) => l.component === 'AccountProvision' && l.level === 'INFO'));
    }
  });

  it('provisions MAINNET without executing Spot BTC rebalance when not opted in and logs a clear WARN with current vs target %', async () => {
    const harness = createProvisioningTestHarness('MAINNET', {
      btcSpotValueUsdt: 2500,
      totalEquityUsdt: 10000,
    });

    const result = await harness.portfolio.provisionAccountForStrategy(btcSpotSpec, {
      executeInitialSpotRebalance: false,
    });

    assert.equal(result.mode, 'MAINNET');
    assert.equal(harness.getRebalanceCalls(), 0);
    assert.equal(harness.portfolio.getLastSpotRebalanceAt(), 0);

    const rebalStep = result.steps.find((s) => s.step.includes('Initial Spot BTC Rebalance'));
    assert.ok(rebalStep);
    assert.equal(rebalStep.status, 'WARN');
    assert.match(rebalStep.detail, /25%/);
    assert.match(rebalStep.detail, /100%/);
    assert.ok(harness.logs.some((l) => l.component === 'AccountProvision' && l.level === 'WARN'));
  });

  it('treats already-set Bybit responses as non-fatal SKIPPED steps', async () => {
    const harness = createProvisioningTestHarness('DEMO', {
      marginAlreadySet: true,
      posModeAlreadySet: true,
      btcSpotValueUsdt: 10000,
      totalEquityUsdt: 10000,
    });

    const result = await harness.portfolio.provisionAccountForStrategy(btcSpotSpec, {
      executeInitialSpotRebalance: true,
    });

    const marginStep = result.steps.find((s) => s.step === 'UTA Margin Mode');
    const posStep = result.steps.find((s) => s.step === 'Position Mode (One-Way)');
    assert.equal(marginStep?.status, 'SKIPPED');
    assert.equal(posStep?.status, 'SKIPPED');
    assert.equal(result.steps.some((s) => s.status === 'ERROR'), false);
  });
});

describe('Bybit Demo/Live V5 execution parity for IDLS-v2 Quarterly + 1xL BTC Spot', () => {
  it('forces tpslMode=Partial with MarkPrice SL and Limit TP on placeOrder and setTradingStop', async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      requests.push({ url, body });
      return makeMockResponse(200, {
        retCode: 0,
        retMsg: 'OK',
        result: { orderId: 'ord-123', orderLinkId: String(body.orderLinkId ?? 'link-1') },
        time: Date.now(),
      });
    }) as typeof fetch;

    try {
      const client = new BybitV5Client('DEMO', 'k', 's', 5000, createNoopCallbacks());
      await client.placeOrder({
        symbol: 'WIFUSDT',
        side: 'Sell',
        orderType: 'Market',
        qty: 100,
        stopLoss: 1.2,
        takeProfit: 0.75,
        tpslMode: 'Full', // Should be upgraded to Partial because tpOrderType is Limit
        tpOrderType: 'Limit',
        tpLimitPrice: 0.75,
        slTriggerBy: 'MarkPrice',
        orderLinkId: 'ord-link-1',
      });

      const orderReq = requests.find((r) => r.url.includes('/v5/order/create'));
      assert.ok(orderReq);
      assert.equal(orderReq.body.tpslMode, 'Partial');
      assert.equal(orderReq.body.slTriggerBy, 'MarkPrice');
      assert.equal(orderReq.body.tpOrderType, 'Limit');
      assert.equal(orderReq.body.tpLimitPrice, '0.75');
      assert.equal(orderReq.body.tpSize, '100');
      assert.equal(orderReq.body.slSize, '100');

      await client.setTradingStop('WIFUSDT', 1.2, 0.75, {
        tpslMode: 'Partial',
        size: 100,
        tpOrderType: 'Limit',
        tpLimitPrice: 0.75,
        slTriggerBy: 'MarkPrice',
      });

      const stopReq = requests.find((r) => r.url.includes('/v5/position/trading-stop'));
      assert.ok(stopReq);
      assert.equal(stopReq.body.tpslMode, 'Partial');
      assert.equal(stopReq.body.slTriggerBy, 'MarkPrice');
      assert.equal(stopReq.body.tpOrderType, 'Limit');
      assert.equal(stopReq.body.tpLimitPrice, '0.75');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('skips deprecated switch-isolated for CROSS margin, sets 5x leverage, places Spot order with isLeverage=0, and falls back to haircut ratio on Demo wallet', async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      requests.push({ url, body });

      if (url.includes('/v5/market/instruments-info') && url.includes('category=spot')) {
        return makeMockResponse(200, {
          retCode: 0,
          retMsg: 'OK',
          result: {
            list: [
              {
                symbol: 'BTCUSDT',
                baseCoin: 'BTC',
                quoteCoin: 'USDT',
                lotSizeFilter: {
                  basePrecision: '0.00001',
                  quotePrecision: '0.01',
                  minOrderQty: '0.0001',
                  minOrderAmt: '5',
                },
              },
            ],
          },
          time: Date.now(),
        });
      }
      if (url.includes('/v5/account/wallet-balance')) {
        return makeMockResponse(200, {
          retCode: 0,
          retMsg: 'OK',
          result: {
            list: [
              {
                totalEquity: '10000',
                totalAvailableBalance: '9000',
                totalMarginBalance: '9500',
                coin: [
                  {
                    coin: 'BTC',
                    walletBalance: '0.1',
                    equity: '0.1',
                    borrowAmount: '0',
                    usdValue: '10000',
                    availableToWithdraw: '0.1',
                    collateralSwitch: true,
                  },
                ],
              },
            ],
          },
          time: Date.now(),
        });
      }
      if (url.includes('/v5/spot-margin-trade/collateral')) {
        return makeMockResponse(404, '{"retCode":10001,"retMsg":"Not supported on Demo"}');
      }
      return makeMockResponse(200, {
        retCode: 0,
        retMsg: 'OK',
        result: { orderId: 'spot-1', orderLinkId: 'spot-link-1' },
        time: Date.now(),
      });
    }) as typeof fetch;

    try {
      const client = new BybitV5Client('DEMO', 'k', 's', 5000, createNoopCallbacks());

      await client.ensureMarginModeAndLeverage('WIFUSDT', 5, 'CROSS');
      const switchIsoReq = requests.find((r) => r.url.includes('/v5/position/switch-isolated'));
      assert.ok(
        switchIsoReq,
        'CROSS margin must explicitly call /v5/position/switch-isolated with tradeMode: 0'
      );
      assert.equal(switchIsoReq.body.tradeMode, 0);
      assert.equal(switchIsoReq.body.buyLeverage, '5');
      assert.equal(switchIsoReq.body.sellLeverage, '5');
      const levReq = requests.find((r) => r.url.includes('/v5/position/set-leverage'));
      assert.ok(levReq);
      assert.equal(levReq.body.buyLeverage, '5');
      assert.equal(levReq.body.sellLeverage, '5');

      const spotInst = await client.fetchSpotInstrumentInfo('BTCUSDT');
      assert.equal(spotInst.quotePrecision, 0.01);
      await client.placeSpotMarketOrder({
        symbol: 'BTCUSDT',
        side: 'Buy',
        qty: 1234.56789,
        marketUnit: 'quoteCoin',
        qtyPrecisionStep: spotInst.quotePrecision,
        orderLinkId: 'spot-rebal-1',
      });
      const spotReq = requests.find((r) => r.url.includes('/v5/order/create') && r.body.category === 'spot');
      assert.ok(spotReq);
      assert.equal(spotReq.body.isLeverage, 0);
      assert.equal(spotReq.body.qty, '1234.56');

      const wallet = await client.fetchWalletBalance(0.95);
      assert.equal(wallet.collateralValueRatio, 0.95);
      assert.equal(wallet.coins?.[0]?.collateralSwitch, true);

      // Dynamic Public WS tracking preserves default majors
      client.subscribePublicSymbols(['BTCUSDT', 'WIFUSDT', 'PENGUUSDT']);
      assert.ok(client.getSubscribedPublicSymbols().includes('WIFUSDT'));
      assert.ok(client.getSubscribedPublicSymbols().includes('BTCUSDT'));
      client.unsubscribePublicSymbols(['WIFUSDT', 'BTCUSDT']);
      assert.equal(client.getSubscribedPublicSymbols().includes('WIFUSDT'), false);
      assert.equal(client.getSubscribedPublicSymbols().includes('BTCUSDT'), true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('persists Paper Spot BTC overlay & lastSpotRebalanceAt across ExecutionService restarts and computes 1D countdowns', () => {
    const db = openDatabase(':memory:');
    try {
      const execRepo = new ExecutionRepository(db, 'acct_q');
      const mockMarketData = {
        getPrice: (sym: string) => (sym === 'BTCUSDT' ? 80_000 : 10),
        getInstrument: () => ({
          symbol: 'BTCUSDT',
          qtyStep: 0.001,
          minOrderQty: 0.001,
          tickSize: 0.1,
          maxLeverage: 50,
        }),
      } as unknown as MarketDataService;
      const bybit = new BybitV5Client('PAPER', '', '', 5000, createNoopCallbacks());
      const alerts = { notify: async () => undefined } as unknown as never;
      const getConfig = () =>
        ({
          mode: 'PAPER',
          preset: 'Custom',
          riskProfile: 'BALANCED',
          riskPerTradePct: 1,
          maxLeverage: 5,
          maxGrossLeverageCap: 2,
          dailyDrawdownLimitPct: 10,
          botPaused: false,
          orderMode: 'MARKET',
          twapSlices: 1,
          twapDurationMinutes: 1,
          chaseTimeoutSeconds: 10,
          chaseMaxAttempts: 1,
          activeCustomStrategyId: 'idls-v2-1xl-btc-neutral-q-v1',
          activeCustomStrategyName: 'IDLS-v2 Quarterly',
        }) as unknown as never;

      const exec1 = new ExecutionService(
        execRepo,
        mockMarketData,
        bybit,
        alerts,
        getConfig,
        () => 25_000,
        () => undefined
      );
      exec1.initPaperSpotCollateral(25_000, {
        enabled: true,
        symbol: 'BTCUSDT',
        targetWeight: 1.0,
        rebalanceFreq: 'QUARTERLY',
        btcHaircutPct: 5.0,
        usdtBorrowAprPct: 12.0,
        spotFeeBps: 10.0,
      });
      const ts = Date.UTC(2026, 3, 1, 0, 0, 0);
      exec1.recordSpotRebalanceTimestamp(ts);

      // Simulate restart with fresh ExecutionService reading from same SQLite DB
      const exec2 = new ExecutionService(
        execRepo,
        mockMarketData,
        bybit,
        alerts,
        getConfig,
        () => 25_000,
        () => undefined
      );
      assert.equal(exec2.getPersistedLastSpotRebalanceAt(), ts);
      const restored = exec2.getPaperSpotOverlayState();
      assert.ok(restored);
      assert.equal(restored.btcHaircutPct, 5.0);
      assert.equal(restored.usdtBorrowAprPct, 12.0);
      assert.equal(restored.spotFeeBps, 10.0);
      assert.ok(restored.btcQty > 0.31);

      const snap = exec2.getWalletSnapshot();
      assert.equal(snap.collateralValueRatio, 0.95);
      assert.equal(snap.estimatedBorrowAprPct, 12.0);

      // 1D countdown must resolve to next 00:00 UTC
      const midDay = Date.UTC(2026, 5, 10, 13, 30, 0);
      assert.equal(getNextCandleCloseMs(midDay, '1D'), Date.UTC(2026, 5, 11, 0, 0, 0));
      assert.equal(getNextCandleCloseMs(midDay, '4H'), Date.UTC(2026, 5, 10, 16, 0, 0));
    } finally {
      db.close();
    }
  });

  it('parses UTA accountIMRate/accountMMRate and instrument deliveryTime in BybitV5Client', async () => {
    const client = new BybitV5Client('DEMO', 'demo_k', 'demo_s', 5000, createNoopCallbacks());
    const origFetch = globalThis.fetch;
    const futureDelistMs = Date.now() + 24 * 3_600_000;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/v5/account/wallet-balance')) {
          return makeMockResponse(200, {
            retCode: 0,
            result: {
              list: [
                {
                  totalEquity: '25000',
                  totalAvailableBalance: '18000',
                  totalMarginBalance: '24000',
                  accountIMRate: '0.225',
                  accountMMRate: '0.114',
                  totalMaintenanceMargin: '2736',
                  coin: [
                    { coin: 'USDT', equity: '2000', walletBalance: '2000', borrowAmount: '0' },
                    { coin: 'BTC', equity: '0.25', walletBalance: '0.25', usdValue: '23000', collateralSwitch: true },
                  ],
                },
              ],
            },
          });
        }
        if (url.includes('/v5/market/instruments-info')) {
          return makeMockResponse(200, {
            retCode: 0,
            result: {
              list: [
                {
                  symbol: 'DELISTUSDT',
                  status: 'Trading',
                  contractType: 'LinearPerpetual',
                  quoteCoin: 'USDT',
                  launchTime: '1700000000000',
                  deliveryTime: String(futureDelistMs),
                  fundingInterval: 480,
                  lotSizeFilter: { qtyStep: '1', minOrderQty: '1', maxOrderQty: '100000' },
                  priceFilter: { tickSize: '0.001' },
                  leverageFilter: { maxLeverage: '20' },
                },
              ],
              nextPageCursor: '',
            },
          });
        }
        return makeMockResponse(404, { retCode: 404, retMsg: 'Not found' });
      }) as typeof fetch;

      const wallet = await client.fetchWalletBalance();
      assert.ok(wallet);
      assert.ok(Math.abs((wallet.accountImRatePct ?? 0) - 22.5) < 0.01);
      assert.ok(Math.abs((wallet.accountMmRatePct ?? 0) - 11.4) < 0.01);
      assert.equal(wallet.totalMaintenanceMarginUsdt, 2736);

      const linear = await client.fetchAllLinearInstruments();
      assert.equal(linear.length, 1);
      assert.equal(linear[0]!.symbol, 'DELISTUSDT');
      assert.equal(linear[0]!.deliveryTime, futureDelistMs);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('excludes TradFi equities and leveraged ETFs like SOXLUSDT, SOXSUSDT, SKHYNIXUSDT, MUUSDT, SNDKUSDT, SNXXUSDT, and SPCXUSDT', () => {
    assert.equal(isTradFiOrNonCryptoSymbol('SOXLUSDT'), true);
    assert.equal(isTradFiOrNonCryptoSymbol('SOXSUSDT'), true);
    assert.equal(isTradFiOrNonCryptoSymbol('SKHYNIXUSDT'), true);
    assert.equal(isTradFiOrNonCryptoSymbol('MUUSDT'), true);
    assert.equal(isTradFiOrNonCryptoSymbol('SNDKUSDT'), true);
    assert.equal(isTradFiOrNonCryptoSymbol('SNXXUSDT'), true);
    assert.equal(isTradFiOrNonCryptoSymbol('SPCXUSDT'), true);
    assert.equal(isTradFiOrNonCryptoSymbol('AAPLUSDT'), true);
    assert.equal(isTradFiOrNonCryptoSymbol('MUBARAKUSDT'), false);
    assert.equal(isTradFiOrNonCryptoSymbol('BTCUSDT'), false);
    assert.equal(isTradFiOrNonCryptoSymbol('DOGEUSDT'), false);
    assert.equal(isTradFiOrNonCryptoSymbol('TAOUSDT'), false);
    assert.equal(isTradFiSymbolType('stock'), true);
    assert.equal(isTradFiSymbolType('etf'), true);
    assert.equal(isTradFiSymbolType('commodity'), true);
    assert.equal(isTradFiSymbolType(''), false);
    assert.equal(isTradFiSymbolType(undefined), false);
    assert.equal(isTradFiSymbolType('innovation'), false);
  });

  it('filters out non-crypto symbolType instruments in fetchAllLinearInstruments when excludeTradFi is true', async () => {
    const client = new BybitV5Client('DEMO', 'demo_k', 'demo_s', 5000, createNoopCallbacks());
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () =>
        makeMockResponse(200, {
          retCode: 0,
          result: {
            list: [
              {
                symbol: 'ACMEUSDT',
                status: 'Trading',
                contractType: 'LinearPerpetual',
                symbolType: 'stock',
                quoteCoin: 'USDT',
                lotSizeFilter: { qtyStep: '1', minOrderQty: '1' },
                priceFilter: { tickSize: '0.01' },
                leverageFilter: { maxLeverage: '10' },
              },
              {
                symbol: 'INNOVUSDT',
                status: 'Trading',
                contractType: 'LinearPerpetual',
                symbolType: 'innovation',
                quoteCoin: 'USDT',
                lotSizeFilter: { qtyStep: '1', minOrderQty: '1' },
                priceFilter: { tickSize: '0.01' },
                leverageFilter: { maxLeverage: '10' },
              },
              {
                symbol: 'BTCUSDT',
                status: 'Trading',
                contractType: 'LinearPerpetual',
                symbolType: '',
                quoteCoin: 'USDT',
                lotSizeFilter: { qtyStep: '0.001', minOrderQty: '0.001' },
                priceFilter: { tickSize: '0.1' },
                leverageFilter: { maxLeverage: '100' },
              },
            ],
            nextPageCursor: '',
          },
        })) as typeof fetch;

      const filtered = await client.fetchAllLinearInstruments({ excludeTradFi: true });
      assert.deepEqual(
        filtered.map((i) => i.symbol),
        ['INNOVUSDT', 'BTCUSDT']
      );

      const unfiltered = await client.fetchAllLinearInstruments({ excludeTradFi: false });
      assert.deepEqual(
        unfiltered.map((i) => i.symbol),
        ['ACMEUSDT', 'INNOVUSDT', 'BTCUSDT']
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('preserves untouched BTC collateral during partial Private WS wallet delta updates', () => {
    const db = openDatabase(':memory:');
    try {
      const execRepo = new ExecutionRepository(db);
      const exec = new ExecutionService(
        execRepo,
        {} as MarketDataService,
        new BybitV5Client('DEMO', 'k', 's', 5000, createNoopCallbacks()),
        { notify: async () => undefined } as unknown as never,
        () => ({ mode: 'DEMO' } as never),
        () => 1927.66,
        () => undefined
      );

      // Initial authoritative REST snapshot with BTC + USDT
      exec.handlePrivateWallet({
        totalEquityUsdt: 1989.47,
        availableBalanceUsdt: 887.22,
        totalMarginBalanceUsdt: 1927.66,
        coins: [
          { coin: 'BTC', walletBalance: 0.040826, equity: 0.040826, borrowAmount: 0, usdValue: 2078.1 },
          { coin: 'USDT', walletBalance: 6.64, equity: -141.98, borrowAmount: 141.98, usdValue: -141.84 },
        ],
        btcSpotQty: 0.040826,
        btcSpotValueUsdt: 2078.1,
        usdtWalletBalance: 6.64,
        usdtBorrowBalance: 141.98,
        timestamp: 1000,
      });

      // Partial WS delta containing only USDT (after DOGEUSDT stop-out)
      exec.handlePrivateWallet({
        totalEquityUsdt: 1920.21,
        availableBalanceUsdt: 1859.48,
        totalMarginBalanceUsdt: 1920.21,
        coins: [
          { coin: 'USDT', walletBalance: -186.3, equity: -186.3, borrowAmount: 186.3, usdValue: -186.1 },
        ],
        usdtWalletBalance: -186.3,
        usdtBorrowBalance: 186.3,
        isPartial: true,
        timestamp: 2000,
      });

      const snap = exec.getWalletSnapshot();
      assert.equal(snap.btcSpotQty, 0.040826);
      assert.equal(snap.btcSpotValueUsdt, 2078.1);
      assert.equal(snap.usdtWalletBalance, -186.3);
      assert.equal(snap.usdtBorrowBalance, 186.3);
      assert.equal(snap.coins?.length, 2);
      assert.ok(snap.coins?.some((c) => c.coin === 'BTC'));
      assert.ok(snap.coins?.some((c) => c.coin === 'USDT'));
    } finally {
      db.close();
    }
  });
});


