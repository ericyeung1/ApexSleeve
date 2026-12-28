import type {
  BacktestEquityPoint,
  LabExitReason,
  LabExitReasonStat,
  LabHighlightTrade,
  LabSideStat,
  LabSymbolStat,
  LabTradeSummary,
  LabYearlyExitCounts,
  LabYearlyTradeStat,
  PositionSide,
  TradingSymbol,
} from '../../../shared/schemas/trading';

export interface LabTradeSummaryInput {
  symbol?: TradingSymbol;
  side: PositionSide;
  exitReason: LabExitReason;
  entryTime: number;
  exitTime: number;
  grossPnl: number;
  feesUsdt: number;
  fundingUsdt: number;
  netPnl: number;
  pnlPctEquity: number;
  rMultiple: number;
}

export interface MonthlyReturnEntry {
  year: string;
  month: number; // 0..11 (UTC)
  retPct: number;
}

export interface MonthlyReturnsYearRow {
  year: string;
  months: Array<number | null>; // length 12 (Jan..Dec)
  ytdPct: number | null;
}

export interface MonthlyReturnsHeatmapData {
  rows: MonthlyReturnsYearRow[];
  totalMonths: number;
  positiveMonths: number;
  positivePct: number;
  meanPct: number;
  medianPct: number | null;
  bestMonth: MonthlyReturnEntry | null;
  worstMonth: MonthlyReturnEntry | null;
}

export interface PartialYearCheck {
  isPartial: boolean;
  reason: string | null;
}

const HOUR_MS = 60 * 60 * 1000;

function round(val: number, decimals: number = 4): number {
  if (!Number.isFinite(val)) return 0;
  const factor = 10 ** decimals;
  return Math.round(val * factor) / factor;
}

function emptySideStat(): LabSideStat {
  return {
    count: 0,
    winCount: 0,
    winRatePct: 0,
    netPnlUsdt: 0,
    avgR: 0,
  };
}

function emptyExitCounts(): LabYearlyExitCounts {
  return {
    sl: 0,
    tp: 0,
    time: 0,
    fund: 0,
    signal: 0,
    trail: 0,
    isoLiq: 0,
    endOfTest: 0,
  };
}

function incrementExitCount(counts: LabYearlyExitCounts, reason: LabExitReason): void {
  switch (reason) {
    case 'STOP_LOSS':
      counts.sl += 1;
      break;
    case 'TAKE_PROFIT':
      counts.tp += 1;
      break;
    case 'TIME_STOP':
      counts.time += 1;
      break;
    case 'FUNDING_EXIT':
      counts.fund += 1;
      break;
    case 'SIGNAL_EXIT':
      counts.signal += 1;
      break;
    case 'TRAILING_STOP':
      counts.trail += 1;
      break;
    case 'ISO_LIQ':
      counts.isoLiq += 1;
      break;
    case 'END_OF_TEST':
      counts.endOfTest += 1;
      break;
  }
}

/**
 * Pure deterministic detector for partial UTC calendar years.
 * Marks a year as partial if simulation starts after Jan 2 UTC or ends before Dec 28 UTC.
 */
export function detectPartialUtcYear(
  yearStr: string,
  startTs: number | null | undefined,
  endTs: number | null | undefined
): PartialYearCheck {
  const year = Number(yearStr);
  if (!Number.isInteger(year) || year < 1970 || year > 2200) {
    return { isPartial: false, reason: null };
  }

  const parts: string[] = [];
  if (typeof startTs === 'number' && Number.isFinite(startTs)) {
    const startDate = new Date(startTs);
    if (startDate.getUTCFullYear() === year) {
      const jan2End = Date.UTC(year, 0, 2, 23, 59, 59, 999);
      if (startTs > jan2End) {
        parts.push(`started ${startDate.toISOString().slice(0, 10)}`);
      }
    }
  }
  if (typeof endTs === 'number' && Number.isFinite(endTs)) {
    const endDate = new Date(endTs);
    if (endDate.getUTCFullYear() === year) {
      const dec28Start = Date.UTC(year, 11, 28, 0, 0, 0, 0);
      if (endTs < dec28Start) {
        parts.push(`ended ${endDate.toISOString().slice(0, 10)}`);
      }
    }
  }

  if (parts.length === 0) {
    return { isPartial: false, reason: null };
  }
  return {
    isPartial: true,
    reason: `Partial year (${parts.join(', ')})`,
  };
}

/**
 * Pure helper computing UTC Year x Month (Jan..Dec + YTD) return heatmap from equity curve.
 * Each month's return is end-of-month equity vs previous month-end equity (first month uses initialEquity).
 */
