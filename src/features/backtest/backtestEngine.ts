import type {
  BacktestEquityPoint,
  BacktestRequest,
  BacktestResult,
  BacktestSleeveSummary,
  Candle,
  EngineType,
  ExitReason,
  InstrumentInfo,
  PositionSide,
  Timeframe,
  TradeRecord,
  TradingSymbol,
} from '../../../shared/schemas/trading';
import {
  calculatePositionSize,
  calculateStopsAndTargets,
  checkGrossLeverageCap,
  roundToTickSize,
  shouldTriggerLockout,
  updateTrailingAtrStop,
} from '../risk/riskMath';
import {
  computeSeriesIndicators,
  evaluateSleeveSignal,
  filterConfirmedClosedCandles,
} from '../strategy-engine/indicators';

const TRACKED_SYMBOLS: TradingSymbol[] = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'DOGEUSDT'];
const BYBIT_MAKER_FEE = 0.0002;
const BYBIT_TAKER_FEE = 0.00055;

interface SimPosition {
  side: PositionSide;
  qty: number;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number | null;
  trailingStopPrice: number | null;
  notionalUsdt: number;
  slDistance: number;
  openedAt: number;
}

interface SimSleeve {
  id: string;
  symbol: TradingSymbol;
  engine: EngineType;
  timeframe: Timeframe;
  allocatedEquity: number;
  lockoutDirection: PositionSide | null;
  position: SimPosition | null;
  pendingAction: 'OPEN_LONG' | 'OPEN_SHORT' | 'EXIT_TO_FLAT' | null;
  pendingAtr14: number | null;
  trades: TradeRecord[];
}

export interface BacktestDataBundle {
  candlesByKey: Record<string, Candle[]>;
  instruments: Record<TradingSymbol, InstrumentInfo>;
}

function getEntryFeeRate(orderMode: BacktestRequest['orderMode']): number {
  if (orderMode === 'POST_ONLY_LIMIT' || orderMode === 'POST_ONLY_CHASE') {
    return BYBIT_MAKER_FEE;
  }
  if (orderMode === 'TWAP_SLICE') {
    return (BYBIT_MAKER_FEE + BYBIT_TAKER_FEE) / 2;
  }
  return BYBIT_TAKER_FEE;
}

function buildSleeveSpecs(
  preset: BacktestRequest['preset'],
  btcTimeframe: Timeframe,
  symbols?: readonly TradingSymbol[]
): Array<{ id: string; symbol: TradingSymbol; engine: EngineType; timeframe: Timeframe }> {
  const uniqueSymbols: TradingSymbol[] = [];
  for (const s of symbols && symbols.length > 0 ? symbols : TRACKED_SYMBOLS) {
    if (!uniqueSymbols.includes(s)) uniqueSymbols.push(s);
  }
  const specs: Array<{ id: string; symbol: TradingSymbol; engine: EngineType; timeframe: Timeframe }> = [];
  for (const symbol of uniqueSymbols) {
    const tf: Timeframe = symbol === 'BTCUSDT' ? btcTimeframe : '4H';
    if (preset === 'D34_ST34_ISO1Pct') {
      specs.push({
        id: `${symbol}_D34ST34`,
        symbol,
        engine: 'DONCHIAN_SUPERTREND',
        timeframe: tf,
      });
      continue;
    }
    specs.push({
      id: `${symbol}_KELTNER`,
      symbol,
      engine: 'KELTNER_BREAKOUT',
      timeframe: tf,
    });
    if (preset === '8Sleeve_Dual') {
      specs.push({
        id: `${symbol}_SUPERTREND`,
        symbol,
        engine: 'SUPERTREND_EMA200',
        timeframe: tf,
      });
    }
  }
  return specs;
}

/**
 * Pure, deterministic multi-sleeve backtest simulator with strict zero look-ahead bias:
 * - Indicators and signals are evaluated exclusively on confirmed closed bar `i`.
 * - Entries and signal exits execute at the open of bar `i + 1`.
 * - Intrabar SL, Trailing Stop, and TP checks apply conservatively (SL checked before TP on ambiguous bars).
 * - Applies Bybit tickSize/qtyStep rounding, gross leverage cap, maker/taker fees, and post-SL/TP re-entry lockout.
 */
