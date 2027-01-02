import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  AlertRule,
  BacktestRequest,
  Candle,
  InstrumentInfo,
  TickerPrice,
  TradeRecord,
  TradingSymbol,
} from '../../../shared/schemas/trading';
import { buildSafeCsv, escapeCsvCell } from '../../utils/csvExport';
import { computePerformanceAttribution } from '../../utils/tradeAttribution';
import { evaluateAlertRules } from '../alerts/alertRuleEngine';
import { DEFAULT_BYBIT_INSTRUMENTS } from '../market-data/marketDataRepository';
import { runMultiSleeveBacktest, type BacktestDataBundle } from './backtestEngine';
import { MAX_OPTIMIZER_COMBINATIONS, runParameterOptimization } from './backtestOptimizer';

const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;

const INSTRUMENTS: Record<TradingSymbol, InstrumentInfo> = DEFAULT_BYBIT_INSTRUMENTS;

function makeSyntheticCandles(
  symbol: TradingSymbol,
  basePrice: number,
  barCount: number,
  startMs = 1700000000000
): Candle[] {
  const candles: Candle[] = [];
  let price = basePrice;
  for (let i = 0; i < barCount; i += 1) {
    // Alternate between consolidation, strong uptrend, and pullback/downtrend to trigger breakouts & stops
    let drift = 0;
    if (i < 60) {
      drift = Math.sin(i * 0.35) * 0.002;
    } else if (i < 160) {
      drift = 0.0045 + Math.sin(i * 0.25) * 0.002;
    } else if (i < 240) {
      drift = -0.0055 + Math.cos(i * 0.2) * 0.002;
    } else {
      drift = 0.004 + Math.sin(i * 0.3) * 0.0025;
    }
    const open = price;
    const close = Math.max(basePrice * 0.2, open * (1 + drift));
    const spread = Math.abs(close - open) + open * 0.006;
    const high = Math.max(open, close) + spread * 0.6;
    const low = Math.max(basePrice * 0.1, Math.min(open, close) - spread * 0.6);
    candles.push({
      symbol,
      timeframe: '4H',
      openTime: startMs + i * FOUR_HOURS_MS,
      closeTime: startMs + (i + 1) * FOUR_HOURS_MS - 1,
      open,
      high,
      low,
      close,
      volume: 1000 + (i % 15) * 50,
      confirmed: true,
    });
    price = close;
  }
  return candles;
}

function makeBundle(barCount = 300): BacktestDataBundle {
  return {
    instruments: INSTRUMENTS,
    candlesByKey: {
      'BTCUSDT:4H': makeSyntheticCandles('BTCUSDT', 60000, barCount),
      'ETHUSDT:4H': makeSyntheticCandles('ETHUSDT', 3000, barCount),
      'SOLUSDT:4H': makeSyntheticCandles('SOLUSDT', 150, barCount),
      'DOGEUSDT:4H': makeSyntheticCandles('DOGEUSDT', 0.15, barCount),
      'XRPUSDT:4H': makeSyntheticCandles('XRPUSDT', 2.4, barCount),
      'SUIUSDT:4H': makeSyntheticCandles('SUIUSDT', 3.5, barCount),
    },
  };
}

const DEFAULT_PARAMS: BacktestRequest = {
  preset: '8Sleeve_Dual',
  btcTimeframeOverride: '4H',
  initialEquity: 10000,
  riskPerTradePct: 1,
  maxLeverage: 3,
  maxGrossLeverageCap: 12,
  slAtrMultiplier: 2,
  slMinDistancePct: 1,
  slMaxDistancePct: 8,
  tpRMultiple: 2.5,
  useTrailingAtrStop: false,
  trailingAtrMultiplier: 2.5,
  orderMode: 'POST_ONLY_LIMIT',
};

test('runMultiSleeveBacktest is deterministic and builds equity curve + trades on synthetic trends', () => {
  const bundle = makeBundle(300);
  const res1 = runMultiSleeveBacktest(DEFAULT_PARAMS, bundle);
  const res2 = runMultiSleeveBacktest(DEFAULT_PARAMS, bundle);

  assert.deepEqual(res1, res2);
  assert.equal(res1.barsSimulated, 300);
  assert.equal(res1.equityCurve.length, 300);
  assert.equal(res1.sleeveSummaries.length, 8);
  assert.ok(res1.totalTrades > 0, 'expected synthetic trends to produce completed trades');
  assert.ok(res1.totalFees > 0, 'expected fees to be charged on completed trades');
  assert.ok(res1.maxDrawdownPct >= 0);
});