export function computeMonthlyReturnsHeatmap(
  equityCurve: readonly BacktestEquityPoint[],
  initialEquity: number
): MonthlyReturnsHeatmapData {
  if (!equityCurve.length || !Number.isFinite(initialEquity) || initialEquity <= 0) {
    return {
      rows: [],
      totalMonths: 0,
      positiveMonths: 0,
      positivePct: 0,
      meanPct: 0,
      medianPct: null,
      bestMonth: null,
      worstMonth: null,
    };
  }

  // Sort chronologically without mutating input
  const sorted = [...equityCurve].sort((a, b) => a.timestamp - b.timestamp);

  // Track last equity point per UTC YYYY-MM bucket
  const monthEndEquity = new Map<string, { year: string; month: number; equity: number }>();
  for (const pt of sorted) {
    if (!Number.isFinite(pt.timestamp) || !Number.isFinite(pt.equity)) continue;
    const d = new Date(pt.timestamp);
    const year = String(d.getUTCFullYear());
    const month = d.getUTCMonth(); // 0..11
    const key = `${year}-${String(month + 1).padStart(2, '0')}`;
    monthEndEquity.set(key, { year, month, equity: pt.equity });
  }

  const orderedBuckets = Array.from(monthEndEquity.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([, v]) => v);

  if (orderedBuckets.length === 0) {
    return {
      rows: [],
      totalMonths: 0,
      positiveMonths: 0,
      positivePct: 0,
      meanPct: 0,
      medianPct: null,
      bestMonth: null,
      worstMonth: null,
    };
  }

  const rowMap = new Map<string, MonthlyReturnsYearRow>();
  const yearStartEq = new Map<string, number>();
  const yearEndEq = new Map<string, number>();
  const allMonthlyEntries: MonthlyReturnEntry[] = [];

  let prevEq = initialEquity;
  for (const bucket of orderedBuckets) {
    const retPct = prevEq > 0 ? round(((bucket.equity - prevEq) / prevEq) * 100, 2) : 0;

    if (!yearStartEq.has(bucket.year)) {
      yearStartEq.set(bucket.year, prevEq);
    }
    yearEndEq.set(bucket.year, bucket.equity);

    let row = rowMap.get(bucket.year);
    if (!row) {
      row = {
        year: bucket.year,
        months: Array<number | null>(12).fill(null),
        ytdPct: null,
      };
      rowMap.set(bucket.year, row);
    }
    row.months[bucket.month] = retPct;
    allMonthlyEntries.push({
      year: bucket.year,
      month: bucket.month,
      retPct,
    });
    prevEq = bucket.equity;
  }

  const rows = Array.from(rowMap.values()).sort((a, b) => a.year.localeCompare(b.year));
  for (const row of rows) {
    const startEq = yearStartEq.get(row.year) ?? initialEquity;
    const endEq = yearEndEq.get(row.year);
    if (endEq !== undefined && startEq > 0) {
      row.ytdPct = round(((endEq - startEq) / startEq) * 100, 2);
    }
  }

  const totalMonths = allMonthlyEntries.length;
  let positiveMonths = 0;
  let sumRet = 0;
  let bestMonth: MonthlyReturnEntry | null = null;
  let worstMonth: MonthlyReturnEntry | null = null;

  for (const entry of allMonthlyEntries) {
    if (entry.retPct > 0) positiveMonths += 1;
    sumRet += entry.retPct;
    if (!bestMonth || entry.retPct > bestMonth.retPct) bestMonth = entry;
    if (!worstMonth || entry.retPct < worstMonth.retPct) worstMonth = entry;
  }

  const sortedRets = allMonthlyEntries.map((e) => e.retPct).sort((a, b) => a - b);
  const mid = Math.floor(sortedRets.length / 2);
  const medianPct =
    sortedRets.length === 0
      ? null
      : round(
          sortedRets.length % 2 === 1
            ? sortedRets[mid]
            : (sortedRets[mid - 1] + sortedRets[mid]) / 2,
          2
        );

  return {
    rows,
    totalMonths,
    positiveMonths,
    positivePct: totalMonths > 0 ? round((positiveMonths / totalMonths) * 100, 1) : 0,
    meanPct: totalMonths > 0 ? round(sumRet / totalMonths, 2) : 0,
    medianPct,
    bestMonth,
    worstMonth,
  };
}

/**
 * Pure deterministic trade-ledger aggregator for Strategy Lab run details.
 * Computes detailed trade, payoff, streak, direction, exit-reason, yearly, symbol attribution,
 * and top/worst highlight stats directly from persisted lab_trades rows (no DB migration required).
 */
