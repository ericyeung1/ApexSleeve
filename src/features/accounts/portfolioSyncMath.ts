import crypto from 'crypto';
import type {
  AccountPortfolioRefreshResult,
  Position,
  PositionSide,
  SleeveState,
  TradingMode,
  WalletCoinHolding,
  WalletSnapshot,
} from '../../../shared/schemas/trading';
import type {
  BybitCoinWalletBalance,
  BybitPositionSnapshot,
} from '../market-data/bybitClient';

export const BYBIT_SYNC_SLEEVE_PREFIX = 'BYBIT_SYNC_';

export function isBybitSyncSleeveId(sleeveId: string): boolean {
  return sleeveId.startsWith(BYBIT_SYNC_SLEEVE_PREFIX);
}

export function buildBybitSyncSleeveId(symbol: string): string {
  return `${BYBIT_SYNC_SLEEVE_PREFIX}${symbol.trim().toUpperCase()}`;
}

function roundTo(value: number, decimals: number): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * Normalizes Bybit V5 UTA per-coin wallet balances into a sorted, dust-free list
 * suitable for persistence and portfolio display.
 */
export function normalizeWalletCoinHoldings(
  coins?: readonly BybitCoinWalletBalance[] | null
): WalletCoinHolding[] {
  if (!coins || coins.length === 0) return [];

  const normalized: WalletCoinHolding[] = [];
  for (const raw of coins) {
    const coin = String(raw.coin ?? '').trim().toUpperCase();
    if (!coin) continue;

    const walletBalance = roundTo(Number(raw.walletBalance ?? 0), 8);
    const equity = roundTo(Number(raw.equity ?? 0), 8);
    const usdValue = roundTo(Number(raw.usdValue ?? 0), 2);
    const borrowAmount = Math.max(0, roundTo(Number(raw.borrowAmount ?? 0), 8));
    const availableToWithdraw = Math.max(
      0,
      roundTo(Number(raw.availableToWithdraw ?? 0), 8)
    );

    const hasMeaningfulBalance =
      Math.abs(walletBalance) > 1e-8 ||
      Math.abs(equity) > 1e-8 ||
      Math.abs(usdValue) >= 0.01 ||
      borrowAmount > 1e-8;

    if (!hasMeaningfulBalance) continue;

    normalized.push({
      coin,
      walletBalance,
      equity,
      usdValue,
      borrowAmount,
      availableToWithdraw,
      ...(raw.collateralSwitch !== undefined
        ? { collateralSwitch: Boolean(raw.collateralSwitch) }
        : {}),
    });
  }

  return normalized.sort((a, b) => {
    const usdDiff = Math.abs(b.usdValue) - Math.abs(a.usdValue);
    if (Math.abs(usdDiff) > 0.005) return usdDiff;
    return a.coin.localeCompare(b.coin);
  });
}

/**
 * Aggregates per-coin holdings across multiple accounts for the consolidated "All Accounts" view.
 */
export function mergeConsolidatedWalletCoins(
  wallets: readonly WalletSnapshot[]
): WalletCoinHolding[] {
  const byCoin = new Map<string, WalletCoinHolding>();

  for (const wallet of wallets) {
    if (!wallet.coins || wallet.coins.length === 0) continue;
    for (const item of wallet.coins) {
      const coin = item.coin.trim().toUpperCase();
      if (!coin) continue;
      const existing = byCoin.get(coin);
      if (!existing) {
        byCoin.set(coin, { ...item, coin });
      } else {
        existing.walletBalance = roundTo(existing.walletBalance + item.walletBalance, 8);
        existing.equity = roundTo(existing.equity + item.equity, 8);
        existing.usdValue = roundTo(existing.usdValue + item.usdValue, 2);
        existing.borrowAmount = roundTo(existing.borrowAmount + item.borrowAmount, 8);
        existing.availableToWithdraw = roundTo(
          existing.availableToWithdraw + item.availableToWithdraw,
          8
        );
        if (item.collateralSwitch !== undefined) {
          existing.collateralSwitch = Boolean(
            existing.collateralSwitch || item.collateralSwitch
          );
        }
      }
    }
  }

  return Array.from(byCoin.values()).sort((a, b) => {
    const usdDiff = Math.abs(b.usdValue) - Math.abs(a.usdValue);
    if (Math.abs(usdDiff) > 0.005) return usdDiff;
    return a.coin.localeCompare(b.coin);
  });
}

export interface PositionSyncPlan {
  toUpsert: Position[];
  toDeleteSleeveIds: string[];
  sleeveSideUpdates: Array<{ sleeveId: string; currentSide: PositionSide | null }>;
  importedCount: number;
  updatedCount: number;
  closedCount: number;
  activeRemoteCount: number;
}