export function runMultiSleeveBacktest(
  params: BacktestRequest,
  bundle: BacktestDataBundle
): BacktestResult {
  const specs = buildSleeveSpecs(params.preset, params.btcTimeframeOverride, params.symbols);
  const perSleeveStart = params.initialEquity / specs.length;
  const entryFeeRate = getEntryFeeRate(params.orderMode);

  // Pre-compute confirmed candle arrays and indicator series per (symbol, timeframe)
  const closedByKey = new Map<string, Candle[]>();
  const indicatorsByKey = new Map<string, ReturnType<typeof computeSeriesIndicators>>();
  const candleIndexByKeyAndTime = new Map<string, Map<number, number>>();
  const allTimestamps = new Set<number>();

  for (const spec of specs) {
    const key = `${spec.symbol}:${spec.timeframe}`;
    if (closedByKey.has(key)) continue;
    const raw = bundle.candlesByKey[key] ?? [];
    const closed = filterConfirmedClosedCandles(raw);
    closedByKey.set(key, closed);
    indicatorsByKey.set(key, computeSeriesIndicators(closed));
    const idxMap = new Map<number, number>();
    for (let i = 0; i < closed.length; i += 1) {
      idxMap.set(closed[i].openTime, i);
      allTimestamps.add(closed[i].openTime);
    }
    candleIndexByKeyAndTime.set(key, idxMap);
  }

  if (params.preset === 'D34_ST34_ISO1Pct') {
    const btcKey = `BTCUSDT:${params.btcTimeframeOverride}`;
    if (!closedByKey.has(btcKey)) {
      const rawBtc = bundle.candlesByKey[btcKey] ?? [];
      if (rawBtc.length > 0) {
        const closedBtc = filterConfirmedClosedCandles(rawBtc);
        closedByKey.set(btcKey, closedBtc);
        indicatorsByKey.set(btcKey, computeSeriesIndicators(closedBtc));
        const btcIdxMap = new Map<number, number>();
        for (let i = 0; i < closedBtc.length; i += 1) {
          btcIdxMap.set(closedBtc[i].openTime, i);
        }
        candleIndexByKeyAndTime.set(btcKey, btcIdxMap);
      }
    }
  }

  const timeline = Array.from(allTimestamps).sort((a, b) => a - b);
  const sleeves: SimSleeve[] = specs.map((spec) => ({
    ...spec,
    allocatedEquity: perSleeveStart,
    lockoutDirection: null,
    position: null,
    pendingAction: null,
    pendingAtr14: null,
    trades: [],
  }));

  const allTrades: TradeRecord[] = [];
  const lastPriceBySymbol = new Map<TradingSymbol, number>();
  let totalFees = 0;
  let tradeSeq = 0;

  const closeSimPosition = (
    sleeve: SimSleeve,
    exitPrice: number,
    reason: ExitReason,
    timestamp: number,
    exitFeeRate: number
  ): void => {
    const pos = sleeve.position;
    if (!pos) return;

    const inst = bundle.instruments[sleeve.symbol];
    const roundedExit = roundToTickSize(exitPrice, inst.tickSize);
    const direction = pos.side === 'LONG' ? 1 : -1;
    const grossPnl = (roundedExit - pos.entryPrice) * pos.qty * direction;
    const entryFee = pos.entryPrice * pos.qty * entryFeeRate;
    const exitFee = roundedExit * pos.qty * exitFeeRate;
    const fees = entryFee + exitFee;
    const netPnl = grossPnl - fees;
    const slRiskUsdt = Math.max(1e-6, pos.entryPrice * pos.slDistance * pos.qty);
    const rMultiple = Number((netPnl / slRiskUsdt).toFixed(2));

    totalFees += fees;
    sleeve.allocatedEquity = Math.max(50, sleeve.allocatedEquity + netPnl);
    if (shouldTriggerLockout(reason)) {
      sleeve.lockoutDirection = pos.side;
    }

    tradeSeq += 1;
    const record: TradeRecord = {
      id: `bt-${tradeSeq}`,
      sleeveId: sleeve.id,
      symbol: sleeve.symbol,
      engine: sleeve.engine,
      side: pos.side,
      qty: pos.qty,
      entryPrice: pos.entryPrice,
      exitPrice: roundedExit,
      stopLoss: pos.stopLoss,
      takeProfit: pos.takeProfit,
      rMultiple,
      grossPnl: Number(grossPnl.toFixed(2)),
      fees: Number(fees.toFixed(2)),
      netPnl: Number(netPnl.toFixed(2)),
      exitReason: reason,
      orderType: params.orderMode,
      openedAt: pos.openedAt,
      closedAt: timestamp,
    };

    sleeve.trades.push(record);
    allTrades.push(record);
    sleeve.position = null;
  };

  const computeTotalEquity = (): number => {
    let eq = 0;
    for (const s of sleeves) {
      eq += s.allocatedEquity;
      if (s.position) {
        const px = lastPriceBySymbol.get(s.symbol) ?? s.position.entryPrice;
        const dir = s.position.side === 'LONG' ? 1 : -1;
        eq += (px - s.position.entryPrice) * s.position.qty * dir;
      }
    }
    return eq;
  };

  const computeCurrentGrossNotional = (): number => {
    let gross = 0;
    for (const s of sleeves) {
      if (s.position) {
        const px = lastPriceBySymbol.get(s.symbol) ?? s.position.entryPrice;
        gross += Math.abs(s.position.qty * px);
      }
    }
    return gross;
  };

  const equityCurve: BacktestEquityPoint[] = [];
  let peakEquity = params.initialEquity;
  let maxDrawdownPct = 0;

  for (const ts of timeline) {
    // 1. Execute any pending next-bar-open actions first (zero look-ahead)
    for (const sleeve of sleeves) {
      const key = `${sleeve.symbol}:${sleeve.timeframe}`;
      const barIdx = candleIndexByKeyAndTime.get(key)?.get(ts);
      if (barIdx === undefined) continue;

      const candle = closedByKey.get(key)![barIdx];
      lastPriceBySymbol.set(sleeve.symbol, candle.open);
      const inst = bundle.instruments[sleeve.symbol];

      if (sleeve.pendingAction === 'EXIT_TO_FLAT' && sleeve.position) {
        closeSimPosition(sleeve, candle.open, 'SIGNAL_EXIT', candle.openTime, BYBIT_TAKER_FEE);
      } else if (
        (sleeve.pendingAction === 'OPEN_LONG' || sleeve.pendingAction === 'OPEN_SHORT') &&
        !sleeve.position &&
        sleeve.pendingAtr14 !== null
      ) {
        const side: PositionSide = sleeve.pendingAction === 'OPEN_LONG' ? 'LONG' : 'SHORT';
        const entryPrice = roundToTickSize(candle.open, inst.tickSize);
        const stops = calculateStopsAndTargets({
          side,
          entryPrice,
          atr14: sleeve.pendingAtr14,
          slAtrMultiplier: params.slAtrMultiplier,
          slMinDistancePct: params.slMinDistancePct,
          slMaxDistancePct: params.slMaxDistancePct,
          tpRMultiple: params.tpRMultiple,
          useTrailingAtrStop: params.useTrailingAtrStop,
          trailingAtrMultiplier: params.trailingAtrMultiplier,
          tickSize: inst.tickSize,
        });

        const sizing = calculatePositionSize({
          sleeveEquity: sleeve.allocatedEquity,
          entryPrice,
          slDistance: stops.slDistance,
          riskPerTradePct: params.riskPerTradePct,
          maxLeverage: params.maxLeverage,
          instrument: inst,
        });

        if (!sizing.rejectedReason && sizing.qty > 0) {
          const grossCheck = checkGrossLeverageCap(
            computeTotalEquity(),
            computeCurrentGrossNotional(),
            sizing.notionalUsdt,
            params.maxGrossLeverageCap
          );
          if (grossCheck.allowed) {
            sleeve.position = {
              side,
              qty: sizing.qty,
              entryPrice,
              stopLoss: stops.stopLoss,
              takeProfit: stops.takeProfit,
              trailingStopPrice: stops.trailingStopPrice,
              notionalUsdt: sizing.notionalUsdt,
              slDistance: stops.slDistance,
              openedAt: candle.openTime,
            };
          }
        }
      }

      sleeve.pendingAction = null;
      sleeve.pendingAtr14 = null;

      // 2. Check intrabar SL / Trailing Stop / TP hits conservatively (stop checked before TP)
      if (sleeve.position) {
        const pos = sleeve.position;
        if (pos.side === 'LONG') {
          const activeStop =
            pos.trailingStopPrice !== null
              ? Math.max(pos.stopLoss, pos.trailingStopPrice)
              : pos.stopLoss;
          const isTrailing = pos.trailingStopPrice !== null && pos.trailingStopPrice > pos.stopLoss;
          if (candle.low <= activeStop) {
            closeSimPosition(
              sleeve,
              activeStop,
              isTrailing ? 'TRAILING_STOP' : 'STOP_LOSS',
              candle.closeTime,
              BYBIT_TAKER_FEE
            );
          } else if (pos.takeProfit !== null && candle.high >= pos.takeProfit) {
            closeSimPosition(
              sleeve,
              pos.takeProfit,
              'TAKE_PROFIT',
              candle.closeTime,
              BYBIT_MAKER_FEE
            );
          }
        } else {
          const activeStop =
            pos.trailingStopPrice !== null
              ? Math.min(pos.stopLoss, pos.trailingStopPrice)
              : pos.stopLoss;
          const isTrailing = pos.trailingStopPrice !== null && pos.trailingStopPrice < pos.stopLoss;
          if (candle.high >= activeStop) {
            closeSimPosition(
              sleeve,
              activeStop,
              isTrailing ? 'TRAILING_STOP' : 'STOP_LOSS',
              candle.closeTime,
              BYBIT_TAKER_FEE
            );
          } else if (pos.takeProfit !== null && candle.low <= pos.takeProfit) {
            closeSimPosition(
              sleeve,
              pos.takeProfit,
              'TAKE_PROFIT',
              candle.closeTime,
              BYBIT_MAKER_FEE
            );
          }
        }
      }

      // 3. Evaluate confirmed closed candle indicators & schedule next-bar action
      lastPriceBySymbol.set(sleeve.symbol, candle.close);
      const snapshot = indicatorsByKey.get(key)![barIdx];
      if (!snapshot) continue;

      // Update trailing ATR stop monotonically at bar close if still open
      if (sleeve.position && params.useTrailingAtrStop && snapshot.atr14 !== null) {
        const currentTrail = sleeve.position.trailingStopPrice ?? sleeve.position.stopLoss;
        sleeve.position.trailingStopPrice = updateTrailingAtrStop(
          sleeve.position.side,
          candle.close,
          snapshot.atr14,
          params.trailingAtrMultiplier,
          currentTrail,
          inst.tickSize
        );
      }

      const btcKey = `BTCUSDT:${params.btcTimeframeOverride}`;
      const btcBarIdx = candleIndexByKeyAndTime.get(btcKey)?.get(ts);
      const btcSnap =
        btcBarIdx !== undefined ? indicatorsByKey.get(btcKey)?.[btcBarIdx] : undefined;

      const decision = evaluateSleeveSignal(
        sleeve.engine,
        snapshot,
        sleeve.position?.side ?? null,
        sleeve.lockoutDirection,
        sleeve.engine === 'DONCHIAN_SUPERTREND'
          ? {
              benchmarkClose: btcSnap?.close ?? null,
              benchmarkEma200: btcSnap?.ema200 ?? null,
            }
          : undefined
      );
      sleeve.lockoutDirection = decision.nextLockoutDirection;

      if (decision.action !== 'HOLD') {
        sleeve.pendingAction = decision.action;
        sleeve.pendingAtr14 = snapshot.atr14;
      }
    }

    // 4. Record bar-close portfolio equity and drawdown
    const equity = Number(computeTotalEquity().toFixed(2));
    if (equity > peakEquity) peakEquity = equity;
    const ddPct = peakEquity > 0 ? Number((((peakEquity - equity) / peakEquity) * 100).toFixed(2)) : 0;
    if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;
    equityCurve.push({ timestamp: ts, equity, drawdownPct: ddPct });
  }

  // Compute aggregate performance metrics
  const finalEquity =
    equityCurve.length > 0 ? equityCurve[equityCurve.length - 1].equity : params.initialEquity;
  const netPnl = Number((finalEquity - params.initialEquity).toFixed(2));
  const totalReturnPct =
    params.initialEquity > 0
      ? Number(((netPnl / params.initialEquity) * 100).toFixed(2))
      : 0;

  const wins = allTrades.filter((t) => t.netPnl > 0);
  const losses = allTrades.filter((t) => t.netPnl <= 0);
  const grossWin = wins.reduce((acc, t) => acc + t.netPnl, 0);
  const grossLoss = Math.abs(losses.reduce((acc, t) => acc + t.netPnl, 0));
  const profitFactor =
    grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : grossWin > 0 ? 9.99 : 0;
  const winRatePct =
    allTrades.length > 0 ? Number(((wins.length / allTrades.length) * 100).toFixed(1)) : 0;
  const avgRMultiple =
    allTrades.length > 0
      ? Number((allTrades.reduce((acc, t) => acc + t.rMultiple, 0) / allTrades.length).toFixed(2))
      : 0;

  // Annualized Sharpe ratio from bar-to-bar returns (4H bars = 6/day * 365 = 2190 bars/year)
  let sharpeRatio = 0;
  if (equityCurve.length >= 3) {
    const returns: number[] = [];
    for (let i = 1; i < equityCurve.length; i += 1) {
      const prev = equityCurve[i - 1].equity;
      if (prev > 0) {
        returns.push((equityCurve[i].equity - prev) / prev);
      }
    }
    if (returns.length >= 2) {
      const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
      const variance =
        returns.reduce((acc, r) => acc + (r - mean) * (r - mean), 0) / (returns.length - 1);
      const std = Math.sqrt(variance);
      if (std > 1e-12) {
        sharpeRatio = Number(((mean / std) * Math.sqrt(2190)).toFixed(2));
      }
    }
  }

  const sleeveSummaries: BacktestSleeveSummary[] = sleeves.map((s) => {
    const sWins = s.trades.filter((t) => t.netPnl > 0);
    const sLosses = s.trades.filter((t) => t.netPnl <= 0);
    const sGrossWin = sWins.reduce((acc, t) => acc + t.netPnl, 0);
    const sGrossLoss = Math.abs(sLosses.reduce((acc, t) => acc + t.netPnl, 0));
    const sNetPnl = Number(s.trades.reduce((acc, t) => acc + t.netPnl, 0).toFixed(2));
    const sPf =
      sGrossLoss > 0 ? Number((sGrossWin / sGrossLoss).toFixed(2)) : sGrossWin > 0 ? 9.99 : 0;
    const sAvgR =
      s.trades.length > 0
        ? Number((s.trades.reduce((acc, t) => acc + t.rMultiple, 0) / s.trades.length).toFixed(2))
        : 0;

    return {
      sleeveId: s.id,
      symbol: s.symbol,
      engine: s.engine,
      timeframe: s.timeframe,
      trades: s.trades.length,
      wins: sWins.length,
      winRatePct: s.trades.length > 0 ? Number(((sWins.length / s.trades.length) * 100).toFixed(1)) : 0,
      netPnl: sNetPnl,
      returnPct: perSleeveStart > 0 ? Number(((sNetPnl / perSleeveStart) * 100).toFixed(2)) : 0,
      profitFactor: sPf,
      avgRMultiple: sAvgR,
    };
  });

  const sortedRecentTrades = allTrades
    .slice()
    .sort((a, b) => b.closedAt - a.closedAt)
    .slice(0, 50);

  return {
    initialEquity: Number(params.initialEquity.toFixed(2)),
    finalEquity,
    netPnl,
    totalReturnPct,
    maxDrawdownPct,
    sharpeRatio,
    profitFactor,
    winRatePct,
    avgRMultiple,
    totalTrades: allTrades.length,
    totalFees: Number(totalFees.toFixed(2)),
    barsSimulated: timeline.length,
    startTime: timeline[0] ?? Date.now(),
    endTime: timeline[timeline.length - 1] ?? Date.now(),
    equityCurve,
    sleeveSummaries,
    recentTrades: sortedRecentTrades,
  };
}
