import type {
  LabExitReason,
  LabExitReasonStat,
  LabSideStat,
  LabTradeSummary,
  PositionSide,
} from '../../../shared/schemas/trading';

export interface LabTradeSummaryInput {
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

/**
 * Pure deterministic trade-ledger aggregator for Strategy Lab run details.
 * Computes detailed trade, payoff, streak, direction, and exit-reason stats
 * directly from persisted lab_trades rows (no DB schema migration required).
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
  const exitMap = new Map<LabExitReason, { count: number; winCount: number; netPnlUsdt: number }>();

  for (const t of tradesChronological) {
    grossPnlUsdt += t.grossPnl;
    feesUsdt += t.feesUsdt;
    fundingUsdt += t.fundingUsdt;
    netPnlUsdt += t.netPnl;
    sumR += t.rMultiple;
    rValues.push(t.rMultiple);
    sumHoldMs += Math.max(0, t.exitTime - t.entryTime);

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
    } else {
      exitMap.set(t.exitReason, {
        count: 1,
        winCount: isWin ? 1 : 0,
        netPnlUsdt: t.netPnl,
      });
    }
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
    }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));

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
    payoffRatio: round(payoffRatio, 2),
    bestTradeUsdt: round(bestTradeUsdt, 2),
    worstTradeUsdt: round(worstTradeUsdt, 2),
    bestTradePct: round(bestTradePct, 2),
    worstTradePct: round(worstTradePct, 2),
    avgHoldHours: round(sumHoldMs / totalTrades / (60 * 60 * 1000), 2),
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
  };
}