function buildSyncedPositionFromRemote(params: {
  id: string;
  accountId: string;
  accountName: string;
  sleeveId: string;
  engine: Position['engine'];
  remote: BybitPositionSnapshot;
  qtyOverride?: number;
  existing?: Position;
  nowMs: number;
}): Position {
  const { id, accountId, accountName, sleeveId, engine, remote, existing, nowMs } = params;
  const side: PositionSide = remote.side === 'Buy' ? 'LONG' : 'SHORT';
  const qty = roundTo(params.qtyOverride ?? remote.size, 8);
  const entryPrice = remote.avgPrice > 0 ? remote.avgPrice : (existing?.entryPrice ?? 0);
  const markPrice = remote.markPrice > 0 ? remote.markPrice : entryPrice;
  const leverage = remote.leverage > 0 ? roundTo(remote.leverage, 2) : (existing?.leverage ?? 1);
  const notionalUsdt = roundTo(qty * (markPrice > 0 ? markPrice : entryPrice), 2);
  const marginUsdt = leverage > 0 ? roundTo(notionalUsdt / leverage, 2) : notionalUsdt;

  const stopLoss =
    remote.stopLoss !== null && remote.stopLoss > 0
      ? remote.stopLoss
      : (existing?.stopLoss ?? 0);
  const takeProfit =
    remote.takeProfit !== null && remote.takeProfit > 0
      ? remote.takeProfit
      : (existing?.takeProfit ?? null);

  const slDistancePct =
    entryPrice > 0 && stopLoss > 0
      ? roundTo((Math.abs(entryPrice - stopLoss) / entryPrice) * 100, 2)
      : (existing?.slDistancePct ?? 0);

  const priceDiff = side === 'LONG' ? markPrice - entryPrice : entryPrice - markPrice;
  const computedUnrealizedPnl =
    params.qtyOverride !== undefined
      ? roundTo(priceDiff * qty, 2)
      : Number.isFinite(remote.unrealisedPnl) && remote.unrealisedPnl !== 0
        ? roundTo(remote.unrealisedPnl, 2)
        : roundTo(priceDiff * qty, 2);
  const unrealizedPnlPct =
    marginUsdt > 0 ? roundTo((computedUnrealizedPnl / marginUsdt) * 100, 2) : 0;

  return {
    id,
    accountId,
    accountName,
    sleeveId,
    symbol: remote.symbol,
    engine,
    side,
    qty,
    entryPrice,
    markPrice,
    stopLoss,
    takeProfit,
    trailingStopPrice: existing?.trailingStopPrice ?? null,
    leverage,
    notionalUsdt,
    marginUsdt,
    unrealizedPnl: computedUnrealizedPnl,
    unrealizedPnlPct,
    slDistancePct,
    exchangeOrderId: existing?.exchangeOrderId || `bybit-sync-${remote.symbol}`,
    openedAt: existing?.openedAt ?? nowMs,
    cumulativeFundingUsdt: existing?.cumulativeFundingUsdt ?? 0,
    fundingIntervalHour: existing?.fundingIntervalHour ?? 8,
  };
}

function hasMaterialPositionChange(prev: Position, next: Position): boolean {
  const qtyTolerance = Math.max(1e-6, prev.qty * 0.001);
  const priceTolerance = Math.max(1e-6, prev.entryPrice * 0.0005);
  return (
    prev.side !== next.side ||
    Math.abs(prev.qty - next.qty) > qtyTolerance ||
    Math.abs(prev.entryPrice - next.entryPrice) > priceTolerance ||
    Math.abs(prev.stopLoss - next.stopLoss) > priceTolerance ||
    (prev.takeProfit ?? 0) !== (next.takeProfit ?? 0) ||
    Math.abs(prev.leverage - next.leverage) > 0.05
  );
}

/**
 * Computes a deterministic, non-destructive synchronization plan that aligns the
 * account's local SQLite `positions` table with live Bybit V5 open positions.
 *
 * - Preserves virtual multi-sleeve attribution when local sleeves match Bybit's net exposure.
 * - Updates qty, avgPrice, markPrice, leverage, SL/TP for single-sleeve or synced positions.
 * - Imports untracked Bybit positions (e.g., opened directly on Bybit) as `BYBIT_SYNC_<SYMBOL>`
 *   positions so the portfolio, KPIs, and live positions table accurately reflect Bybit.
 * - Removes local positions that are flat/closed on Bybit and resets their sleeve `currentSide`.
 */
