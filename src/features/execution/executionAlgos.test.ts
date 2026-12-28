import assert from 'node:assert/strict';
import test from 'node:test';
import type { BotConfig, SleeveState } from '../../../shared/schemas/trading';
import { validateAndBuildProposalDiff } from '../agents/agentDeskService';
import {
  aggregateExecutionStats,
  computeSlippageMetrics,
  evaluateOrderbookChaseStep,
  planTwapSlices,
} from './liveExecutionMath';

function makeConfig(overrides: Partial<BotConfig> = {}): BotConfig {
  return {
    mode: 'PAPER',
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
    orderMode: 'POST_ONLY_LIMIT',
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
    id: 'SOLUSDT_KELTNER',
    symbol: 'SOLUSDT',
    engine: 'KELTNER_BREAKOUT',
    timeframe: '4H',
    enabled: true,
    allocatedEquity: 3125,
    realizedPnl: 0,
    unrealizedPnl: 0,
    currentSide: null,
    rawSignal: 0,
    lockoutDirection: null,
    lockoutReason: null,
    ema20: 180,
    atr14: 6,
    keltnerUpper: 192,
    keltnerLower: 168,
    supertrendValue: 172,
    supertrendDir: 1,
    ema200: 160,
    lastEvaluatedCloseTime: Date.now(),
    ...overrides,
  };
}

test('computeSlippageMetrics distinguishes adverse cost vs price improvement for LONG and SHORT', () => {
  const longAdverse = computeSlippageMetrics({
    side: 'LONG',
    benchmarkPrice: 100000,
    fillPrice: 100050,
    qty: 0.1,
  });
  assert.equal(longAdverse.slippageBps, 5);
  assert.equal(longAdverse.slippageUsdt, 5);

  const longImproved = computeSlippageMetrics({
    side: 'LONG',
    benchmarkPrice: 100000,
    fillPrice: 99980,
    qty: 0.1,
  });
  assert.equal(longImproved.slippageBps, -2);
  assert.equal(longImproved.slippageUsdt, -2);

  const shortAdverse = computeSlippageMetrics({
    side: 'SHORT',
    benchmarkPrice: 200,
    fillPrice: 199.8,
    qty: 10,
  });
  assert.equal(shortAdverse.slippageBps, 10);
  assert.equal(shortAdverse.slippageUsdt, 2);
});

test('evaluateOrderbookChaseStep pegs passively to BBO and enforces drift and attempt caps', () => {
  const amend = evaluateOrderbookChaseStep({
    side: 'LONG',
    currentLimitPrice: 95000.0,
    bestBid: 95010.0,
    bestAsk: 95010.5,
    benchmarkPrice: 95005.0,
    tickSize: 0.1,
    chaseAttempts: 1,
    maxAttempts: 4,
    maxDriftBps: 25,
  });
  assert.equal(amend.action, 'AMEND');
  assert.equal(amend.targetPrice, 95010.0);

  const hold = evaluateOrderbookChaseStep({
    side: 'LONG',
    currentLimitPrice: 95010.0,
    bestBid: 95010.0,
    bestAsk: 95010.5,
    benchmarkPrice: 95005.0,
    tickSize: 0.1,
    chaseAttempts: 1,
    maxAttempts: 4,
    maxDriftBps: 25,
  });
  assert.equal(hold.action, 'HOLD');

  const driftFallback = evaluateOrderbookChaseStep({
    side: 'LONG',
    currentLimitPrice: 95000.0,
    bestBid: 95300.0,
    bestAsk: 95305.0,
    benchmarkPrice: 95000.0,
    tickSize: 0.1,
    chaseAttempts: 1,
    maxAttempts: 4,
    maxDriftBps: 25,
  });
  assert.equal(driftFallback.action, 'FALLBACK');
  assert.ok(driftFallback.driftBps > 25);

  const maxAttemptFallback = evaluateOrderbookChaseStep({
    side: 'SHORT',
    currentLimitPrice: 3205.0,
    bestBid: 3203.0,
    bestAsk: 3203.5,
    benchmarkPrice: 3205.0,
    tickSize: 0.01,
    chaseAttempts: 4,
    maxAttempts: 4,
    maxDriftBps: 25,
  });
  assert.equal(maxAttemptFallback.action, 'FALLBACK');
});

test('planTwapSlices preserves exact qtyStep alignment and minOrderQty bounds', () => {
  const even = planTwapSlices({
    totalQty: 1.0,
    requestedSlices: 4,
    minOrderQty: 0.01,
    qtyStep: 0.01,
  });
  assert.deepEqual(even, [0.25, 0.25, 0.25, 0.25]);

  const odd = planTwapSlices({
    totalQty: 0.1,
    requestedSlices: 3,
    minOrderQty: 0.01,
    qtyStep: 0.01,
  });
  assert.deepEqual(odd, [0.03, 0.03, 0.04]);

  const constrained = planTwapSlices({
    totalQty: 0.02,
    requestedSlices: 5,
    minOrderQty: 0.01,
    qtyStep: 0.01,
  });
  assert.deepEqual(constrained, [0.01, 0.01]);
});

