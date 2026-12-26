import test from 'node:test';
import assert from 'node:assert/strict';
import type { InstrumentInfo } from '../../../shared/schemas/trading';
import {
  calculatePositionSize,
  calculateStopLossDistance,
  calculateStopsAndTargets,
  checkDailyDrawdownBreaker,
  checkGrossLeverageCap,
  computeSpotCollateralRebalance,
  evaluateReEntryLockout,
  executeKillSwitchSequence,
  floorToQtyStep,
  isSpotRebalanceDue,
  roundToTickSize,
  shouldTriggerLockout,
  updateTrailingAtrStop,
} from './riskMath';

const BTC_INSTRUMENT: InstrumentInfo = {
  symbol: 'BTCUSDT',
  qtyStep: 0.001,
  minOrderQty: 0.001,
  tickSize: 0.1,
  maxLeverage: 50,
};

const DOGE_INSTRUMENT: InstrumentInfo = {
  symbol: 'DOGEUSDT',
  qtyStep: 1,
  minOrderQty: 10,
  tickSize: 0.00001,
  maxLeverage: 25,
};

test('calculateStopLossDistance clamps strictly to [1.5%, 12%] bounds', () => {
  // Very low volatility: (2 * 50) / 100000 = 0.001 -> clamped to 0.015
  assert.equal(calculateStopLossDistance(100000, 50, 2.0, 1.5, 12.0), 0.015);

  // Normal volatility: (2 * 1500) / 100000 = 0.03 -> 0.03
  assert.equal(calculateStopLossDistance(100000, 1500, 2.0, 1.5, 12.0), 0.03);

  // Extreme volatility: (2 * 9000) / 100000 = 0.18 -> clamped to 0.12
  assert.equal(calculateStopLossDistance(100000, 9000, 2.0, 1.5, 12.0), 0.12);
});

test('calculateStopsAndTargets computes exact 3.0R fixed TP and optional 2.5x Trailing ATR stop', () => {
  // Fixed 3R Long
  const fixedLong = calculateStopsAndTargets({
    side: 'LONG',
    entryPrice: 50000,
    atr14: 1000, // 2*1000 / 50000 = 0.04 (4%)
    slAtrMultiplier: 2.0,
    slMinDistancePct: 1.5,
    slMaxDistancePct: 12.0,
    tpRMultiple: 3.0,
    useTrailingAtrStop: false,
    trailingAtrMultiplier: 2.5,
    tickSize: 0.1,
  });
  assert.equal(fixedLong.slDistance, 0.04);
  assert.equal(fixedLong.stopLoss, 48000); // 50000 * (1 - 0.04)
  assert.equal(fixedLong.takeProfit, 56000); // 50000 * (1 + 3 * 0.04)
  assert.equal(fixedLong.trailingStopPrice, null);

  // Fixed 3R Short
  const fixedShort = calculateStopsAndTargets({
    side: 'SHORT',
    entryPrice: 50000,
    atr14: 1000,
    slAtrMultiplier: 2.0,
    slMinDistancePct: 1.5,
    slMaxDistancePct: 12.0,
    tpRMultiple: 3.0,
    useTrailingAtrStop: false,
    trailingAtrMultiplier: 2.5,
    tickSize: 0.1,
  });
  assert.equal(fixedShort.stopLoss, 52000);
  assert.equal(fixedShort.takeProfit, 44000);

  // Trailing 2.5x ATR mode (no fixed TP)
  const trailing = calculateStopsAndTargets({
    side: 'LONG',
    entryPrice: 50000,
    atr14: 1000,
    slAtrMultiplier: 2.0,
    slMinDistancePct: 1.5,
    slMaxDistancePct: 12.0,
    tpRMultiple: 3.0,
    useTrailingAtrStop: true,
    trailingAtrMultiplier: 2.5,
    tickSize: 0.1,
  });
  assert.equal(trailing.takeProfit, null);
  assert.equal(trailing.trailingStopPrice, 47500);

  // Trailing stop ratchets up only, never moves down for LONG
  assert.equal(updateTrailingAtrStop('LONG', 54000, 1000, 2.5, 47500, 0.1), 51500);
  assert.equal(updateTrailingAtrStop('LONG', 51000, 1000, 2.5, 51500, 0.1), 51500);
});

