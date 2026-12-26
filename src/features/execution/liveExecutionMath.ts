import type {
  ExitReason,
  NetExposureStatus,
  NetSymbolExposure,
  OrderStatus,
  Position,
  PositionSide,
  TradingMode,
  TradingSymbol,
} from '../../../shared/schemas/trading';
import { floorToQtyStep } from '../risk/riskMath';

export interface NetExecutionPlan {
  action: 'PLACE_ORDER' | 'NO_OP';
  bybitSide: 'Buy' | 'Sell' | null;
  orderQty: number;
  reduceOnly: boolean;
  attachPartialTpsl: boolean;
  needsNetStopResync: boolean;
  netBefore: number;
  netAfter: number;
  reason: string;
}

export interface PartialTpslFields {
  tpslMode: 'Partial';
  stopLoss: string;
  slOrderType: 'Market';
  slSize: string;
  takeProfit?: string;
  tpOrderType?: 'Market';
  tpSize?: string;
}

export interface OrderFillState {
  qty: number;
  filledQty: number;
  remainingQty: number;
  avgFillPrice: number | null;
  status: OrderStatus;
}

export interface PostOnlyTimeoutDecision {
  action: 'NONE' | 'CANCEL_AND_MARKET_FALLBACK' | 'CANCEL_ONLY';
  fallbackQty: number;
}

export type ClassifiedExecutionKind = 'FUNDING' | 'TRADE' | 'STOP_TRIGGER';

export interface ClassifiedPrivateExecution {
  kind: ClassifiedExecutionKind;
  exitReason: ExitReason | null;
}

export interface ExchangePositionLite {
  symbol: TradingSymbol;
  side: 'Buy' | 'Sell' | 'None';
  size: number;
  avgPrice: number;
  stopLoss: number | null;
  takeProfit: number | null;
  conditionalStopCount?: number;
}

export interface OrphanSweepOrder {
  symbol: TradingSymbol;
  bybitSide: 'Buy' | 'Sell';
  qty: number;
}

function signedQty(side: PositionSide, qty: number): number {
  return side === 'LONG' ? qty : -qty;
}

function roundQty(value: number, qtyStep: number): number {
  if (qtyStep <= 0) return value;
  const s = qtyStep.toString();
  const decimals = s.includes('e-')
    ? Number(s.split('e-')[1])
    : s.includes('.')
      ? s.length - s.indexOf('.') - 1
      : 0;
  return Number(value.toFixed(Math.min(8, decimals + 2)));
}

/**
 * Plans the exact Bybit One-Way Linear Perpetual delta order for a virtual sleeve open or close
 * so multiple sleeves sharing a symbol (e.g., Engine A + Engine B on ETHUSDT) safely stack with
 * Partial TP/SL or net against opposing legs without cancelling sibling stops.
 */
