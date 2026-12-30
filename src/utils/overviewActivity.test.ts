import assert from 'node:assert/strict';
import test from 'node:test';
import type { StrategyActionRecord } from '../../shared/schemas/trading';
import {
  createDefaultUtaPortfolioSpec,
  type UtaActionRecord,
  type UtaPortfolioStateResponse,
} from '../../shared/schemas/utaPortfolioSpec';
import {
  formatActivityScope,
  mergeAndFilterOverviewActivity,
} from './overviewActivity';

function makeSingleAction(overrides: Partial<StrategyActionRecord> = {}): StrategyActionRecord {
  return {
    id: 1,
    timestamp: 1_700_000_000_000,
    accountId: 'default',
    accountName: 'Primary Desk',
    strategyId: 'idls-v2',
    strategyName: '20261226_IDLS_V2_BTC_NEUTRAL_Q_SAVED',
    timeframe: '1D',
    barCloseTime: null,
    category: 'SCAN',
    actionType: 'UNIVERSE_SCAN',
    outcome: 'SCANNED',
    symbol: null,
    side: null,
    scannedCount: 25,
    passedCount: 2,
    symbolsScanned: ['SOLUSDT', 'AVAXUSDT', 'OPUSDT', 'ARBUSDT'],
    scannedCoins: [
      {
        symbol: 'OPUSDT',
        rank: 1,
        price: 1.42,
        ret24hPct: -8.4,
        turnover24hUsdt: 45_000_000,
        spreadBps: 3.2,
        funding24hPct: -0.02,
        decision: 'SELECTED',
        reason: 'Top 24h loser passing EMA filter',
      },
    ],
    summary: 'Scanned 25 coins; 2 passed IDLS-v2 short entry criteria.',
    details: { btcRet24hPct: 1.1 },
    ...overrides,
  };
}

function makeUtaAction(overrides: Partial<UtaActionRecord> = {}): UtaActionRecord {
  return {
    id: 10,
    timestamp: 1_700_000_500_000,
    mode: 'PAPER',
    sleeveId: 'TREND_L',
    timeframe: '4H',
    category: 'ENTRY',
    actionType: 'OPEN_PYRAMID_U1',
    outcome: 'EXECUTED',
    symbol: 'SOLUSDT',
    side: 'LONG',
    scannedCount: 0,
    passedCount: 0,
    symbolsScanned: [],
    scannedCoins: [],
    summary: 'Opened Trend_L u1 LONG SOLUSDT @ $142.50 (ISOLATED 12% cap).',
    details: { units: 1 },
    ...overrides,
  };
}

function makeUtaState(
  subaccountLabel = 'UTA 7-Engine Sub',
  linkedApexAccountId: string | null = null
): UtaPortfolioStateResponse {
  const spec = createDefaultUtaPortfolioSpec();
  spec.mode = 'PAPER';
  spec.subaccount.subaccountLabel = subaccountLabel;
  spec.subaccount.dedicatedSubaccountId = 'bybit-sub-uta-01';
  spec.subaccount.linkedApexAccountId = linkedApexAccountId;
  return {
    spec,
    computedGrossTarget: 3.3,
    runtime: {
      active: false,
      mode: 'PAPER',
      schedulerRunning: false,
      liveClientConnected: false,
      encryptionKeyConfigured: true,
      lastEvaluatedAt: null,
      lastRebalanceDateUtc: null,
      last4hClosedBarMs: null,
      last1dClosedBarMs: null,
      lastLiveReconcileAt: null,
      paperEquityUsdt: 100_000,
      paperUsdtCashUsdt: 50_000,
      paperSpotBtcQty: 0.5,
      premCacheSymbols: 0,
      premCacheBars: 0,
      premServiceIdle: true,
    },
    safetyWarnings: [],
    positions: [],
    recentRuns: [],
    recentLogs: [],
    availableSubaccounts: [],
  };
}

