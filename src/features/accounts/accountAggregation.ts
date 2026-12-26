import type {
  AccountSummary,
  DailyReturn,
  EquitySnapshot,
  ExecutionStats,
  FillRecord,
  MonthlyReturn,
  NetSymbolExposure,
  PortfolioKpis,
  Position,
  TradeRecord,
  TradingSymbol,
} from '../../../shared/schemas/trading';
import { aggregateExecutionStats } from '../execution/liveExecutionMath';

const TRACKED_SYMBOLS: readonly TradingSymbol[] = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'DOGEUSDT'];

export function computeAccountEquityShares<T extends { totalEquity: number }>(
  items: readonly T[]
): Array<T & { equitySharePct: number }> {
  const totalPositive = items.reduce((sum, item) => sum + Math.max(0, item.totalEquity), 0);
  return items.map((item) => ({
    ...item,
    equitySharePct:
      totalPositive > 0
        ? Number(((Math.max(0, item.totalEquity) / totalPositive) * 100).toFixed(1))
        : 0,
  }));
}

/**
 * Merges multiple accounts' equity histories into a single time-aligned consolidated curve
 * using forward-fill across the union of timestamps (bucketed to 1-minute resolution so
 * contemporaneous replay/live snapshots align cleanly without sawtooth spikes).
 */
export function mergeEquityHistories(
  histories: readonly (readonly EquitySnapshot[])[],
  limit: number = 220
): EquitySnapshot[] {
  const nonEmpty = histories.filter((h) => h.length > 0);
  if (nonEmpty.length === 0) return [];
  if (nonEmpty.length === 1) {
    return nonEmpty[0].slice(-limit);
  }

  const BUCKET_MS = 60_000;
  const bucketedSeries = nonEmpty.map((series) => {
    const map = new Map<number, EquitySnapshot>();
    for (const snap of series) {
      const bucket = Math.floor(snap.timestamp / BUCKET_MS) * BUCKET_MS;
      map.set(bucket, snap);
    }
    return map;
  });

  const allTimestamps = Array.from(
    new Set(bucketedSeries.flatMap((m) => Array.from(m.keys())))
  ).sort((a, b) => a - b);

  const lastKnown: Array<EquitySnapshot | null> = bucketedSeries.map(() => null);
  let peakEquity = 0;
  const merged: EquitySnapshot[] = [];

  for (const ts of allTimestamps) {
    let totalEquity = 0;
    let unrealizedPnl = 0;
    let realizedPnl = 0;
    let weightedNotional = 0;

    for (let i = 0; i < bucketedSeries.length; i += 1) {
      const exact = bucketedSeries[i].get(ts);
      if (exact) {
        lastKnown[i] = exact;
      }
      const snap = lastKnown[i];
      if (snap) {
        totalEquity += snap.totalEquity;
        unrealizedPnl += snap.unrealizedPnl;
        realizedPnl += snap.realizedPnl;
        weightedNotional += snap.grossLeverage * Math.max(0, snap.totalEquity);
      }
    }

    const roundedEq = Number(totalEquity.toFixed(2));
    peakEquity = Math.max(peakEquity, roundedEq);
    const drawdownPct =
      peakEquity > 0 ? Number((((peakEquity - roundedEq) / peakEquity) * 100).toFixed(2)) : 0;
    const grossLeverage =
      roundedEq > 0 ? Number((weightedNotional / roundedEq).toFixed(2)) : 0;

    merged.push({
      timestamp: ts,
      totalEquity: roundedEq,
      unrealizedPnl: Number(unrealizedPnl.toFixed(2)),
      realizedPnl: Number(realizedPnl.toFixed(2)),
      grossLeverage,
      drawdownPct,
    });
  }

  return merged.slice(-limit);
}