test('runMultiSleeveBacktest respects preset sleeve count (4Coin_Keltner vs 8Sleeve_Dual)', () => {
  const bundle = makeBundle(260);
  const res4 = runMultiSleeveBacktest({ ...DEFAULT_PARAMS, preset: '4Coin_Keltner' }, bundle);
  const res8 = runMultiSleeveBacktest({ ...DEFAULT_PARAMS, preset: '8Sleeve_Dual' }, bundle);

  assert.equal(res4.sleeveSummaries.length, 4);
  assert.ok(res4.sleeveSummaries.every((s) => s.engine === 'KELTNER_BREAKOUT'));
  assert.equal(res8.sleeveSummaries.length, 8);
});

test('runMultiSleeveBacktest enforces zero look-ahead by ignoring unconfirmed candles', () => {
  const bundle = makeBundle(280);
  const baseline = runMultiSleeveBacktest(DEFAULT_PARAMS, bundle);

  // Append an extreme unconfirmed candle to every symbol — must not affect result
  const withUnconfirmed: BacktestDataBundle = {
    instruments: bundle.instruments,
    candlesByKey: Object.fromEntries(
      Object.entries(bundle.candlesByKey).map(([key, list]) => {
        const last = list[list.length - 1];
        const fakeLive: Candle = {
          ...last,
          openTime: last.openTime + FOUR_HOURS_MS,
          closeTime: last.closeTime + FOUR_HOURS_MS,
          open: last.close,
          high: last.close * 2.5,
          low: last.close * 0.2,
          close: last.close * 2.2,
          confirmed: false,
        };
        return [key, [...list, fakeLive]];
      })
    ),
  };

  const result = runMultiSleeveBacktest(DEFAULT_PARAMS, withUnconfirmed);
  assert.deepEqual(result, baseline);
});

test('runMultiSleeveBacktest charges higher fees for MARKET than POST_ONLY_LIMIT', () => {
  const bundle = makeBundle(300);
  const makerRes = runMultiSleeveBacktest({ ...DEFAULT_PARAMS, orderMode: 'POST_ONLY_LIMIT' }, bundle);
  const takerRes = runMultiSleeveBacktest({ ...DEFAULT_PARAMS, orderMode: 'MARKET' }, bundle);

  assert.ok(makerRes.totalTrades > 0);
  assert.ok(
    takerRes.totalFees > makerRes.totalFees,
    `expected MARKET fees (${takerRes.totalFees}) > POST_ONLY_LIMIT fees (${makerRes.totalFees})`
  );
});

test('escapeCsvCell neutralizes spreadsheet formula injection while preserving numbers and RFC-4180 quoting', () => {
  assert.equal(escapeCsvCell('=SUM(A1:A5)'), "'=SUM(A1:A5)");
  assert.equal(escapeCsvCell('+cmd|calc'), "'+cmd|calc");
  assert.equal(escapeCsvCell('-1+1'), "'-1+1");
  assert.equal(escapeCsvCell('@IMPORTXML()'), "'@IMPORTXML()");
  assert.equal(escapeCsvCell('\t=1+1'), "'\t=1+1");

  // Numeric values remain plain numbers (not prefixed with apostrophe)
  assert.equal(escapeCsvCell(-42.5), '-42.5');
  assert.equal(escapeCsvCell(0), '0');
  assert.equal(escapeCsvCell(null), '');
  assert.equal(escapeCsvCell(undefined), '');

  // RFC-4180 quoting for commas, quotes, and newlines
  assert.equal(escapeCsvCell('BTC, "Perp"'), '"BTC, ""Perp"""');
  assert.equal(escapeCsvCell('line1\nline2'), '"line1\nline2"');

  const csv = buildSafeCsv(
    ['Symbol', 'Note', 'PnL'],
    [['BTCUSDT', '=HYPERLINK("http://evil")', -15.25]]
  );
  assert.equal(csv, 'Symbol,Note,PnL\r\nBTCUSDT,"\'=HYPERLINK(""http://evil"")",-15.25\r\n');
});