test('mergeAndFilterOverviewActivity combines Single-Strategy and UTA 7-Engine chronologically with Account, Strategy, and Action fields', () => {
  const single = makeSingleAction({ id: 1, timestamp: 1_700_000_000_000 });
  const uta = makeUtaAction({ id: 10, timestamp: 1_700_000_500_000 });
  const utaState = makeUtaState('UTA Dedicated Sub');

  const merged = mergeAndFilterOverviewActivity({
    singleActions: [single],
    utaActions: [uta],
    utaState,
    engineFilter: 'ALL',
    categoryFilter: 'ALL',
    selectedAccountId: 'ALL',
    isConsolidated: true,
  });

  assert.equal(merged.length, 2);
  // Most recent (UTA) first
  assert.equal(merged[0].source, 'UTA_7');
  assert.equal(merged[0].accountLabel, 'UTA Dedicated Sub');
  assert.equal(merged[0].strategyLabel, 'BY_FULL_INV_D · TREND_L');
  assert.equal(merged[0].actionLabel, 'Open Pyramid U1');
  assert.equal(formatActivityScope(merged[0]), 'SOLUSDT · LONG');

  // Single-Strategy second
  assert.equal(merged[1].source, 'SINGLE');
  assert.equal(merged[1].accountLabel, 'Primary Desk');
  assert.equal(merged[1].strategyLabel, '20261226_IDLS_V2_BTC_NEUTRAL_Q_SAVED');
  assert.equal(merged[1].actionLabel, 'Universe Scan');
  assert.equal(formatActivityScope(merged[1]), '25 scanned (2 pass) · SOL, AVAX, OP +1');
  assert.equal(merged[1].scannedCoins.length, 1);
});

test('mergeAndFilterOverviewActivity respects engine filter, category filter, and single-account scope', () => {
  const acctA = makeSingleAction({
    id: 1,
    accountId: 'acct-a',
    accountName: 'Account A',
    category: 'SCAN',
    outcome: 'SCANNED',
  });
  const acctB = makeSingleAction({
    id: 2,
    accountId: 'acct-b',
    accountName: 'Account B',
    category: 'RISK',
    outcome: 'BLOCKED',
  });
  const utaEntry = makeUtaAction({ id: 3, category: 'PYRAMID_ADD', outcome: 'EXECUTED' });
  const utaState = makeUtaState('UTA Sub', null);

  // Scoped to acct-a (unlinked to UTA) in ALL engine mode -> only acct-a shows
  const scopedA = mergeAndFilterOverviewActivity({
    singleActions: [acctA, acctB],
    utaActions: [utaEntry],
    utaState,
    engineFilter: 'ALL',
    categoryFilter: 'ALL',
    selectedAccountId: 'acct-a',
    isConsolidated: false,
  });
  assert.deepEqual(
    scopedA.map((x) => x.accountLabel),
    ['Account A']
  );

  // Explicitly selecting UTA_7 shows UTA even when a single account is selected
  const utaOnly = mergeAndFilterOverviewActivity({
    singleActions: [acctA, acctB],
    utaActions: [utaEntry],
    utaState,
    engineFilter: 'UTA_7',
    categoryFilter: 'TRADE',
    selectedAccountId: 'acct-a',
    isConsolidated: false,
  });
  assert.equal(utaOnly.length, 1);
  assert.equal(utaOnly[0].category, 'PYRAMID_ADD');

  // Risk & Skipped filter catches RISK/BLOCKED actions
  const riskOnly = mergeAndFilterOverviewActivity({
    singleActions: [acctA, acctB],
    utaActions: [utaEntry],
    utaState,
    engineFilter: 'ALL',
    categoryFilter: 'RISK_SKIP',
    selectedAccountId: 'ALL',
    isConsolidated: true,
  });
  assert.deepEqual(
    riskOnly.map((x) => x.id),
    [2]
  );
});