export function planNetSymbolExecution(params: {
  existingSymbolPositions: readonly Pick<Position, 'sleeveId' | 'side' | 'qty'>[];
  targetSleeveId: string;
  intent: 'OPEN' | 'CLOSE';
  side: PositionSide;
  qty: number;
  qtyStep: number;
}): NetExecutionPlan {
  const { existingSymbolPositions, targetSleeveId, intent, side, qty, qtyStep } = params;
  const netBeforeRaw = existingSymbolPositions.reduce(
    (sum, p) => sum + signedQty(p.side, p.qty),
    0
  );

  const deltaSigned =
    intent === 'OPEN' ? signedQty(side, qty) : -signedQty(side, qty);
  const netAfterRaw = netBeforeRaw + deltaSigned;

  const netBefore = roundQty(netBeforeRaw, qtyStep);
  const netAfter = roundQty(netAfterRaw, qtyStep);
  const absDelta = floorToQtyStep(Math.abs(deltaSigned), qtyStep);

  if (absDelta <= 0) {
    return {
      action: 'NO_OP',
      bybitSide: null,
      orderQty: 0,
      reduceOnly: false,
      attachPartialTpsl: false,
      needsNetStopResync: false,
      netBefore,
      netAfter,
      reason: 'Rounded delta quantity is zero',
    };
  }

  const bybitSide: 'Buy' | 'Sell' = deltaSigned > 0 ? 'Buy' : 'Sell';

  // Determine whether this order purely reduces existing exchange exposure without flipping sign
  const sameDirectionAsNetBefore =
    netBefore !== 0 && Math.sign(deltaSigned) === Math.sign(netBefore);
  const crossesZero =
    netBefore !== 0 &&
    netAfter !== 0 &&
    Math.sign(netBefore) !== Math.sign(netAfter);
  const purelyReduces =
    netBefore !== 0 &&
    !sameDirectionAsNetBefore &&
    !crossesZero &&
    Math.abs(deltaSigned) <= Math.abs(netBefore) + 1e-12;

  const hasSiblingSleeve = existingSymbolPositions.some(
    (p) => p.sleeveId !== targetSleeveId
  );

  if (intent === 'CLOSE') {
    // If closing a virtual sleeve while an opposing virtual sleeve was already netting it on exchange,
    // closing it might actually increase exchange net exposure (when netBefore had opposite sign).
    return {
      action: 'PLACE_ORDER',
      bybitSide,
      orderQty: absDelta,
      reduceOnly: purelyReduces,
      attachPartialTpsl: false,
      needsNetStopResync: hasSiblingSleeve,
      netBefore,
      netAfter,
      reason: purelyReduces
        ? `Reduce net ${bybitSide === 'Sell' ? 'LONG' : 'SHORT'} exposure by ${absDelta}`
        : `Rebalance net exposure by ${bybitSide} ${absDelta} after virtual sleeve close`,
    };
  }

  // intent === 'OPEN'
  const expandingSameDirection = netBefore === 0 || sameDirectionAsNetBefore;
  return {
    action: 'PLACE_ORDER',
    bybitSide,
    orderQty: absDelta,
    reduceOnly: purelyReduces,
    attachPartialTpsl: expandingSameDirection,
    needsNetStopResync: !expandingSameDirection || hasSiblingSleeve,
    netBefore,
    netAfter,
    reason: expandingSameDirection
      ? `Open/stack ${side} ${absDelta} with Partial TP/SL`
      : purelyReduces
        ? `Opposing sleeve nets down exchange position via reduceOnly ${bybitSide} ${absDelta}`
        : `Opposing sleeve flips net symbol exposure via ${bybitSide} ${absDelta}`,
  };
}

/**
 * Builds Bybit V5 Partial TP/SL bracket fields so each sleeve attaches its own stop-loss
 * and take-profit sized strictly to its own quantity (`slSize` / `tpSize`).
 */
export function buildPartialTpslPayload(params: {
  qty: number;
  stopLoss: number;
  takeProfit: number | null;
}): PartialTpslFields {
  const sizeStr = String(params.qty);
  const payload: PartialTpslFields = {
    tpslMode: 'Partial',
    stopLoss: String(params.stopLoss),
    slOrderType: 'Market',
    slSize: sizeStr,
  };
  if (params.takeProfit !== null && params.takeProfit > 0) {
    payload.takeProfit = String(params.takeProfit);
    payload.tpOrderType = 'Market';
    payload.tpSize = sizeStr;
  }
  return payload;
}

/**
 * Applies an incremental fill to an order's lifecycle state, calculating exact weighted-average
 * fill price and transitioning PENDING -> PARTIALLY_FILLED -> FILLED.
 */
export function applyOrderFillUpdate(
  current: OrderFillState,
  fillQty: number,
  fillPrice: number,
  qtyStep: number
): OrderFillState {
  if (fillQty <= 0 || fillPrice <= 0) {
    return current;
  }

  const prevNotional = (current.avgFillPrice ?? 0) * current.filledQty;
  const nextFilledRaw = Math.min(current.qty, current.filledQty + fillQty);
  const nextFilled = roundQty(nextFilledRaw, qtyStep);
  const nextRemaining = Math.max(0, roundQty(current.qty - nextFilled, qtyStep));
  const weightedAvg =
    nextFilled > 0
      ? Number(((prevNotional + fillQty * fillPrice) / (current.filledQty + fillQty)).toFixed(6))
      : fillPrice;

  const isComplete = nextRemaining <= qtyStep * 0.5 || nextFilled >= current.qty - 1e-12;
  const nextStatus: OrderStatus = isComplete ? 'FILLED' : 'PARTIALLY_FILLED';

  return {
    qty: current.qty,
    filledQty: isComplete ? current.qty : nextFilled,
    remainingQty: isComplete ? 0 : nextRemaining,
    avgFillPrice: weightedAvg,
    status: nextStatus,
  };
}

/**
 * Evaluates what to do when a Post-Only Limit order reaches its configured timeout.
 */