test('computePerformanceAttribution aggregates closed trades by symbol and by engine', () => {
  const sampleTrades: TradeRecord[] = [
    {
      id: 't1',
      sleeveId: 'BTCUSDT_KELTNER',
      symbol: 'BTCUSDT',
      engine: 'KELTNER_BREAKOUT',
      side: 'LONG',
      qty: 0.1,
      entryPrice: 60000,
      exitPrice: 63000,
      stopLoss: 58500,
      takeProfit: 63750,
      rMultiple: 2.0,
      grossPnl: 300,
      fees: 10,
      netPnl: 290,
      exitReason: 'TAKE_PROFIT',
      orderType: 'POST_ONLY_LIMIT',
      openedAt: 1000,
      closedAt: 2000,
    },
    {
      id: 't2',
      sleeveId: 'BTCUSDT_SUPERTREND',
      symbol: 'BTCUSDT',
      engine: 'SUPERTREND_EMA200',
      side: 'SHORT',
      qty: 0.1,
      entryPrice: 62000,
      exitPrice: 63000,
      stopLoss: 63000,
      takeProfit: 59500,
      rMultiple: -1.0,
      grossPnl: -100,
      fees: 8,
      netPnl: -108,
      exitReason: 'STOP_LOSS',
      orderType: 'MARKET',
      openedAt: 3000,
      closedAt: 4000,
    },
    {
      id: 't3',
      sleeveId: 'ETHUSDT_KELTNER',
      symbol: 'ETHUSDT',
      engine: 'KELTNER_BREAKOUT',
      side: 'LONG',
      qty: 1,
      entryPrice: 3000,
      exitPrice: 3150,
      stopLoss: 2900,
      takeProfit: 3250,
      rMultiple: 1.5,
      grossPnl: 150,
      fees: 5,
      netPnl: 145,
      exitReason: 'SIGNAL_EXIT',
      orderType: 'POST_ONLY_LIMIT',
      openedAt: 5000,
      closedAt: 6000,
    },
  ];

  const attr = computePerformanceAttribution(sampleTrades);

  assert.equal(attr.bySymbol.length, 2);
  assert.equal(attr.bySymbol[0].key, 'BTCUSDT');
  assert.equal(attr.bySymbol[0].trades, 2);
  assert.equal(attr.bySymbol[0].wins, 1);
  assert.equal(attr.bySymbol[0].losses, 1);
  assert.equal(attr.bySymbol[0].winRatePct, 50);
  assert.equal(attr.bySymbol[0].netPnl, 182);
  assert.equal(attr.bySymbol[0].totalFees, 18);
  assert.equal(attr.bySymbol[0].avgRMultiple, 0.5);
  assert.equal(attr.bySymbol[0].profitFactor, Number((290 / 108).toFixed(2)));

  assert.equal(attr.bySymbol[1].key, 'ETHUSDT');
  assert.equal(attr.bySymbol[1].winRatePct, 100);
  assert.equal(attr.bySymbol[1].profitFactor, 9.99);

  assert.equal(attr.byEngine.length, 2);
  assert.equal(attr.byEngine[0].key, 'KELTNER_BREAKOUT');
  assert.equal(attr.byEngine[0].trades, 2);
  assert.equal(attr.byEngine[0].netPnl, 435);
  assert.equal(attr.byEngine[1].key, 'SUPERTREND_EMA200');
  assert.equal(attr.byEngine[1].trades, 1);
  assert.equal(attr.byEngine[1].netPnl, -108);

  // Empty input
  const empty = computePerformanceAttribution([]);
  assert.deepEqual(empty, { bySymbol: [], byEngine: [] });
});

test('runMultiSleeveBacktest supports custom trading pair subsets', () => {
  const bundle = makeBundle(280);
  const res = runMultiSleeveBacktest(
    {
      ...DEFAULT_PARAMS,
      preset: '8Sleeve_Dual',
      symbols: ['BTCUSDT', 'XRPUSDT', 'SUIUSDT'],
    },
    bundle
  );

  assert.equal(res.sleeveSummaries.length, 6);
  const summarySymbols = new Set(res.sleeveSummaries.map((s) => s.symbol));
  assert.deepEqual(summarySymbols, new Set(['BTCUSDT', 'XRPUSDT', 'SUIUSDT']));
  assert.ok(res.totalTrades > 0);
});

test('runMultiSleeveBacktest indexes BTCUSDT benchmark for D34_ST34_ISO1Pct even when BTCUSDT is excluded from symbols', () => {
  const barCount = 280;
  const bundle = makeBundle(barCount);
  const resWithBtc = runMultiSleeveBacktest(
    {
      ...DEFAULT_PARAMS,
      preset: 'D34_ST34_ISO1Pct',
      symbols: ['ETHUSDT', 'SOLUSDT'],
    },
    bundle
  );

  // Build an identical bundle whose BTCUSDT candles are strictly downtrending below EMA200
  const bearBtc: Candle[] = bundle.candlesByKey['BTCUSDT:4H'].map((c, i) => {
    const px = Math.max(1000, 100_000 * Math.pow(0.995, i));
    return { ...c, open: px * 1.002, high: px * 1.005, low: px * 0.995, close: px };
  });
  const bearBundle: BacktestDataBundle = {
    instruments: bundle.instruments,
    candlesByKey: {
      ...bundle.candlesByKey,
      'BTCUSDT:4H': bearBtc,
    },
  };
  const resBearBtc = runMultiSleeveBacktest(
    {
      ...DEFAULT_PARAMS,
      preset: 'D34_ST34_ISO1Pct',
      symbols: ['ETHUSDT', 'SOLUSDT'],
    },
    bearBundle
  );

  assert.equal(resWithBtc.sleeveSummaries.length, 2);
  assert.equal(resBearBtc.sleeveSummaries.length, 2);
  // With BTC strictly below EMA200, D34_ST34_ISO1Pct long entries must be suppressed
  assert.equal(resBearBtc.totalTrades, 0);
});