export function computeConsolidatedKpis(params: {
  summaries: readonly AccountSummary[];
  allPositions: readonly Position[];
  allTrades: readonly TradeRecord[];
  mergedHistory: readonly EquitySnapshot[];
  nextCandleCloseMs: number;
}): PortfolioKpis {
  const { summaries, allPositions, allTrades, mergedHistory, nextCandleCloseMs } = params;

  const totalEquity = Number(
    summaries.reduce((sum, a) => sum + a.totalEquity, 0).toFixed(2)
  );
  const startingEquity = Number(
    summaries.reduce((sum, a) => sum + a.startingEquity, 0).toFixed(2)
  );
  const dailyPnl = Number(
    summaries.reduce((sum, a) => sum + a.dailyPnl, 0).toFixed(2)
  );
  const dayStartTotal = totalEquity - dailyPnl;
  const dailyPnlPct =
    dayStartTotal > 0 ? Number(((dailyPnl / dayStartTotal) * 100).toFixed(2)) : 0;
  const unrealizedPnl = Number(
    summaries.reduce((sum, a) => sum + a.unrealizedPnl, 0).toFixed(2)
  );
  const cumulativeFundingUsdt = Number(
    summaries.reduce((sum, a) => sum + a.cumulativeFundingUsdt, 0).toFixed(2)
  );
  const grossNotional = allPositions.reduce((sum, p) => sum + p.notionalUsdt, 0);
  const activeGrossLeverage =
    totalEquity > 0 ? Number((grossNotional / totalEquity).toFixed(2)) : 0;

  const wins = allTrades.filter((t) => t.netPnl > 0);
  const losses = allTrades.filter((t) => t.netPnl <= 0);
  const winRatePct =
    allTrades.length > 0 ? Number(((wins.length / allTrades.length) * 100).toFixed(1)) : 0;
  const grossWins = wins.reduce((sum, t) => sum + t.netPnl, 0);
  const grossLosses = Math.abs(losses.reduce((sum, t) => sum + t.netPnl, 0));
  const profitFactor =
    grossLosses > 0 ? Number((grossWins / grossLosses).toFixed(2)) : grossWins > 0 ? 9.99 : 0;
  const maxDrawdownPct = Number(
    mergedHistory.reduce((max, h) => Math.max(max, h.drawdownPct), 0).toFixed(2)
  );

  return {
    totalEquity,
    startingEquity,
    dailyPnl,
    dailyPnlPct,
    unrealizedPnl,
    cumulativeFundingUsdt,
    activeGrossLeverage,
    winRatePct,
    totalTrades: allTrades.length,
    profitFactor,
    maxDrawdownPct,
    nextCandleCloseMs,
  };
}

export function computeConsolidatedMonthlyReturns(
  allTrades: readonly TradeRecord[],
  totalStartingEquity: number
): MonthlyReturn[] {
  const byYm = new Map<string, { netPnl: number; tradeCount: number }>();
  for (const t of allTrades) {
    const dt = new Date(t.closedAt);
    const ym = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
    const existing = byYm.get(ym) ?? { netPnl: 0, tradeCount: 0 };
    existing.netPnl += t.netPnl;
    existing.tradeCount += 1;
    byYm.set(ym, existing);
  }

  const keys = Array.from(byYm.keys()).sort();
  let runningEquity = Math.max(1, totalStartingEquity);
  return keys.map((ym) => {
    const agg = byYm.get(ym)!;
    const [yearStr, monthStr] = ym.split('-');
    const returnPct = Number(((agg.netPnl / runningEquity) * 100).toFixed(2));
    runningEquity = Math.max(1, runningEquity + agg.netPnl);
    return {
      year: Number(yearStr),
      month: Number(monthStr),
      returnPct,
      netPnl: Number(agg.netPnl.toFixed(2)),
      tradeCount: agg.tradeCount,
    };
  });
}