export function evaluatePostOnlyTimeout(params: {
  status: OrderStatus;
  remainingQty: number;
  minOrderQty: number;
  qtyStep: number;
  fallbackPolicy: 'MARKET' | 'CANCEL';
}): PostOnlyTimeoutDecision {
  if (
    params.status === 'FILLED' ||
    params.status === 'CANCELLED' ||
    params.status === 'REJECTED' ||
    params.status === 'FALLBACK_MARKET'
  ) {
    return { action: 'NONE', fallbackQty: 0 };
  }

  const flooredRemaining = floorToQtyStep(params.remainingQty, params.qtyStep);
  if (flooredRemaining < params.minOrderQty) {
    return { action: 'CANCEL_ONLY', fallbackQty: 0 };
  }

  if (params.fallbackPolicy === 'MARKET') {
    return {
      action: 'CANCEL_AND_MARKET_FALLBACK',
      fallbackQty: flooredRemaining,
    };
  }

  return { action: 'CANCEL_ONLY', fallbackQty: 0 };
}

/**
 * Classifies a Bybit V5 Private WS `execution` message into FUNDING, STOP_TRIGGER, or TRADE.
 */
export function classifyPrivateExecution(params: {
  execType: string;
  stopOrderType?: string;
}): ClassifiedPrivateExecution {
  const execType = params.execType.trim();
  const stopType = (params.stopOrderType ?? '').trim();

  if (execType === 'Funding') {
    return { kind: 'FUNDING', exitReason: null };
  }

  if (execType === 'Adl' || execType === 'BustTrade') {
    return { kind: 'STOP_TRIGGER', exitReason: 'RECONCILE' };
  }

  if (stopType === 'StopLoss' || stopType === 'PartialStopLoss') {
    return { kind: 'STOP_TRIGGER', exitReason: 'STOP_LOSS' };
  }
  if (stopType === 'TakeProfit' || stopType === 'PartialTakeProfit') {
    return { kind: 'STOP_TRIGGER', exitReason: 'TAKE_PROFIT' };
  }
  if (stopType === 'TrailingStop' || stopType === 'TrailingProfit') {
    return { kind: 'STOP_TRIGGER', exitReason: 'TRAILING_STOP' };
  }

  return { kind: 'TRADE', exitReason: null };
}

/**
 * Proportionally allocates a perpetual funding settlement across open virtual sleeves
 * sharing a symbol, preserving the exact total USDT fee with deterministic remainder rounding.
 */
export function allocateFundingAcrossSleeves(
  openSymbolPositions: readonly Pick<Position, 'sleeveId' | 'qty'>[],
  totalFeeUsdt: number
): Array<{ sleeveId: string; feeUsdt: number }> {
  if (openSymbolPositions.length === 0 || totalFeeUsdt === 0) {
    return [];
  }

  const totalQty = openSymbolPositions.reduce((sum, p) => sum + p.qty, 0);
  if (totalQty <= 0) {
    return [];
  }

  const allocations: Array<{ sleeveId: string; feeUsdt: number }> = [];
  let running = 0;

  for (let i = 0; i < openSymbolPositions.length; i += 1) {
    const pos = openSymbolPositions[i];
    if (i === openSymbolPositions.length - 1) {
      allocations.push({
        sleeveId: pos.sleeveId,
        feeUsdt: Number((totalFeeUsdt - running).toFixed(4)),
      });
    } else {
      const share = Number(((pos.qty / totalQty) * totalFeeUsdt).toFixed(4));
      running = Number((running + share).toFixed(4));
      allocations.push({ sleeveId: pos.sleeveId, feeUsdt: share });
    }
  }

  return allocations;
}

/**
 * Computes net virtual exposure vs. live Bybit exchange position for a symbol and detects
 * size drift or missing exchange-native stop-loss protection.
 */
