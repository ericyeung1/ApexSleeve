import assert from 'node:assert/strict';
import test from 'node:test';
import type { Position } from '../../../shared/schemas/trading';
import {
  allocateFundingAcrossSleeves,
  applyOrderFillUpdate,
  buildPartialTpslPayload,
  classifyPrivateExecution,
  computeNetSymbolExposure,
  evaluatePostOnlyTimeout,
  planNetSymbolExecution,
  planOrphanExchangeSweep,
} from './liveExecutionMath';

function makePosition(overrides: Partial<Position> = {}): Position {
  return {
    id: 'pos-1',
    sleeveId: 'ETHUSDT_KELTNER',
    symbol: 'ETHUSDT',
    engine: 'KELTNER_BREAKOUT',
    side: 'LONG',
    qty: 1.5,
    entryPrice: 3200,
    markPrice: 3250,
    stopLoss: 3050,
    takeProfit: 3650,
    trailingStopPrice: null,
    leverage: 3,
    notionalUsdt: 4800,
    marginUsdt: 1600,
    unrealizedPnl: 75,
    unrealizedPnlPct: 4.69,
    slDistancePct: 4.69,
    exchangeOrderId: 'ord-1',
    openedAt: Date.now(),
    ...overrides,
  };
}

test('planNetSymbolExecution stacks same-direction sibling sleeves with Partial TP/SL', () => {
  const plan = planNetSymbolExecution({
    existingSymbolPositions: [{ sleeveId: 'ETHUSDT_KELTNER', side: 'LONG', qty: 1.5 }],
    targetSleeveId: 'ETHUSDT_SUPERTREND',
    intent: 'OPEN',
    side: 'LONG',
    qty: 1.0,
    qtyStep: 0.01,
  });

  assert.equal(plan.action, 'PLACE_ORDER');
  assert.equal(plan.bybitSide, 'Buy');
  assert.equal(plan.orderQty, 1.0);
  assert.equal(plan.reduceOnly, false);
  assert.equal(plan.attachPartialTpsl, true);
  assert.equal(plan.netBefore, 1.5);
  assert.equal(plan.netAfter, 2.5);
});

test('planNetSymbolExecution nets opposing sleeves safely via reduceOnly when shrinking net exposure', () => {
  const plan = planNetSymbolExecution({
    existingSymbolPositions: [{ sleeveId: 'ETHUSDT_KELTNER', side: 'LONG', qty: 2.0 }],
    targetSleeveId: 'ETHUSDT_SUPERTREND',
    intent: 'OPEN',
    side: 'SHORT',
    qty: 1.2,
    qtyStep: 0.01,
  });

  assert.equal(plan.action, 'PLACE_ORDER');
  assert.equal(plan.bybitSide, 'Sell');
  assert.equal(plan.orderQty, 1.2);
  assert.equal(plan.reduceOnly, true);
  assert.equal(plan.attachPartialTpsl, false);
  assert.equal(plan.needsNetStopResync, true);
  assert.equal(plan.netBefore, 2.0);
  assert.equal(plan.netAfter, 0.8);
});

test('planNetSymbolExecution flips net exposure without reduceOnly when opposing sleeve exceeds existing leg', () => {
  const plan = planNetSymbolExecution({
    existingSymbolPositions: [{ sleeveId: 'BTCUSDT_KELTNER', side: 'LONG', qty: 0.05 }],
    targetSleeveId: 'BTCUSDT_SUPERTREND',
    intent: 'OPEN',
    side: 'SHORT',
    qty: 0.12,
    qtyStep: 0.001,
  });

  assert.equal(plan.action, 'PLACE_ORDER');
  assert.equal(plan.bybitSide, 'Sell');
  assert.equal(plan.orderQty, 0.12);
  assert.equal(plan.reduceOnly, false);
  assert.equal(plan.attachPartialTpsl, false);
  assert.equal(plan.needsNetStopResync, true);
  assert.equal(plan.netAfter, -0.07);
});

test('buildPartialTpslPayload sets tpslMode Partial with matching slSize and tpSize', () => {
  const fullBracket = buildPartialTpslPayload({
    qty: 0.25,
    stopLoss: 91000,
    takeProfit: 103000,
  });
  assert.equal(fullBracket.tpslMode, 'Partial');
  assert.equal(fullBracket.slSize, '0.25');
  assert.equal(fullBracket.tpSize, '0.25');
  assert.equal(fullBracket.slOrderType, 'Market');
  assert.equal(fullBracket.tpOrderType, 'Market');

  const trailingOnly = buildPartialTpslPayload({
    qty: 0.25,
    stopLoss: 91000,
    takeProfit: null,
  });
  assert.equal(trailingOnly.tpslMode, 'Partial');
  assert.equal(trailingOnly.slSize, '0.25');
  assert.equal(trailingOnly.takeProfit, undefined);
  assert.equal(trailingOnly.tpSize, undefined);
});