test('calculatePositionSize enforces effective_leverage formula and Bybit qtyStep/minOrderQty/tickSize rounding', () => {
  assert.equal(roundToTickSize(0.142857, 0.00001), 0.14286);
  assert.equal(floorToQtyStep(0.12399, 0.001), 0.123);

  // Balanced preset: risk=6%, maxLev=5x, slDistance=0.03 -> effLev = min(5, 0.06/0.03) = 2x
  const sized = calculatePositionSize({
    sleeveEquity: 3125,
    entryPrice: 60000,
    slDistance: 0.03,
    riskPerTradePct: 6,
    maxLeverage: 5,
    instrument: BTC_INSTRUMENT,
  });
  assert.equal(sized.rejectedReason, null);
  assert.equal(sized.effectiveLeverage, 2);
  // notional = 6250 -> rawQty = 0.1041666 -> floored to 0.001 => 0.104
  assert.equal(sized.qty, 0.104);

  // Cap at maxLeverage when SL distance is tight (1.5%): 0.10 / 0.015 = 6.66x -> capped at 5x
  const capped = calculatePositionSize({
    sleeveEquity: 3125,
    entryPrice: 60000,
    slDistance: 0.015,
    riskPerTradePct: 10,
    maxLeverage: 5,
    instrument: BTC_INSTRUMENT,
  });
  assert.equal(capped.effectiveLeverage, 5);

  // Reject below minOrderQty
  const tooSmall = calculatePositionSize({
    sleeveEquity: 1,
    entryPrice: 0.25,
    slDistance: 0.05,
    riskPerTradePct: 6,
    maxLeverage: 5,
    instrument: DOGE_INSTRUMENT,
  });
  assert.equal(tooSmall.qty, 0);
  assert.ok(tooSmall.rejectedReason !== null);
});

test('re-entry lockout blocks same direction after SL/TP until raw signal resets to 0 or flips sign', () => {
  assert.equal(shouldTriggerLockout('STOP_LOSS'), true);
  assert.equal(shouldTriggerLockout('TAKE_PROFIT'), true);
  assert.equal(shouldTriggerLockout('SIGNAL_EXIT'), false);

  // Locked out LONG while rawSignal stays +1 -> blocked
  const stillLocked = evaluateReEntryLockout('LONG', 1, 'LONG');
  assert.equal(stillLocked.blocked, true);
  assert.equal(stillLocked.nextLockoutDirection, 'LONG');

  // Raw signal resets to 0 -> lockout clears
  const resetToZero = evaluateReEntryLockout('LONG', 0, 'LONG');
  assert.equal(resetToZero.blocked, false);
  assert.equal(resetToZero.nextLockoutDirection, null);

  // Raw signal flips to -1 -> lockout clears and SHORT is allowed
  const flipped = evaluateReEntryLockout('LONG', -1, 'SHORT');
  assert.equal(flipped.blocked, false);
  assert.equal(flipped.nextLockoutDirection, null);
});

test('circuit breakers and kill-switch execute in strict safety order', async () => {
  // Daily drawdown breaker
  assert.equal(checkDailyDrawdownBreaker(25000, 22400, 10).tripped, true);
  assert.equal(checkDailyDrawdownBreaker(25000, 23000, 10).tripped, false);

  // Gross leverage cap
  assert.equal(checkGrossLeverageCap(25000, 100000, 30000, 5).allowed, false);
  assert.equal(checkGrossLeverageCap(25000, 100000, 20000, 5).allowed, true);

  // Kill-switch sequence order: 1. cancel orders -> 2. close positions reduceOnly -> 3. pause sleeves
  const callOrder: string[] = [];
  const report = await executeKillSwitchSequence({
    cancelAllOpenOrders: async () => {
      callOrder.push('cancel');
      return 3;
    },
    closeAllOpenPositionsReduceOnly: async () => {
      callOrder.push('close');
      return 2;
    },
    pauseAllSleeves: async () => {
      callOrder.push('pause');
      return 8;
    },
  });

  assert.deepEqual(callOrder, ['cancel', 'close', 'pause']);
  assert.deepEqual(report.stepsExecuted, ['CANCEL_ORDERS', 'CLOSE_POSITIONS', 'PAUSE_SLEEVES']);
  assert.equal(report.cancelledOrders, 3);
  assert.equal(report.closedPositions, 2);
  assert.equal(report.pausedSleeves, 8);
});