export function computeNetSymbolExposure(params: {
  symbol: TradingSymbol;
  mode: TradingMode;
  qtyStep: number;
  virtualPositions: readonly Position[];
  exchangePosition?: ExchangePositionLite | null;
}): NetSymbolExposure {
  const { symbol, mode, qtyStep, virtualPositions, exchangePosition } = params;
  const symbolPositions = virtualPositions.filter((p) => p.symbol === symbol);

  let virtualLongQty = 0;
  let virtualShortQty = 0;
  for (const pos of symbolPositions) {
    if (pos.side === 'LONG') {
      virtualLongQty += pos.qty;
    } else {
      virtualShortQty += pos.qty;
    }
  }

  const signedVirtual = virtualLongQty - virtualShortQty;
  const virtualNetQty = roundQty(Math.abs(signedVirtual), qtyStep);
  const virtualNetSide: 'LONG' | 'SHORT' | 'FLAT' =
    virtualNetQty <= 1e-12 ? 'FLAT' : signedVirtual > 0 ? 'LONG' : 'SHORT';

  let exchangeSide: 'LONG' | 'SHORT' | 'FLAT' = 'FLAT';
  let exchangeQty = 0;
  let exchangeAvgPrice = 0;
  let exchangeStopCount = 0;

  if (mode === 'PAPER') {
    exchangeSide = virtualNetSide;
    exchangeQty = virtualNetQty;
    exchangeAvgPrice =
      symbolPositions.length > 0
        ? Number(
            (
              symbolPositions.reduce((sum, p) => sum + p.entryPrice * p.qty, 0) /
              Math.max(1e-12, virtualLongQty + virtualShortQty)
            ).toFixed(4)
          )
        : 0;
    exchangeStopCount = symbolPositions.length;
  } else if (exchangePosition && exchangePosition.size > 0 && exchangePosition.side !== 'None') {
    exchangeSide = exchangePosition.side === 'Buy' ? 'LONG' : 'SHORT';
    exchangeQty = roundQty(exchangePosition.size, qtyStep);
    exchangeAvgPrice = exchangePosition.avgPrice;
    exchangeStopCount =
      exchangePosition.conditionalStopCount ??
      (exchangePosition.stopLoss && exchangePosition.stopLoss > 0 ? 1 : 0);
  }

  const signedExchange =
    exchangeSide === 'LONG' ? exchangeQty : exchangeSide === 'SHORT' ? -exchangeQty : 0;
  const driftQty = roundQty(Math.abs(signedVirtual - signedExchange), qtyStep);

  let status: NetExposureStatus = 'SYNCED';
  if (mode === 'PAPER') {
    status = 'PAPER_VIRTUAL';
  } else if (driftQty >= qtyStep * 0.5) {
    status = 'DRIFT_DETECTED';
  } else if (exchangeQty > 0 && exchangeStopCount === 0) {
    status = 'MISSING_STOP';
  }

  return {
    symbol,
    virtualLongQty: roundQty(virtualLongQty, qtyStep),
    virtualShortQty: roundQty(virtualShortQty, qtyStep),
    virtualNetQty,
    virtualNetSide,
    exchangeSide,
    exchangeQty,
    exchangeAvgPrice,
    exchangeStopCount,
    driftQty,
    status,
    activeSleeves: symbolPositions.map((p) => ({
      sleeveId: p.sleeveId,
      engine: p.engine,
      side: p.side,
      qty: p.qty,
      stopLoss: p.stopLoss,
      takeProfit: p.takeProfit,
      trailingStopPrice: p.trailingStopPrice,
    })),
  };
}

/**
 * Plans reduceOnly close orders for any live exchange positions remaining after local sleeves
 * are closed, ensuring Global Emergency Kill Switch never leaves orphaned exchange positions.
 */
export function planOrphanExchangeSweep(
  liveExchangePositions: readonly ExchangePositionLite[]
): OrphanSweepOrder[] {
  const sweep: OrphanSweepOrder[] = [];
  for (const pos of liveExchangePositions) {
    if (pos.size > 0 && pos.side !== 'None') {
      sweep.push({
        symbol: pos.symbol,
        bybitSide: pos.side === 'Buy' ? 'Sell' : 'Buy',
        qty: pos.size,
      });
    }
  }
  return sweep;
}

export interface SlippageMetrics {
  slippageBps: number;
  slippageUsdt: number;
}

/**
 * Computes implementation shortfall / slippage relative to arrival benchmark price.
 * Positive values indicate adverse slippage (cost); negative values indicate price improvement.
 */
export function computeSlippageMetrics(params: {
  side: PositionSide;
  benchmarkPrice: number;
  fillPrice: number;
  qty: number;
}): SlippageMetrics {
  const { side, benchmarkPrice, fillPrice, qty } = params;
  if (benchmarkPrice <= 0 || fillPrice <= 0 || qty <= 0) {
    return { slippageBps: 0, slippageUsdt: 0 };
  }
  const signedDiff =
    side === 'LONG' ? fillPrice - benchmarkPrice : benchmarkPrice - fillPrice;
  const slippageBps = Number(((signedDiff / benchmarkPrice) * 10_000).toFixed(2));
  const slippageUsdt = Number((signedDiff * qty).toFixed(4));
  return { slippageBps, slippageUsdt };
}