test('applyOrderFillUpdate accumulates partial fills with weighted average price and timeout fallback', () => {
  const s0 = {
    qty: 2.0,
    filledQty: 0,
    remainingQty: 2.0,
    avgFillPrice: null,
    status: 'PENDING' as const,
  };

  const s1 = applyOrderFillUpdate(s0, 0.5, 3200, 0.01);
  assert.equal(s1.status, 'PARTIALLY_FILLED');
  assert.equal(s1.filledQty, 0.5);
  assert.equal(s1.remainingQty, 1.5);
  assert.equal(s1.avgFillPrice, 3200);

  const timeoutFallback = evaluatePostOnlyTimeout({
    status: s1.status,
    remainingQty: s1.remainingQty,
    minOrderQty: 0.01,
    qtyStep: 0.01,
    fallbackPolicy: 'MARKET',
  });
  assert.equal(timeoutFallback.action, 'CANCEL_AND_MARKET_FALLBACK');
  assert.equal(timeoutFallback.fallbackQty, 1.5);

  const s2 = applyOrderFillUpdate(s1, 1.5, 3210, 0.01);
  assert.equal(s2.status, 'FILLED');
  assert.equal(s2.filledQty, 2.0);
  assert.equal(s2.remainingQty, 0);
  assert.equal(s2.avgFillPrice, 3207.5);
});

test('classifyPrivateExecution distinguishes Funding, StopLoss, TakeProfit, TrailingStop, and Trade', () => {
  assert.deepEqual(classifyPrivateExecution({ execType: 'Funding' }), {
    kind: 'FUNDING',
    exitReason: null,
  });
  assert.deepEqual(
    classifyPrivateExecution({ execType: 'Trade', stopOrderType: 'PartialStopLoss' }),
    { kind: 'STOP_TRIGGER', exitReason: 'STOP_LOSS' }
  );
  assert.deepEqual(
    classifyPrivateExecution({ execType: 'Trade', stopOrderType: 'TakeProfit' }),
    { kind: 'STOP_TRIGGER', exitReason: 'TAKE_PROFIT' }
  );
  assert.deepEqual(
    classifyPrivateExecution({ execType: 'Trade', stopOrderType: 'TrailingStop' }),
    { kind: 'STOP_TRIGGER', exitReason: 'TRAILING_STOP' }
  );
  assert.deepEqual(classifyPrivateExecution({ execType: 'Trade', stopOrderType: '' }), {
    kind: 'TRADE',
    exitReason: null,
  });
});

test('allocateFundingAcrossSleeves splits funding fees proportionally without rounding drift', () => {
  const shares = allocateFundingAcrossSleeves(
    [
      { sleeveId: 'ETHUSDT_KELTNER', qty: 1.5 },
      { sleeveId: 'ETHUSDT_SUPERTREND', qty: 0.5 },
    ],
    -4.0
  );
  assert.equal(shares.length, 2);
  assert.equal(shares[0].feeUsdt, -3.0);
  assert.equal(shares[1].feeUsdt, -1.0);
  assert.equal(Number((shares[0].feeUsdt + shares[1].feeUsdt).toFixed(4)), -4.0);
});

test('computeNetSymbolExposure flags SYNCED, DRIFT_DETECTED, and MISSING_STOP accurately', () => {
  const virtuals = [
    makePosition({ sleeveId: 'ETHUSDT_KELTNER', side: 'LONG', qty: 1.5 }),
    makePosition({ sleeveId: 'ETHUSDT_SUPERTREND', engine: 'SUPERTREND_EMA200', side: 'LONG', qty: 0.5 }),
  ];

  const synced = computeNetSymbolExposure({
    symbol: 'ETHUSDT',
    mode: 'TESTNET',
    qtyStep: 0.01,
    virtualPositions: virtuals,
    exchangePosition: {
      symbol: 'ETHUSDT',
      side: 'Buy',
      size: 2.0,
      avgPrice: 3205,
      stopLoss: 3050,
      takeProfit: 3650,
      conditionalStopCount: 2,
    },
  });
  assert.equal(synced.status, 'SYNCED');
  assert.equal(synced.driftQty, 0);

  const missingStop = computeNetSymbolExposure({
    symbol: 'ETHUSDT',
    mode: 'MAINNET',
    qtyStep: 0.01,
    virtualPositions: virtuals,
    exchangePosition: {
      symbol: 'ETHUSDT',
      side: 'Buy',
      size: 2.0,
      avgPrice: 3205,
      stopLoss: null,
      takeProfit: null,
      conditionalStopCount: 0,
    },
  });
  assert.equal(missingStop.status, 'MISSING_STOP');

  const drifted = computeNetSymbolExposure({
    symbol: 'ETHUSDT',
    mode: 'MAINNET',
    qtyStep: 0.01,
    virtualPositions: virtuals,
    exchangePosition: {
      symbol: 'ETHUSDT',
      side: 'Buy',
      size: 1.25,
      avgPrice: 3205,
      stopLoss: 3050,
      takeProfit: null,
      conditionalStopCount: 1,
    },
  });
  assert.equal(drifted.status, 'DRIFT_DETECTED');
  assert.equal(drifted.driftQty, 0.75);
});

test('planOrphanExchangeSweep generates reduceOnly closing orders for unmapped live exchange positions', () => {
  const sweep = planOrphanExchangeSweep([
    { symbol: 'BTCUSDT', side: 'Buy', size: 0.05, avgPrice: 92000, stopLoss: null, takeProfit: null },
    { symbol: 'SOLUSDT', side: 'Sell', size: 12, avgPrice: 210, stopLoss: null, takeProfit: null },
    { symbol: 'ETHUSDT', side: 'None', size: 0, avgPrice: 0, stopLoss: null, takeProfit: null },
  ]);

  assert.deepEqual(sweep, [
    { symbol: 'BTCUSDT', bybitSide: 'Sell', qty: 0.05 },
    { symbol: 'SOLUSDT', bybitSide: 'Buy', qty: 12 },
  ]);
});