test('FIXED_NOTIONAL_PCT sizes strictly from totalAccountEquity independent of sleeveEquity', () => {
  // Total equity = $100,000, sleeveEquity = $10,000 (1/10th), slotNotionalPct = 10%
  // Must size $10,000 notional (10% of $100k), NOT $1,000 (10% of $10k sleeve)
  const sized = calculatePositionSize({
    sleeveEquity: 10000,
    totalAccountEquity: 100000,
    entryPrice: 50000,
    slDistance: 0.2,
    riskPerTradePct: 2,
    maxLeverage: 5,
    sizingMode: 'FIXED_NOTIONAL_PCT',
    slotNotionalPct: 10,
    instrument: BTC_INSTRUMENT,
  });

  assert.equal(sized.rejectedReason, null);
  assert.equal(sized.qty, 0.2); // $10,000 / $50,000 = 0.2 BTC
  assert.equal(sized.notionalUsdt, 10000);
  assert.equal(sized.effectiveLeverage, 0.1);
});

test('computeSpotCollateralRebalance buys Spot BTC on positive USDT profit and sells BTC to clear negative USDT debt', () => {
  // Positive USDT profit -> BUY_BTC (with 0 bps fee for exact arithmetic check)
  const buyRes = computeSpotCollateralRebalance({
    spotBtcQty: 1.0,
    btcPrice: 50000,
    usdtCashBalance: 5000,
    targetWeight: 1.0,
    spotFeeBps: 0,
    minTradeUsdt: 25,
    qtyStep: 0.0001,
  });
  assert.equal(buyRes.action, 'BUY_BTC');
  assert.equal(buyRes.tradeBtcQty, 0.1);
  assert.equal(buyRes.tradeNotionalUsdt, 5000);
  assert.equal(buyRes.newSpotBtcQty, 1.1);
  assert.equal(buyRes.newUsdtCashBalance, 0);
  assert.equal(buyRes.totalEquityUsdt, 55000);

  // Negative USDT debt -> SELL_BTC to clear negative USDT balance
  const sellRes = computeSpotCollateralRebalance({
    spotBtcQty: 1.0,
    btcPrice: 50000,
    usdtCashBalance: -5000,
    targetWeight: 1.0,
    spotFeeBps: 0,
    minTradeUsdt: 25,
    qtyStep: 0.0001,
  });
  assert.equal(sellRes.action, 'SELL_BTC');
  assert.equal(sellRes.tradeBtcQty, 0.1);
  assert.equal(sellRes.tradeNotionalUsdt, 5000);
  assert.equal(sellRes.newSpotBtcQty, 0.9);
  assert.equal(sellRes.newUsdtCashBalance, 0);
  assert.equal(sellRes.totalEquityUsdt, 45000);

  // Small dust below minTradeUsdt -> HOLD
  const holdRes = computeSpotCollateralRebalance({
    spotBtcQty: 1.0,
    btcPrice: 50000,
    usdtCashBalance: 10,
    targetWeight: 1.0,
    spotFeeBps: 10,
    minTradeUsdt: 25,
  });
  assert.equal(holdRes.action, 'HOLD');
  assert.equal(holdRes.tradeBtcQty, 0);
});

test('isSpotRebalanceDue detects UTC monthly and quarterly boundaries and ignores NONE', () => {
  const jan31 = Date.UTC(2025, 0, 31, 0, 0, 0);
  const feb01 = Date.UTC(2025, 1, 1, 0, 0, 0);
  const mar31 = Date.UTC(2025, 2, 31, 0, 0, 0);
  const apr01 = Date.UTC(2025, 3, 1, 0, 0, 0);

  assert.equal(isSpotRebalanceDue(jan31, feb01, 'MONTHLY'), true);
  assert.equal(isSpotRebalanceDue(jan31, feb01, 'QUARTERLY'), false);
  assert.equal(isSpotRebalanceDue(mar31, apr01, 'QUARTERLY'), true);
  assert.equal(isSpotRebalanceDue(mar31, apr01, 'NONE'), false);
});

