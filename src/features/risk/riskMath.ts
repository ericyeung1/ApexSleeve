import type {
  ExitReason,
  InstrumentInfo,
  PositionSide,
  SignalDirection,
} from '../../../shared/schemas/trading';

export interface StopAndTargetParams {
  side: PositionSide;
  entryPrice: number;
  atr14: number;
  slAtrMultiplier: number;
  slMinDistancePct: number;
  slMaxDistancePct: number;
  slDistanceOverride?: number | null;
  tpRMultiple: number | null;
  useTrailingAtrStop: boolean;
  trailingAtrMultiplier: number;
  tickSize: number;
}

export interface StopAndTargetResult {
  slDistance: number;
  stopLoss: number;
  takeProfit: number | null;
  trailingStopPrice: number | null;
}

export interface PositionSizingParams {
  sleeveEquity: number;
  entryPrice: number;
  slDistance: number;
  riskPerTradePct: number;
  maxLeverage: number;
  instrument: InstrumentInfo;
  isolatedMarginCapPct?: number | null;
  combinedPlannedSlCapPct?: number | null;
  totalAccountEquity?: number;
}

export interface PositionSizingResult {
  effectiveLeverage: number;
  notionalUsdt: number;
  marginUsdt: number;
  qty: number;
  rejectedReason: string | null;
}

export interface KillSwitchExecutionPorts {
  cancelAllOpenOrders: () => Promise<number>;
  closeAllOpenPositionsReduceOnly: () => Promise<number>;
  pauseAllSleeves: () => Promise<number>;
}

export interface KillSwitchReport {
  stepsExecuted: Array<'CANCEL_ORDERS' | 'CLOSE_POSITIONS' | 'PAUSE_SLEEVES'>;
  cancelledOrders: number;
  closedPositions: number;
  pausedSleeves: number;
}

function getStepDecimals(step: number): number {
  const s = step.toString();
  if (s.includes('e-')) {
    const [, exp] = s.split('e-');
    return Number(exp);
  }
  const dot = s.indexOf('.');
  return dot === -1 ? 0 : s.length - dot - 1;
}

/**
 * Rounds a price strictly to Bybit's `tickSize` without floating-point artifacts.
 */
export function roundToTickSize(price: number, tickSize: number): number {
  if (tickSize <= 0) {
    return price;
  }
  const decimals = getStepDecimals(tickSize);
  const rounded = Math.round(price / tickSize) * tickSize;
  return Number(rounded.toFixed(decimals));
}

/**
 * Floors an order quantity strictly to Bybit's `qtyStep` so position risk never exceeds budget.
 */
export function floorToQtyStep(qty: number, qtyStep: number): number {
  if (qtyStep <= 0) {
    return qty;
  }
  const decimals = getStepDecimals(qtyStep);
  const epsilon = 1e-12;
  const floored = Math.floor(qty / qtyStep + epsilon) * qtyStep;
  return Number(floored.toFixed(decimals));
}

/**
 * Computes clamped ATR stop-loss fractional distance:
 * sl_distance = clamp((slAtrMultiplier * ATR14) / entryPrice, minPct/100, maxPct/100)
 * Default bounds: 0.015 (1.5%) to 0.12 (12%).
 */
export function calculateStopLossDistance(
  entryPrice: number,
  atr14: number,
  slAtrMultiplier: number = 2.0,
  slMinDistancePct: number = 1.5,
  slMaxDistancePct: number = 12.0
): number {
  if (entryPrice <= 0 || atr14 <= 0) {
    return slMinDistancePct / 100;
  }
  const rawDistance = (slAtrMultiplier * atr14) / entryPrice;
  const minDist = slMinDistancePct / 100;
  const maxDist = slMaxDistancePct / 100;
  return Math.min(maxDist, Math.max(minDist, rawDistance));
}

/**
 * Computes mandatory exchange-native stop-loss and take-profit (or trailing ATR stop) prices.
 */