export function computeLabTradeSummary(
  tradesChronological: readonly LabTradeSummaryInput[]
): LabTradeSummary {
  const totalTrades = tradesChronological.length;
  if (totalTrades === 0) {
    return {
      totalTrades: 0,
      winCount: 0,
      lossCount: 0,
      breakevenCount: 0,
      grossPnlUsdt: 0,
      feesUsdt: 0,
      fundingUsdt: 0,
      netPnlUsdt: 0,
      avgWinUsdt: 0,
      avgLossUsdt: 0,
      expectancyUsdt: 0,
      avgR: 0,
      medianR: null,
      avgPctEquity: 0,
      payoffRatio: 0,
      bestTradeUsdt: 0,
      worstTradeUsdt: 0,
      bestTradePct: 0,
      worstTradePct: 0,
      avgHoldHours: 0,
      maxWinStreak: 0,
      maxLossStreak: 0,
      longStats: emptySideStat(),
      shortStats: emptySideStat(),
      exitReasons: [],
      uniqueSymbolsTraded: 0,
      topSymbols: [],
      worstSymbols: [],
      yearlyStats: [],
      topWorstTrades: [],
      topBestTrades: [],
    };
  }

  let winCount = 0;
  let lossCount = 0;
  let breakevenCount = 0;
  let grossPnlUsdt = 0;
  let feesUsdt = 0;
  let fundingUsdt = 0;
  let netPnlUsdt = 0;
  let sumWinUsdt = 0;
  let sumLossUsdt = 0;
  let sumR = 0;
  let sumPctEquity = 0;
  let sumHoldMs = 0;

  let bestTradeUsdt = -Infinity;
  let worstTradeUsdt = Infinity;
  let bestTradePct = -Infinity;
  let worstTradePct = Infinity;

  let curWinStreak = 0;
  let curLossStreak = 0;
  let maxWinStreak = 0;
  let maxLossStreak = 0;

  let longCount = 0;
  let longWins = 0;
  let longNet = 0;
  let longR = 0;

  let shortCount = 0;
  let shortWins = 0;
  let shortNet = 0;
  let shortR = 0;

  const rValues: number[] = [];
  const exitMap = new Map<
    LabExitReason,
    {
      count: number;
      winCount: number;
      netPnlUsdt: number;
      sumPctEquity: number;
      sumR: number;
      sumHoldMs: number;
    }
  >();
  const symbolMap = new Map<
    TradingSymbol,
    { count: number; winCount: number; netPnlUsdt: number; sumR: number }
  >();
  const yearlyMap = new Map<
    string,
    {
      trades: number;
      winCount: number;
      lossCount: number;
      breakevenCount: number;
      grossWins: number;
      grossLosses: number;
      sumPctEquity: number;
      grossPnlUsdt: number;
      feesUsdt: number;
      fundingUsdt: number;
      netPnlUsdt: number;
      sumHoldMs: number;
      exitCounts: LabYearlyExitCounts;
    }
  >();

  const highlightCandidates: LabHighlightTrade[] = [];

  for (const t of tradesChronological) {
    const holdMs = Math.max(0, t.exitTime - t.entryTime);
    grossPnlUsdt += t.grossPnl;
    feesUsdt += t.feesUsdt;
    fundingUsdt += t.fundingUsdt;
    netPnlUsdt += t.netPnl;
    sumR += t.rMultiple;
    sumPctEquity += t.pnlPctEquity;
    rValues.push(t.rMultiple);
    sumHoldMs += holdMs;

    if (t.netPnl > bestTradeUsdt) bestTradeUsdt = t.netPnl;
    if (t.netPnl < worstTradeUsdt) worstTradeUsdt = t.netPnl;
    if (t.pnlPctEquity > bestTradePct) bestTradePct = t.pnlPctEquity;
    if (t.pnlPctEquity < worstTradePct) worstTradePct = t.pnlPctEquity;

    const isWin = t.netPnl > 0;
    const isLoss = t.netPnl < 0;

    if (isWin) {
      winCount += 1;
      sumWinUsdt += t.netPnl;
      curWinStreak += 1;
      curLossStreak = 0;
      if (curWinStreak > maxWinStreak) maxWinStreak = curWinStreak;
    } else if (isLoss) {
      lossCount += 1;
      sumLossUsdt += t.netPnl;
      curLossStreak += 1;
      curWinStreak = 0;
      if (curLossStreak > maxLossStreak) maxLossStreak = curLossStreak;
    } else {
      breakevenCount += 1;
      curWinStreak = 0;
      curLossStreak = 0;
    }

    if (t.side === 'LONG') {
      longCount += 1;
      if (isWin) longWins += 1;
      longNet += t.netPnl;
      longR += t.rMultiple;
    } else {
      shortCount += 1;
      if (isWin) shortWins += 1;
      shortNet += t.netPnl;
      shortR += t.rMultiple;
    }

    const existingExit = exitMap.get(t.exitReason);
    if (existingExit) {
      existingExit.count += 1;
      if (isWin) existingExit.winCount += 1;
      existingExit.netPnlUsdt += t.netPnl;
      existingExit.sumPctEquity += t.pnlPctEquity;
      existingExit.sumR += t.rMultiple;
      existingExit.sumHoldMs += holdMs;
    } else {
      exitMap.set(t.exitReason, {
        count: 1,
        winCount: isWin ? 1 : 0,
        netPnlUsdt: t.netPnl,
        sumPctEquity: t.pnlPctEquity,
        sumR: t.rMultiple,
        sumHoldMs: holdMs,
      });
    }

    if (t.symbol) {
      const existingSym = symbolMap.get(t.symbol);
      if (existingSym) {
        existingSym.count += 1;
        if (isWin) existingSym.winCount += 1;
        existingSym.netPnlUsdt += t.netPnl;
        existingSym.sumR += t.rMultiple;
      } else {
        symbolMap.set(t.symbol, {
          count: 1,
          winCount: isWin ? 1 : 0,
          netPnlUsdt: t.netPnl,
          sumR: t.rMultiple,
        });
      }

      highlightCandidates.push({
        symbol: t.symbol,
        side: t.side,
        entryTime: t.entryTime,
        exitTime: t.exitTime,
        exitReason: t.exitReason,
        grossPnl: round(t.grossPnl, 2),
        feesUsdt: round(t.feesUsdt, 2),
        fundingUsdt: round(t.fundingUsdt, 2),
        netPnl: round(t.netPnl, 2),
        pnlPctEquity: round(t.pnlPctEquity, 2),
        rMultiple: round(t.rMultiple, 2),
      });
    }

    // Per-UTC-year aggregation (grouped by exitTime UTC year)
    const yearKey = String(new Date(t.exitTime).getUTCFullYear());
    let yr = yearlyMap.get(yearKey);
    if (!yr) {
      yr = {
        trades: 0,
        winCount: 0,
        lossCount: 0,
        breakevenCount: 0,
        grossWins: 0,
        grossLosses: 0,
        sumPctEquity: 0,
        grossPnlUsdt: 0,
        feesUsdt: 0,
        fundingUsdt: 0,
        netPnlUsdt: 0,
        sumHoldMs: 0,
        exitCounts: emptyExitCounts(),
      };
      yearlyMap.set(yearKey, yr);
    }
    yr.trades += 1;
    if (isWin) {
      yr.winCount += 1;
      yr.grossWins += t.netPnl;
    } else if (isLoss) {
      yr.lossCount += 1;
      yr.grossLosses += Math.abs(t.netPnl);
    } else {
      yr.breakevenCount += 1;
    }
    yr.sumPctEquity += t.pnlPctEquity;
    yr.grossPnlUsdt += t.grossPnl;
    yr.feesUsdt += t.feesUsdt;
    yr.fundingUsdt += t.fundingUsdt;
    yr.netPnlUsdt += t.netPnl;
    yr.sumHoldMs += holdMs;
    incrementExitCount(yr.exitCounts, t.exitReason);
  }

  rValues.sort((a, b) => a - b);
  const mid = Math.floor(rValues.length / 2);
  const medianR =
    rValues.length % 2 === 1 ? rValues[mid] : (rValues[mid - 1] + rValues[mid]) / 2;

  const avgWinUsdt = winCount > 0 ? sumWinUsdt / winCount : 0;
  const avgLossUsdt = lossCount > 0 ? sumLossUsdt / lossCount : 0;
  const payoffRatio =
    lossCount > 0 && Math.abs(avgLossUsdt) > 1e-9
      ? avgWinUsdt / Math.abs(avgLossUsdt)
      : winCount > 0
        ? 99
        : 0;

  const exitReasons: LabExitReasonStat[] = Array.from(exitMap.entries())
    .map(([reason, stat]) => ({
      reason,
      count: stat.count,
      winCount: stat.winCount,
      netPnlUsdt: round(stat.netPnlUsdt, 2),
      avgPctEquity: stat.count > 0 ? round(stat.sumPctEquity / stat.count, 3) : 0,
      avgR: stat.count > 0 ? round(stat.sumR / stat.count, 2) : 0,
      avgHoldHours: stat.count > 0 ? round(stat.sumHoldMs / stat.count / HOUR_MS, 2) : 0,
    }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));

  const allSymbolStats: LabSymbolStat[] = Array.from(symbolMap.entries()).map(([symbol, stat]) => ({
    symbol,
    count: stat.count,
    winCount: stat.winCount,
    winRatePct: stat.count > 0 ? round((stat.winCount / stat.count) * 100, 1) : 0,
    netPnlUsdt: round(stat.netPnlUsdt, 2),
    avgR: stat.count > 0 ? round(stat.sumR / stat.count, 2) : 0,
  }));

  const topSymbols = [...allSymbolStats]
    .sort((a, b) => b.netPnlUsdt - a.netPnlUsdt || b.count - a.count || a.symbol.localeCompare(b.symbol))
    .slice(0, 6);

  const worstSymbols = [...allSymbolStats]
    .filter((s) => s.netPnlUsdt < 0)
    .sort((a, b) => a.netPnlUsdt - b.netPnlUsdt || b.count - a.count || a.symbol.localeCompare(b.symbol))
    .slice(0, 6);

  const yearlyStats: LabYearlyTradeStat[] = Array.from(yearlyMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([year, yr]) => {
      const pf =
        yr.grossLosses > 1e-9
          ? Math.min(99, yr.grossWins / yr.grossLosses)
          : yr.grossWins > 0
            ? 99
            : 0;
      return {
        year,
        trades: yr.trades,
        winCount: yr.winCount,
        lossCount: yr.lossCount,
        breakevenCount: yr.breakevenCount,
        winRatePct: yr.trades > 0 ? round((yr.winCount / yr.trades) * 100, 1) : 0,
        profitFactor: round(pf, 2),
        avgPctEquity: yr.trades > 0 ? round(yr.sumPctEquity / yr.trades, 3) : 0,
        grossPnlUsdt: round(yr.grossPnlUsdt, 2),
        feesUsdt: round(yr.feesUsdt, 2),
        fundingUsdt: round(yr.fundingUsdt, 2),
        netPnlUsdt: round(yr.netPnlUsdt, 2),
        avgHoldHours: yr.trades > 0 ? round(yr.sumHoldMs / yr.trades / HOUR_MS, 2) : 0,
        exitCounts: yr.exitCounts,
      };
    });

  const topWorstTrades = [...highlightCandidates]
    .sort((a, b) => a.pnlPctEquity - b.pnlPctEquity || a.netPnl - b.netPnl)
    .slice(0, 5);

  const topBestTrades = [...highlightCandidates]
    .sort((a, b) => b.pnlPctEquity - a.pnlPctEquity || b.netPnl - a.netPnl)
    .slice(0, 5);

  return {
    totalTrades,
    winCount,
    lossCount,
    breakevenCount,
    grossPnlUsdt: round(grossPnlUsdt, 2),
    feesUsdt: round(feesUsdt, 2),
    fundingUsdt: round(fundingUsdt, 2),
    netPnlUsdt: round(netPnlUsdt, 2),
    avgWinUsdt: round(avgWinUsdt, 2),
    avgLossUsdt: round(avgLossUsdt, 2),
    expectancyUsdt: round(netPnlUsdt / totalTrades, 2),
    avgR: round(sumR / totalTrades, 3),
    medianR: round(medianR, 3),
    avgPctEquity: round(sumPctEquity / totalTrades, 3),
    payoffRatio: round(payoffRatio, 2),
    bestTradeUsdt: round(bestTradeUsdt, 2),
    worstTradeUsdt: round(worstTradeUsdt, 2),
    bestTradePct: round(bestTradePct, 2),
    worstTradePct: round(worstTradePct, 2),
    avgHoldHours: round(sumHoldMs / totalTrades / HOUR_MS, 2),
    maxWinStreak,
    maxLossStreak,
    longStats: {
      count: longCount,
      winCount: longWins,
      winRatePct: longCount > 0 ? round((longWins / longCount) * 100, 1) : 0,
      netPnlUsdt: round(longNet, 2),
      avgR: longCount > 0 ? round(longR / longCount, 3) : 0,
    },
    shortStats: {
      count: shortCount,
      winCount: shortWins,
      winRatePct: shortCount > 0 ? round((shortWins / shortCount) * 100, 1) : 0,
      netPnlUsdt: round(shortNet, 2),
      avgR: shortCount > 0 ? round(shortR / shortCount, 3) : 0,
    },
    exitReasons,
    uniqueSymbolsTraded: symbolMap.size,
    topSymbols,
    worstSymbols,
    yearlyStats,
    topWorstTrades,
    topBestTrades,
  };
}
