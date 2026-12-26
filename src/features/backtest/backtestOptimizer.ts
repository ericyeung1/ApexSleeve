import type {
  OptimizeBacktestRequest,
  OptimizeBacktestResult,
  OptimizeCandidate,
  OptimizeObjective,
} from '../../../shared/schemas/trading';
import { runMultiSleeveBacktest, type BacktestDataBundle } from './backtestEngine';

export const MAX_OPTIMIZER_COMBINATIONS = 36;

function dedupeNumbers(values: readonly number[]): number[] {
  const out: number[] = [];
  for (const v of values) {
    const rounded = Number(v.toFixed(2));
    if (!out.includes(rounded)) out.push(rounded);
  }
  return out;
}

function dedupeBooleans(values: readonly boolean[]): boolean[] {
  const out: boolean[] = [];
  for (const v of values) {
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

function scoreCandidate(
  objective: OptimizeObjective,
  metrics: {
    sharpeRatio: number;
    returnToDrawdown: number;
    profitFactor: number;
    totalReturnPct: number;
  }
): number {
  switch (objective) {
    case 'RETURN_DD':
      return metrics.returnToDrawdown;
    case 'PROFIT_FACTOR':
      return metrics.profitFactor;
    case 'NET_RETURN':
      return metrics.totalReturnPct;
    case 'SHARPE':
    default:
      return metrics.sharpeRatio;
  }
}

/**
 * Pure, bounded parameter-sweep optimizer over (slAtrMultiplier x tpRMultiple x useTrailingAtrStop).
 * Evaluates up to MAX_OPTIMIZER_COMBINATIONS (36) combinations using the zero-look-ahead backtester
 * and returns the top ranked candidates by the chosen objective.
 */
export function runParameterOptimization(
  request: OptimizeBacktestRequest,
  bundle: BacktestDataBundle
): OptimizeBacktestResult {
  const startedAt = Date.now();
  const slValues = dedupeNumbers(request.slAtrValues);
  const tpValues = dedupeNumbers(request.tpRValues);
  const trailingValues = dedupeBooleans(request.trailingOptions);

  const combos: Array<{
    slAtrMultiplier: number;
    tpRMultiple: number;
    useTrailingAtrStop: boolean;
  }> = [];

  for (const useTrailingAtrStop of trailingValues) {
    if (useTrailingAtrStop) {
      for (const slAtrMultiplier of slValues) {
        combos.push({
          slAtrMultiplier,
          tpRMultiple: request.tpRMultiple,
          useTrailingAtrStop: true,
        });
      }
    } else {
      for (const slAtrMultiplier of slValues) {
        for (const tpRMultiple of tpValues) {
          combos.push({
            slAtrMultiplier,
            tpRMultiple,
            useTrailingAtrStop: false,
          });
        }
      }
    }
  }

  if (combos.length > MAX_OPTIMIZER_COMBINATIONS) {
    throw new Error(
      `Parameter grid has ${combos.length} combinations (max ${MAX_OPTIMIZER_COMBINATIONS} per sweep)`
    );
  }

  const rawCandidates: Array<Omit<OptimizeCandidate, 'rank'>> = [];
  let barsSimulated = 0;

  for (const combo of combos) {
    const { slAtrMultiplier, tpRMultiple, useTrailingAtrStop } = combo;
    const res = runMultiSleeveBacktest(
      {
        ...request,
        slAtrMultiplier,
        tpRMultiple,
        useTrailingAtrStop,
      },
      bundle
    );
    barsSimulated = Math.max(barsSimulated, res.barsSimulated);

    const returnToDrawdown = Number(
      (res.totalReturnPct / Math.max(0.25, res.maxDrawdownPct)).toFixed(2)
    );
    const score = Number(
      scoreCandidate(request.objective, {
        sharpeRatio: res.sharpeRatio,
        returnToDrawdown,
        profitFactor: res.profitFactor,
        totalReturnPct: res.totalReturnPct,
      }).toFixed(2)
    );

    rawCandidates.push({
      slAtrMultiplier,
      tpRMultiple,
      useTrailingAtrStop,
      trailingAtrMultiplier: request.trailingAtrMultiplier,
      totalReturnPct: res.totalReturnPct,
      netPnl: res.netPnl,
      maxDrawdownPct: res.maxDrawdownPct,
      returnToDrawdown,
      sharpeRatio: res.sharpeRatio,
      profitFactor: res.profitFactor,
      winRatePct: res.winRatePct,
      avgRMultiple: res.avgRMultiple,
      totalTrades: res.totalTrades,
      score,
    });
  }

  rawCandidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.totalReturnPct !== a.totalReturnPct) return b.totalReturnPct - a.totalReturnPct;
    return a.maxDrawdownPct - b.maxDrawdownPct;
  });

  const candidates: OptimizeCandidate[] = rawCandidates.slice(0, 12).map((c, idx) => ({
    rank: idx + 1,
    ...c,
  }));

  return {
    objective: request.objective,
    evaluatedCount: rawCandidates.length,
    durationMs: Math.max(1, Date.now() - startedAt),
    barsSimulated,
    candidates,
  };
}