export interface OrderbookChaseDecision {
  action: 'HOLD' | 'AMEND' | 'FALLBACK';
  targetPrice: number;
  driftBps: number;
  reason: string;
}

/**
 * Evaluates a single Post-Only Orderbook Chase tick against live L1 Best Bid/Ask.
 * Keeps orders strictly passive (pegged to bestBid for LONG, bestAsk for SHORT) and triggers
 * fallback if drift from arrival benchmark exceeds `maxDriftBps` or max attempts are exhausted.
 */
export function evaluateOrderbookChaseStep(params: {
  side: PositionSide;
  currentLimitPrice: number;
  bestBid: number;
  bestAsk: number;
  benchmarkPrice: number;
  tickSize: number;
  chaseAttempts: number;
  maxAttempts: number;
  maxDriftBps: number;
}): OrderbookChaseDecision {
  const {
    side,
    currentLimitPrice,
    bestBid,
    bestAsk,
    benchmarkPrice,
    tickSize,
    chaseAttempts,
    maxAttempts,
    maxDriftBps,
  } = params;

  const rawTarget = side === 'LONG' ? bestBid : bestAsk;
  const decimals = tickSize < 0.001 ? 5 : tickSize < 0.1 ? 2 : 1;
  const snapped = Math.round(rawTarget / tickSize) * tickSize;
  // Never cross the spread on Post-Only
  const safeTarget = Number(
    (side === 'LONG'
      ? Math.min(snapped, bestAsk - tickSize)
      : Math.max(snapped, bestBid + tickSize)
    ).toFixed(decimals)
  );

  const adverseDiff =
    side === 'LONG' ? safeTarget - benchmarkPrice : benchmarkPrice - safeTarget;
  const driftBps =
    benchmarkPrice > 0 ? Number(((adverseDiff / benchmarkPrice) * 10_000).toFixed(2)) : 0;

  if (driftBps > maxDriftBps) {
    return {
      action: 'FALLBACK',
      targetPrice: safeTarget,
      driftBps,
      reason: `Adverse drift ${driftBps} bps exceeded guard (${maxDriftBps} bps)`,
    };
  }

  if (Math.abs(safeTarget - currentLimitPrice) < tickSize * 0.5) {
    if (chaseAttempts >= maxAttempts) {
      return {
        action: 'FALLBACK',
        targetPrice: currentLimitPrice,
        driftBps,
        reason: `Reached max chase attempts (${maxAttempts})`,
      };
    }
    return {
      action: 'HOLD',
      targetPrice: currentLimitPrice,
      driftBps,
      reason: 'Resting order already pegged at top of book',
    };
  }

  if (chaseAttempts >= maxAttempts) {
    return {
      action: 'FALLBACK',
      targetPrice: safeTarget,
      driftBps,
      reason: `Reached max chase attempts (${maxAttempts})`,
    };
  }

  return {
    action: 'AMEND',
    targetPrice: safeTarget,
    driftBps,
    reason: `Re-peg ${side} Post-Only limit to ${safeTarget} (drift ${driftBps} bps)`,
  };
}

/**
 * Splits a total quantity into `qtyStep`-aligned TWAP slices while respecting `minOrderQty`.
 */
export function planTwapSlices(params: {
  totalQty: number;
  requestedSlices: number;
  minOrderQty: number;
  qtyStep: number;
}): number[] {
  const { totalQty, requestedSlices, minOrderQty, qtyStep } = params;
  const validTotal = floorToQtyStep(totalQty, qtyStep);
  if (validTotal < minOrderQty) {
    return [];
  }

  const maxAffordableSlices = Math.max(1, Math.floor(validTotal / minOrderQty));
  const sliceCount = Math.max(1, Math.min(requestedSlices, maxAffordableSlices));
  if (sliceCount === 1) {
    return [validTotal];
  }

  const baseSlice = floorToQtyStep(validTotal / sliceCount, qtyStep);
  if (baseSlice < minOrderQty) {
    return [validTotal];
  }

  const slices: number[] = [];
  let remaining = validTotal;
  for (let i = 0; i < sliceCount; i += 1) {
    if (i === sliceCount - 1) {
      const last = roundQty(remaining, qtyStep);
      if (last >= minOrderQty) {
        slices.push(last);
      } else if (slices.length > 0) {
        slices[slices.length - 1] = roundQty(slices[slices.length - 1] + last, qtyStep);
      }
    } else {
      slices.push(baseSlice);
      remaining = roundQty(remaining - baseSlice, qtyStep);
    }
  }
  return slices;
}