export function computeBybitPositionSyncPlan(params: {
  remotePositions: readonly BybitPositionSnapshot[];
  localPositions: readonly Position[];
  sleeves: readonly SleeveState[];
  accountId: string;
  accountName: string;
  nowMs: number;
}): PositionSyncPlan {
  const { remotePositions, localPositions, sleeves, accountId, accountName, nowMs } = params;
  const knownSleeveIds = new Set(sleeves.map((s) => s.id));

  const activeRemoteBySymbol = new Map<string, BybitPositionSnapshot>();
  for (const r of remotePositions) {
    if (r.side !== 'None' && r.size > 0) {
      activeRemoteBySymbol.set(r.symbol, r);
    }
  }

  const localBySymbol = new Map<string, Position[]>();
  for (const p of localPositions) {
    const list = localBySymbol.get(p.symbol) ?? [];
    list.push(p);
    localBySymbol.set(p.symbol, list);
  }

  const toUpsert: Position[] = [];
  const toDeleteSleeveIds: string[] = [];
  const sleeveSideUpdates: Array<{ sleeveId: string; currentSide: PositionSide | null }> = [];

  let importedCount = 0;
  let updatedCount = 0;
  let closedCount = 0;

  // 1. Reconcile symbols that have active positions on Bybit
  for (const [symbol, remote] of activeRemoteBySymbol.entries()) {
    const remoteSide: PositionSide = remote.side === 'Buy' ? 'LONG' : 'SHORT';
    const localForSymbol = localBySymbol.get(symbol) ?? [];
    const syncSleeveId = buildBybitSyncSleeveId(symbol);

    const sameSideLocals = localForSymbol.filter((p) => p.side === remoteSide);
    const oppositeSideLocals = localForSymbol.filter((p) => p.side !== remoteSide);
    const sameSideStrategySleeves = sameSideLocals.filter((p) => !isBybitSyncSleeveId(p.sleeveId));
    const existingSyncPos = localForSymbol.find((p) => p.sleeveId === syncSleeveId);

    // Delete opposite-side strategy positions (exchange flipped side or closed them)
    for (const opp of oppositeSideLocals) {
      if (opp.sleeveId === syncSleeveId) continue; // handled below if replaced
      toDeleteSleeveIds.push(opp.sleeveId);
      closedCount += 1;
      if (knownSleeveIds.has(opp.sleeveId)) {
        sleeveSideUpdates.push({ sleeveId: opp.sleeveId, currentSide: null });
      }
    }

    if (sameSideStrategySleeves.length === 1) {
      // Single strategy sleeve on this symbol & side -> update directly to match Bybit
      const target = sameSideStrategySleeves[0];
      const next = buildSyncedPositionFromRemote({
        id: target.id,
        accountId,
        accountName,
        sleeveId: target.sleeveId,
        engine: target.engine,
        remote,
        existing: target,
        nowMs,
      });
      toUpsert.push(next);
      if (hasMaterialPositionChange(target, next)) {
        updatedCount += 1;
      }
      if (knownSleeveIds.has(target.sleeveId)) {
        sleeveSideUpdates.push({ sleeveId: target.sleeveId, currentSide: remoteSide });
      }
      // Clean up any stale BYBIT_SYNC row since the strategy sleeve accounts for the full position
      if (existingSyncPos) {
        toDeleteSleeveIds.push(existingSyncPos.sleeveId);
      }
    } else if (sameSideStrategySleeves.length > 1) {
      // Multiple virtual sleeves share this symbol on the same side
      const virtualTotalQty = sameSideStrategySleeves.reduce((sum, p) => sum + p.qty, 0);
      const tolerance = Math.max(1e-6, remote.size * 0.01);

      for (const sleevePos of sameSideStrategySleeves) {
        const scaledQty =
          remote.size + tolerance < virtualTotalQty && virtualTotalQty > 0
            ? roundTo((sleevePos.qty / virtualTotalQty) * remote.size, 8)
            : sleevePos.qty;
        const next = buildSyncedPositionFromRemote({
          id: sleevePos.id,
          accountId,
          accountName,
          sleeveId: sleevePos.sleeveId,
          engine: sleevePos.engine,
          remote,
          qtyOverride: scaledQty,
          existing: sleevePos,
          nowMs,
        });
        toUpsert.push(next);
        if (hasMaterialPositionChange(sleevePos, next)) {
          updatedCount += 1;
        }
      }

      const residualQty = roundTo(remote.size - virtualTotalQty, 8);
      if (residualQty > tolerance) {
        const nextResidual = buildSyncedPositionFromRemote({
          id: existingSyncPos?.id ?? crypto.randomUUID(),
          accountId,
          accountName,
          sleeveId: syncSleeveId,
          engine: 'EXCHANGE_SYNC',
          remote,
          qtyOverride: residualQty,
          existing: existingSyncPos,
          nowMs,
        });
        toUpsert.push(nextResidual);
        if (existingSyncPos) {
          if (hasMaterialPositionChange(existingSyncPos, nextResidual)) {
            updatedCount += 1;
          }
        } else {
          importedCount += 1;
        }
      } else if (existingSyncPos) {
        toDeleteSleeveIds.push(existingSyncPos.sleeveId);
      }
    } else {
      // No local strategy sleeve holds this side -> import or update BYBIT_SYNC_<SYMBOL>
      const nextSync = buildSyncedPositionFromRemote({
        id: existingSyncPos?.id ?? crypto.randomUUID(),
        accountId,
        accountName,
        sleeveId: syncSleeveId,
        engine: 'EXCHANGE_SYNC',
        remote,
        existing: existingSyncPos,
        nowMs,
      });
      toUpsert.push(nextSync);
      if (existingSyncPos) {
        if (hasMaterialPositionChange(existingSyncPos, nextSync)) {
          updatedCount += 1;
        }
      } else {
        importedCount += 1;
      }
    }
  }

  // 2. Remove local positions that no longer exist on Bybit
  for (const [symbol, locals] of localBySymbol.entries()) {
    if (activeRemoteBySymbol.has(symbol)) continue;
    for (const pos of locals) {
      toDeleteSleeveIds.push(pos.sleeveId);
      closedCount += 1;
      if (knownSleeveIds.has(pos.sleeveId)) {
        sleeveSideUpdates.push({ sleeveId: pos.sleeveId, currentSide: null });
      }
    }
  }

  return {
    toUpsert,
    toDeleteSleeveIds,
    sleeveSideUpdates,
    importedCount,
    updatedCount,
    closedCount,
    activeRemoteCount: activeRemoteBySymbol.size,
  };
}