export function computeConsolidatedDailyReturns(
  allTrades: readonly TradeRecord[],
  totalStartingEquity: number
): DailyReturn[] {
  const byYmd = new Map<string, { netPnl: number; tradeCount: number }>();
  for (const t of allTrades) {
    const dt = new Date(t.closedAt);
    const ymd = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(
      dt.getUTCDate()
    ).padStart(2, '0')}`;
    const existing = byYmd.get(ymd) ?? { netPnl: 0, tradeCount: 0 };
    existing.netPnl += t.netPnl;
    existing.tradeCount += 1;
    byYmd.set(ymd, existing);
  }

  const keys = Array.from(byYmd.keys()).sort();
  let runningEquity = Math.max(1, totalStartingEquity);
  return keys.map((ymd) => {
    const agg = byYmd.get(ymd)!;
    const [yearStr, monthStr, dayStr] = ymd.split('-');
    const returnPct = Number(((agg.netPnl / runningEquity) * 100).toFixed(2));
    runningEquity = Math.max(1, runningEquity + agg.netPnl);
    return {
      date: ymd,
      year: Number(yearStr),
      month: Number(monthStr),
      day: Number(dayStr),
      returnPct,
      netPnl: Number(agg.netPnl.toFixed(2)),
      tradeCount: agg.tradeCount,
    };
  });
}

export function mergeExecutionStats(
  allFills: readonly FillRecord[],
  totalActiveAlgoOrders: number,
  makerFeeRate: number = 0.0002,
  takerFeeRate: number = 0.00055
): ExecutionStats {
  return aggregateExecutionStats(
    [...allFills],
    totalActiveAlgoOrders,
    makerFeeRate,
    takerFeeRate
  );
}

export function mergeNetSymbolExposures(
  perAccountExposures: readonly (readonly NetSymbolExposure[])[]
): NetSymbolExposure[] {
  const symbolSet = new Set<TradingSymbol>();
  for (const list of perAccountExposures) {
    for (const item of list) {
      symbolSet.add(item.symbol);
    }
  }
  const activeSymbols = symbolSet.size > 0 ? Array.from(symbolSet) : [...TRACKED_SYMBOLS];

  return activeSymbols.map((symbol) => {
    let virtualLongQty = 0;
    let virtualShortQty = 0;
    let exchangeSignedQty = 0;
    let exchangeNotionalSum = 0;
    let exchangeAbsQtySum = 0;
    let exchangeStopCount = 0;
    let hasDrift = false;
    let hasMissingStop = false;
    let hasLive = false;
    const activeSleeves: NetSymbolExposure['activeSleeves'] = [];

    for (const list of perAccountExposures) {
      const match = list.find((e) => e.symbol === symbol);
      if (!match) continue;
      virtualLongQty += match.virtualLongQty;
      virtualShortQty += match.virtualShortQty;
      const exSigned =
        match.exchangeSide === 'LONG'
          ? match.exchangeQty
          : match.exchangeSide === 'SHORT'
            ? -match.exchangeQty
            : 0;
      exchangeSignedQty += exSigned;
      exchangeNotionalSum += match.exchangeQty * match.exchangeAvgPrice;
      exchangeAbsQtySum += match.exchangeQty;
      exchangeStopCount += match.exchangeStopCount;
      if (match.status === 'DRIFT_DETECTED') hasDrift = true;
      if (match.status === 'MISSING_STOP') hasMissingStop = true;
      if (match.status !== 'PAPER_VIRTUAL') hasLive = true;
      activeSleeves.push(...match.activeSleeves);
    }

    const signedVirtual = Number((virtualLongQty - virtualShortQty).toFixed(6));
    const virtualNetQty = Number(Math.abs(signedVirtual).toFixed(6));
    const virtualNetSide: 'LONG' | 'SHORT' | 'FLAT' =
      signedVirtual > 0 ? 'LONG' : signedVirtual < 0 ? 'SHORT' : 'FLAT';

    const exchangeQty = Number(Math.abs(exchangeSignedQty).toFixed(6));
    const exchangeSide: 'LONG' | 'SHORT' | 'FLAT' =
      exchangeSignedQty > 0 ? 'LONG' : exchangeSignedQty < 0 ? 'SHORT' : 'FLAT';
    const exchangeAvgPrice =
      exchangeAbsQtySum > 0 ? Number((exchangeNotionalSum / exchangeAbsQtySum).toFixed(4)) : 0;
    const driftQty = Number(Math.abs(signedVirtual - exchangeSignedQty).toFixed(6));

    const status: NetSymbolExposure['status'] = !hasLive
      ? 'PAPER_VIRTUAL'
      : hasDrift
        ? 'DRIFT_DETECTED'
        : hasMissingStop
          ? 'MISSING_STOP'
          : 'SYNCED';

    return {
      symbol,
      virtualLongQty: Number(virtualLongQty.toFixed(6)),
      virtualShortQty: Number(virtualShortQty.toFixed(6)),
      virtualNetQty,
      virtualNetSide,
      exchangeSide,
      exchangeQty,
      exchangeAvgPrice,
      exchangeStopCount,
      driftQty,
      status,
      activeSleeves,
    };
  });
}