test('runParameterOptimization ranks grid candidates deterministically and enforces max combo bound', () => {
  const bundle = makeBundle(280);
  const optSharpe = runParameterOptimization(
    {
      ...DEFAULT_PARAMS,
      slAtrValues: [1.5, 2.0, 2.5],
      tpRValues: [2.0, 3.0],
      trailingOptions: [false, true],
      objective: 'SHARPE',
    },
    bundle
  );

  // 3 * 2 fixed + 3 trailing = 9 combinations
  assert.equal(optSharpe.evaluatedCount, 9);
  assert.equal(optSharpe.candidates.length, 9);
  assert.equal(optSharpe.candidates[0].rank, 1);
  for (let i = 1; i < optSharpe.candidates.length; i += 1) {
    assert.ok(optSharpe.candidates[i - 1].score >= optSharpe.candidates[i].score);
  }

  const optReturn = runParameterOptimization(
    {
      ...DEFAULT_PARAMS,
      slAtrValues: [1.5, 2.0, 2.5],
      tpRValues: [2.0, 3.0],
      trailingOptions: [false],
      objective: 'NET_RETURN',
    },
    bundle
  );
  assert.equal(optReturn.evaluatedCount, 6);
  assert.equal(
    optReturn.candidates[0].totalReturnPct,
    Math.max(...optReturn.candidates.map((c) => c.totalReturnPct))
  );

  assert.throws(
    () =>
      runParameterOptimization(
        {
          ...DEFAULT_PARAMS,
          slAtrValues: [1, 1.5, 2, 2.5, 3, 3.5, 4],
          tpRValues: [1.5, 2, 2.5, 3, 3.5, 4],
          trailingOptions: [false],
          objective: 'SHARPE',
        },
        bundle
      ),
    new RegExp(String(MAX_OPTIMIZER_COMBINATIONS))
  );
});

test('evaluateAlertRules fires on price/drawdown breaches and enforces enabled + cooldown', () => {
  const now = 1_750_000_000_000;
  const tickers: Partial<Record<TradingSymbol, TickerPrice>> = {
    BTCUSDT: { symbol: 'BTCUSDT', price: 72500, change24hPct: 2.1, updatedAt: now },
    XRPUSDT: { symbol: 'XRPUSDT', price: 2.1, change24hPct: -3.2, updatedAt: now },
  };

  const rules: AlertRule[] = [
    {
      id: 'r-above',
      accountId: 'default',
      ruleType: 'PRICE_ABOVE',
      symbol: 'BTCUSDT',
      threshold: 72000,
      enabled: true,
      cooldownMin: 30,
      note: 'Breakout',
      lastTriggeredAt: null,
      triggerCount: 0,
      createdAt: now - 1000,
    },
    {
      id: 'r-below',
      accountId: 'default',
      ruleType: 'PRICE_BELOW',
      symbol: 'XRPUSDT',
      threshold: 2.2,
      enabled: true,
      cooldownMin: 15,
      note: 'Support',
      lastTriggeredAt: now - 5 * 60_000, // Still inside 15m cooldown
      triggerCount: 1,
      createdAt: now - 60_000,
    },
    {
      id: 'r-dd',
      accountId: 'default',
      ruleType: 'DRAWDOWN_ABOVE',
      symbol: null,
      threshold: 4.5,
      enabled: true,
      cooldownMin: 60,
      note: 'DD Watch',
      lastTriggeredAt: now - 90 * 60_000, // Cooldown expired (90m > 60m)
      triggerCount: 1,
      createdAt: now - 120 * 60_000,
    },
    {
      id: 'r-disabled',
      accountId: 'default',
      ruleType: 'PRICE_ABOVE',
      symbol: 'BTCUSDT',
      threshold: 50000,
      enabled: false,
      cooldownMin: 10,
      note: 'Paused',
      lastTriggeredAt: null,
      triggerCount: 0,
      createdAt: now - 1000,
    },
  ];

  const fired = evaluateAlertRules({
    rules,
    tickers,
    currentDrawdownPct: 5.2,
    nowMs: now,
  });

  assert.deepEqual(
    fired.map((f) => f.rule.id),
    ['r-above', 'r-dd']
  );
  assert.ok(fired[0].message.includes('BTCUSDT'));
  assert.ok(fired[1].message.includes('5.20%'));
});