export function calculateStopsAndTargets(params: StopAndTargetParams): StopAndTargetResult {
  const slDistance =
    params.slDistanceOverride !== undefined &&
    params.slDistanceOverride !== null &&
    Number.isFinite(params.slDistanceOverride) &&
    params.slDistanceOverride > 0
      ? Math.min(
          params.slMaxDistancePct / 100,
          Math.max(params.slMinDistancePct / 100, params.slDistanceOverride)
        )
      : calculateStopLossDistance(
          params.entryPrice,
          params.atr14,
          params.slAtrMultiplier,
          params.slMinDistancePct,
          params.slMaxDistancePct
        );

  const rawSl =
    params.side === 'LONG'
      ? params.entryPrice * (1 - slDistance)
      : params.entryPrice * (1 + slDistance);
  const stopLoss = roundToTickSize(rawSl, params.tickSize);

  if (params.useTrailingAtrStop) {
    const trailOffset = params.trailingAtrMultiplier * params.atr14;
    const rawTrail =
      params.side === 'LONG' ? params.entryPrice - trailOffset : params.entryPrice + trailOffset;
    return {
      slDistance,
      stopLoss,
      takeProfit: null,
      trailingStopPrice: roundToTickSize(rawTrail, params.tickSize),
    };
  }

  if (params.tpRMultiple === null || params.tpRMultiple <= 0) {
    return {
      slDistance,
      stopLoss,
      takeProfit: null,
      trailingStopPrice: null,
    };
  }

  const tpDistance = params.tpRMultiple * slDistance;
  const rawTp =
    params.side === 'LONG'
      ? params.entryPrice * (1 + tpDistance)
      : params.entryPrice * (1 - tpDistance);

  return {
    slDistance,
    stopLoss,
    takeProfit: roundToTickSize(rawTp, params.tickSize),
    trailingStopPrice: null,
  };
}

/**
 * Updates trailing ATR stop monotonically in favor of the open position.
 */
export function updateTrailingAtrStop(
  side: PositionSide,
  currentPrice: number,
  atr14: number,
  trailingAtrMultiplier: number,
  currentTrailingStop: number,
  tickSize: number
): number {
  const candidate =
    side === 'LONG'
      ? currentPrice - trailingAtrMultiplier * atr14
      : currentPrice + trailingAtrMultiplier * atr14;
  const rounded = roundToTickSize(candidate, tickSize);
  if (side === 'LONG') {
    return Math.max(currentTrailingStop, rounded);
  }
  return Math.min(currentTrailingStop, rounded);
}

/**
 * Risk-based position sizing:
 * effective_leverage = min(max_leverage, risk_per_trade / sl_distance)
 * notional_usdt = sleeve_allocated_equity * effective_leverage
 * Floors qty strictly to Bybit's `qtyStep` and enforces `minOrderQty`.
 */
export function calculatePositionSize(params: PositionSizingParams): PositionSizingResult {
  if (params.sleeveEquity <= 0 || params.entryPrice <= 0 || params.slDistance <= 0) {
    return {
      effectiveLeverage: 0,
      notionalUsdt: 0,
      marginUsdt: 0,
      qty: 0,
      rejectedReason: 'Invalid equity, entry price, or SL distance',
    };
  }

  const effectiveRiskPct =
    params.combinedPlannedSlCapPct !== undefined &&
    params.combinedPlannedSlCapPct !== null &&
    params.combinedPlannedSlCapPct > 0
      ? Math.min(params.riskPerTradePct, params.combinedPlannedSlCapPct)
      : params.riskPerTradePct;

  const riskFraction = effectiveRiskPct / 100;
  const cappedMaxLev = Math.min(params.maxLeverage, params.instrument.maxLeverage);
  let effectiveLeverage = Math.min(cappedMaxLev, riskFraction / params.slDistance);

  let targetNotional = params.sleeveEquity * effectiveLeverage;

  // Enforce isolated margin hard-cap when configured by a custom strategy spec
  if (
    params.isolatedMarginCapPct !== undefined &&
    params.isolatedMarginCapPct !== null &&
    params.isolatedMarginCapPct > 0
  ) {
    const equityBasis =
      params.totalAccountEquity && params.totalAccountEquity > 0
        ? params.totalAccountEquity
        : params.sleeveEquity;
    const maxIsolatedMarginUsdt = equityBasis * (params.isolatedMarginCapPct / 100);
    const maxNotionalByIsolatedCap = maxIsolatedMarginUsdt * cappedMaxLev;
    if (targetNotional > maxNotionalByIsolatedCap) {
      targetNotional = maxNotionalByIsolatedCap;
      effectiveLeverage = targetNotional / params.sleeveEquity;
    }
  }

  const rawQty = targetNotional / params.entryPrice;
  const qty = floorToQtyStep(rawQty, params.instrument.qtyStep);

  if (qty < params.instrument.minOrderQty) {
    return {
      effectiveLeverage,
      notionalUsdt: 0,
      marginUsdt: 0,
      qty: 0,
      rejectedReason: `Rounded qty ${qty} is below Bybit minOrderQty ${params.instrument.minOrderQty}`,
    };
  }

  const actualNotional = qty * params.entryPrice;
  const actualLeverage = actualNotional / params.sleeveEquity;
  const marginUsdt = actualNotional / Math.max(1, actualLeverage);

  return {
    effectiveLeverage: Number(effectiveLeverage.toFixed(4)),
    notionalUsdt: Number(actualNotional.toFixed(2)),
    marginUsdt: Number(marginUsdt.toFixed(2)),
    qty,
    rejectedReason: null,
  };
}