test('aggregateExecutionStats calculates maker fill rate, fee savings, and per-symbol metrics', () => {
  const stats = aggregateExecutionStats(
    [
      {
        symbol: 'BTCUSDT',
        qty: 0.1,
        fillPrice: 100000,
        slippageBps: -1.5,
        slippageUsdt: -1.5,
        isMaker: true,
        chaseAttempts: 2,
      },
      {
        symbol: 'ETHUSDT',
        qty: 2,
        fillPrice: 3000,
        slippageBps: 4.5,
        slippageUsdt: 2.7,
        isMaker: false,
        chaseAttempts: 0,
      },
    ],
    1
  );

  assert.equal(stats.totalFills, 2);
  assert.equal(stats.makerFills, 1);
  assert.equal(stats.takerFills, 1);
  assert.equal(stats.makerFillRatePct, 50);
  assert.equal(stats.avgSlippageBps, 1.5);
  assert.equal(stats.totalSlippageUsdt, 1.2);
  assert.equal(stats.estimatedFeeSavingsUsdt, 3.5);
  assert.equal(stats.avgChaseAttempts, 1);
  assert.equal(stats.activeAlgoOrders, 1);
});

test('validateAndBuildProposalDiff validates allowlisted mutations, strips forbidden keys, and builds diffs', () => {
  const config = makeConfig();
  const sleeves = [
    makeSleeve({ id: 'SOLUSDT_KELTNER', allocatedEquity: 3600 }),
    makeSleeve({ id: 'BTCUSDT_KELTNER', symbol: 'BTCUSDT', allocatedEquity: 2800 }),
  ];

  // Valid config update with forbidden key ("mode") stripped
  const cfgCheck = validateAndBuildProposalDiff(
    {
      agentRole: 'EXECUTION_AUDIT',
      actionType: 'UPDATE_CONFIG',
      title: 'Switch to Post-Only Chase',
      rationale: 'Reduce taker slippage on active entries.',
      expectedImpact: 'Higher maker ratio and lower fee drag.',
      configPatch: {
        mode: 'MAINNET',
        orderMode: 'POST_ONLY_CHASE',
        chaseMaxDriftBps: 20,
      },
    },
    config,
    sleeves
  );
  assert.equal(cfgCheck.valid, true);
  assert.equal(cfgCheck.normalizedPayload?.mode, undefined);
  assert.equal(cfgCheck.normalizedPayload?.orderMode, 'POST_ONLY_CHASE');
  assert.equal(cfgCheck.diffPreview?.length, 2);

  // Reject out-of-bounds leverage
  const invalidLev = validateAndBuildProposalDiff(
    {
      agentRole: 'RISK_MANAGEMENT',
      actionType: 'UPDATE_CONFIG',
      title: 'Excessive leverage',
      rationale: 'Invalid test case.',
      expectedImpact: 'Should fail validation.',
      configPatch: { maxLeverage: 100 },
    },
    config,
    sleeves
  );
  assert.equal(invalidLev.valid, false);

  // Valid sleeve toggle
  const toggleOk = validateAndBuildProposalDiff(
    {
      agentRole: 'STRATEGY_VALIDATION',
      actionType: 'TOGGLE_SLEEVE',
      title: 'Pause SOL Keltner sleeve',
      rationale: 'High choppy ATR regime.',
      expectedImpact: 'Avoid whipsaw drawdown.',
      sleeveId: 'SOLUSDT_KELTNER',
      enabled: false,
    },
    config,
    sleeves
  );
  assert.equal(toggleOk.valid, true);
  assert.equal(toggleOk.diffPreview?.[0]?.after, 'Paused');

  // Reject unknown sleeve
  const toggleUnknown = validateAndBuildProposalDiff(
    {
      agentRole: 'STRATEGY_VALIDATION',
      actionType: 'TOGGLE_SLEEVE',
      title: 'Pause unknown sleeve',
      rationale: 'Should fail.',
      expectedImpact: 'None.',
      sleeveId: 'XRPUSDT_KELTNER',
      enabled: false,
    },
    config,
    sleeves
  );
  assert.equal(toggleUnknown.valid, false);

  // Valid rebalance
  const rebalOk = validateAndBuildProposalDiff(
    {
      agentRole: 'RISK_MANAGEMENT',
      actionType: 'REBALANCE_SLEEVES',
      title: 'Rebalance drifted sleeves',
      rationale: 'Restore equal weighting across sleeves.',
      expectedImpact: 'Balanced risk per coin.',
    },
    config,
    sleeves
  );
  assert.equal(rebalOk.valid, true);
});