export function aggregateExecutionStats(
  fills: ReadonlyArray<{
    symbol: TradingSymbol;
    qty: number;
    fillPrice: number;
    slippageBps: number | null;
    slippageUsdt: number | null;
    isMaker: boolean;
    chaseAttempts: number;
  }>,
  activeAlgoOrders: number,
  makerFeeRate: number = 0.0002,
  takerFeeRate: number = 0.00055
): {
  totalFills: number;
  makerFills: number;
  takerFills: number;
  makerFillRatePct: number;
  avgSlippageBps: number;
  totalSlippageUsdt: number;
  estimatedFeeSavingsUsdt: number;
  avgChaseAttempts: number;
  activeAlgoOrders: number;
  bySymbol: Array<{
    symbol: TradingSymbol;
    fills: number;
    makerFillRatePct: number;
    avgSlippageBps: number;
    totalSlippageUsdt: number;
    avgChaseAttempts: number;
  }>;
} {
  const symbolSet = new Set<TradingSymbol>(['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'DOGEUSDT']);
  for (const f of fills) {
    symbolSet.add(f.symbol);
  }
  const symbols = Array.from(symbolSet);
  const totalFills = fills.length;
  let makerFills = 0;
  let slippageBpsSum = 0;
  let slippageBpsCount = 0;
  let totalSlippageUsdt = 0;
  let estimatedFeeSavingsUsdt = 0;
  let chaseSum = 0;

  const grouped = new Map<
    TradingSymbol,
    {
      fills: number;
      makerFills: number;
      bpsSum: number;
      bpsCount: number;
      slipUsdt: number;
      chaseSum: number;
    }
  >();
  for (const sym of symbols) {
    grouped.set(sym, { fills: 0, makerFills: 0, bpsSum: 0, bpsCount: 0, slipUsdt: 0, chaseSum: 0 });
  }

  for (const f of fills) {
    const bucket = grouped.get(f.symbol);
    if (f.isMaker) {
      makerFills += 1;
      estimatedFeeSavingsUsdt += f.qty * f.fillPrice * Math.max(0, takerFeeRate - makerFeeRate);
    }
    if (f.slippageBps !== null && Number.isFinite(f.slippageBps)) {
      slippageBpsSum += f.slippageBps;
      slippageBpsCount += 1;
    }
    if (f.slippageUsdt !== null && Number.isFinite(f.slippageUsdt)) {
      totalSlippageUsdt += f.slippageUsdt;
    }
    chaseSum += f.chaseAttempts;

    if (bucket) {
      bucket.fills += 1;
      if (f.isMaker) bucket.makerFills += 1;
      if (f.slippageBps !== null && Number.isFinite(f.slippageBps)) {
        bucket.bpsSum += f.slippageBps;
        bucket.bpsCount += 1;
      }
      if (f.slippageUsdt !== null && Number.isFinite(f.slippageUsdt)) {
        bucket.slipUsdt += f.slippageUsdt;
      }
      bucket.chaseSum += f.chaseAttempts;
    }
  }

  const takerFills = Math.max(0, totalFills - makerFills);
  return {
    totalFills,
    makerFills,
    takerFills,
    makerFillRatePct: totalFills > 0 ? Number(((makerFills / totalFills) * 100).toFixed(1)) : 0,
    avgSlippageBps: slippageBpsCount > 0 ? Number((slippageBpsSum / slippageBpsCount).toFixed(2)) : 0,
    totalSlippageUsdt: Number(totalSlippageUsdt.toFixed(2)),
    estimatedFeeSavingsUsdt: Number(estimatedFeeSavingsUsdt.toFixed(2)),
    avgChaseAttempts: totalFills > 0 ? Number((chaseSum / totalFills).toFixed(2)) : 0,
    activeAlgoOrders,
    bySymbol: symbols.map((symbol) => {
      const b = grouped.get(symbol)!;
      return {
        symbol,
        fills: b.fills,
        makerFillRatePct: b.fills > 0 ? Number(((b.makerFills / b.fills) * 100).toFixed(1)) : 0,
        avgSlippageBps: b.bpsCount > 0 ? Number((b.bpsSum / b.bpsCount).toFixed(2)) : 0,
        totalSlippageUsdt: Number(b.slipUsdt.toFixed(2)),
        avgChaseAttempts: b.fills > 0 ? Number((b.chaseSum / b.fills).toFixed(2)) : 0,
      };
    }),
  };
}