/**
 * Determines whether a trade exit activates a directional re-entry lockout.
 * Lockout triggers on SL, TP, or Trailing Stop hits.
 */
export function shouldTriggerLockout(exitReason: ExitReason): boolean {
  return (
    exitReason === 'STOP_LOSS' ||
    exitReason === 'TAKE_PROFIT' ||
    exitReason === 'TRAILING_STOP'
  );
}

/**
 * Checks if a sleeve is currently locked out from opening in `requestedSide`,
 * and whether the current `rawSignal` clears the lockout.
 */
export function evaluateReEntryLockout(
  lockoutDirection: PositionSide | null,
  rawSignal: SignalDirection,
  requestedSide: PositionSide
): { blocked: boolean; nextLockoutDirection: PositionSide | null } {
  let activeLockout = lockoutDirection;
  if (activeLockout === 'LONG' && rawSignal <= 0) {
    activeLockout = null;
  } else if (activeLockout === 'SHORT' && rawSignal >= 0) {
    activeLockout = null;
  }

  const blocked = activeLockout !== null && activeLockout === requestedSide;
  return { blocked, nextLockoutDirection: activeLockout };
}

/**
 * Checks if daily equity drawdown breaches the circuit breaker threshold.
 */
export function checkDailyDrawdownBreaker(
  dayStartEquity: number,
  currentEquity: number,
  maxDailyDrawdownPct: number
): { tripped: boolean; drawdownPct: number } {
  if (dayStartEquity <= 0) {
    return { tripped: false, drawdownPct: 0 };
  }
  const changePct = ((currentEquity - dayStartEquity) / dayStartEquity) * 100;
  const drawdownPct = changePct < 0 ? Math.abs(changePct) : 0;
  return {
    tripped: drawdownPct >= maxDailyDrawdownPct,
    drawdownPct: Number(drawdownPct.toFixed(2)),
  };
}

/**
 * Checks if adding `additionalNotionalUsdt` would exceed the portfolio gross leverage cap.
 */
export function checkGrossLeverageCap(
  totalEquity: number,
  currentGrossNotional: number,
  additionalNotionalUsdt: number,
  maxGrossLeverageCap: number
): { allowed: boolean; projectedGrossLeverage: number } {
  if (totalEquity <= 0) {
    return { allowed: false, projectedGrossLeverage: 0 };
  }
  const projectedGrossLeverage = (currentGrossNotional + additionalNotionalUsdt) / totalEquity;
  return {
    allowed: projectedGrossLeverage <= maxGrossLeverageCap + 1e-9,
    projectedGrossLeverage: Number(projectedGrossLeverage.toFixed(4)),
  };
}

/**
 * Executes the Global Emergency Kill Switch in strict deterministic safety order:
 * 1. Cancel all open orders
 * 2. Close all open positions via reduceOnly market orders
 * 3. Pause all sleeves
 */
export async function executeKillSwitchSequence(
  ports: KillSwitchExecutionPorts
): Promise<KillSwitchReport> {
  const stepsExecuted: Array<'CANCEL_ORDERS' | 'CLOSE_POSITIONS' | 'PAUSE_SLEEVES'> = [];

  const cancelledOrders = await ports.cancelAllOpenOrders();
  stepsExecuted.push('CANCEL_ORDERS');

  const closedPositions = await ports.closeAllOpenPositionsReduceOnly();
  stepsExecuted.push('CLOSE_POSITIONS');

  const pausedSleeves = await ports.pauseAllSleeves();
  stepsExecuted.push('PAUSE_SLEEVES');

  return {
    stepsExecuted,
    cancelledOrders,
    closedPositions,
    pausedSleeves,
  };
}