export interface LiveBaselineDecision {
  syncStartingEquity: boolean;
  syncDayStartEquity: boolean;
  syncSleeveAllocations: boolean;
}

/**
 * Decides whether a freshly pulled live Bybit equity value should baseline
 * `startingEquity`, `dayStartEquity`, and un-traded sleeve allocations so that
 * live accounts don't show bogus daily PnL against the $25,000 paper default.
 */
export function shouldSyncLiveEquityBaseline(params: {
  mode: TradingMode;
  liveEquityUsdt: number;
  initialPaperEquity: number;
  startingEquity: number;
  dayStartEquity: number;
  tradeCount: number;
  hadPriorLiveWalletSnapshot: boolean;
}): LiveBaselineDecision {
  if (params.mode === 'PAPER' || !Number.isFinite(params.liveEquityUsdt) || params.liveEquityUsdt <= 0) {
    return {
      syncStartingEquity: false,
      syncDayStartEquity: false,
      syncSleeveAllocations: false,
    };
  }

  const stillOnPaperDefault =
    Math.abs(params.startingEquity - params.initialPaperEquity) < 0.01 &&
    Math.abs(params.dayStartEquity - params.initialPaperEquity) < 0.01;

  if (params.tradeCount === 0 && (!params.hadPriorLiveWalletSnapshot || stillOnPaperDefault)) {
    return {
      syncStartingEquity: true,
      syncDayStartEquity: true,
      syncSleeveAllocations: true,
    };
  }

  return {
    syncStartingEquity: false,
    syncDayStartEquity: false,
    syncSleeveAllocations: false,
  };
}

/**
 * Formats a concise, human-readable refresh summary message for single or multi-account pulls.
 */
export function formatPortfolioRefreshSummaryMessage(
  results: readonly AccountPortfolioRefreshResult[]
): string {
  if (results.length === 0) {
    return 'No accounts configured to refresh.';
  }

  if (results.length === 1) {
    return results[0].message;
  }

  const okCount = results.filter((r) => r.ok).length;
  const failCount = results.length - okCount;
  const totalPositions = results.reduce((sum, r) => sum + r.openPositionCount, 0);

  if (failCount === 0) {
    return `Refreshed ${okCount} account${okCount === 1 ? '' : 's'} (${totalPositions} open position${totalPositions === 1 ? '' : 's'}).`;
  }
  if (okCount === 0) {
    return `Failed to refresh ${failCount} account${failCount === 1 ? '' : 's'}. Check Bybit credentials or connectivity.`;
  }
  return `Refreshed ${okCount}/${results.length} accounts (${failCount} failed).`;
}
