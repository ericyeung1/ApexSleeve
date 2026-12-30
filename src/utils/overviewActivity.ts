import type {
  ScannedCoinItem,
  StrategyActionRecord,
} from '../../shared/schemas/trading';
import type {
  UtaActionRecord,
  UtaPortfolioStateResponse,
  UtaScannedCoinItem,
} from '../../shared/schemas/utaPortfolioSpec';

export type ActivityEngineSource = 'SINGLE' | 'UTA_7';
export type OverviewEngineFilter = 'ALL' | ActivityEngineSource;
export type OverviewCategoryFilter = 'ALL' | 'SCAN' | 'TRADE' | 'REBALANCE' | 'RISK_SKIP';

export interface UnifiedScannedCoinRow {
  rank: number | null;
  symbol: string;
  sleeveOrContext: string | null;
  price: number | null;
  metricText: string;
  decision: string;
  reason: string;
}

export interface UnifiedOverviewActivityItem {
  key: string;
  id: number;
  source: ActivityEngineSource;
  timestamp: number;
  accountId: string;
  accountLabel: string;
  accountMeta: string;
  strategyLabel: string;
  timeframe: string | null;
  category: string;
  actionType: string;
  actionLabel: string;
  outcome: string;
  symbol: string | null;
  side: string | null;
  scannedCount: number;
  passedCount: number;
  symbolsScanned: string[];
  summary: string;
  scannedCoins: UnifiedScannedCoinRow[];
  details: Record<string, unknown> | null;
}

export function formatActionTypeLabel(actionType: string): string {
  return actionType
    .replace(/_/g, ' ')
    .toLowerCase()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export function formatUtaAccountLabel(utaState: UtaPortfolioStateResponse | null): {
  accountId: string;
  accountLabel: string;
  accountMeta: string;
} {
  if (!utaState) {
    return {
      accountId: 'uta-isolated',
      accountLabel: 'UTA 7-Engine Isolated',
      accountMeta: 'portfolio.v1',
    };
  }
  const sub = utaState.spec.subaccount;
  const label =
    sub.subaccountLabel.trim() ||
    sub.dedicatedSubaccountId.trim() ||
    'UTA Dedicated (Unbound)';
  const modeLabel =
    utaState.spec.mode === 'BACKTEST_ONLY' ? 'BACKTEST' : utaState.spec.mode;
  return {
    accountId: sub.linkedApexAccountId || sub.dedicatedSubaccountId || 'uta-isolated',
    accountLabel: label,
    accountMeta: `${modeLabel} · portfolio.v1`,
  };
}

function mapSingleScannedCoin(coin: ScannedCoinItem): UnifiedScannedCoinRow {
  const parts: string[] = [];
  if (coin.ret24hPct !== null && coin.ret24hPct !== undefined && Number.isFinite(coin.ret24hPct)) {
    const sign = coin.ret24hPct > 0 ? '+' : '';
    parts.push(`24h ${sign}${coin.ret24hPct.toFixed(2)}%`);
  }
  if (coin.funding24hPct !== null && coin.funding24hPct !== undefined && Number.isFinite(coin.funding24hPct)) {
    const sign = coin.funding24hPct > 0 ? '+' : '';
    parts.push(`Fund ${sign}${coin.funding24hPct.toFixed(3)}%`);
  }
  return {
    rank: coin.rank ?? null,
    symbol: coin.symbol,
    sleeveOrContext: null,
    price: coin.price ?? null,
    metricText: parts.length > 0 ? parts.join(' · ') : '—',
    decision: coin.decision,
    reason: coin.reason || coin.signal || '—',
  };
}

function mapUtaScannedCoin(coin: UtaScannedCoinItem): UnifiedScannedCoinRow {
  return {
    rank: coin.rank ?? null,
    symbol: coin.symbol,
    sleeveOrContext: coin.sleeveId ?? null,
    price: coin.price ?? null,
    metricText: coin.metricLabel ?? '—',
    decision: coin.decision,
    reason: coin.reason ?? '—',
  };
}

export function normalizeSingleStrategyAction(
  action: StrategyActionRecord
): UnifiedOverviewActivityItem {
  return {
    key: `single:${action.id}`,
    id: action.id,
    source: 'SINGLE',
    timestamp: action.timestamp,
    accountId: action.accountId,
    accountLabel: action.accountName || action.accountId,
    accountMeta: 'strategy.v1',
    strategyLabel: action.strategyName,
    timeframe: action.timeframe ?? null,
    category: action.category,
    actionType: action.actionType,
    actionLabel: formatActionTypeLabel(action.actionType),
    outcome: action.outcome,
    symbol: action.symbol ?? null,
    side: action.side ?? null,
    scannedCount: action.scannedCount,
    passedCount: action.passedCount,
    symbolsScanned: action.symbolsScanned ?? [],
    summary: action.summary,
    scannedCoins: (action.scannedCoins ?? []).map(mapSingleScannedCoin),
    details: action.details ?? null,
  };
}

export function normalizeUtaAction(
  action: UtaActionRecord,
  utaState: UtaPortfolioStateResponse | null
): UnifiedOverviewActivityItem {
  const acct = formatUtaAccountLabel(utaState);
  const sleeveLabel =
    action.sleeveId === 'PORTFOLIO'
      ? 'BY_FULL_INV_D (Portfolio)'
      : `BY_FULL_INV_D · ${action.sleeveId}`;
  return {
    key: `uta:${action.id}`,
    id: action.id,
    source: 'UTA_7',
    timestamp: action.timestamp,
    accountId: acct.accountId,
    accountLabel: acct.accountLabel,
    accountMeta: `${action.mode} · portfolio.v1`,
    strategyLabel: sleeveLabel,
    timeframe: action.timeframe ?? null,
    category: action.category,
    actionType: action.actionType,
    actionLabel: formatActionTypeLabel(action.actionType),
    outcome: action.outcome,
    symbol: action.symbol ?? null,
    side: action.side ?? null,
    scannedCount: action.scannedCount,
    passedCount: action.passedCount,
    symbolsScanned: action.symbolsScanned ?? [],
    summary: action.summary,
    scannedCoins: (action.scannedCoins ?? []).map(mapUtaScannedCoin),
    details: action.details ?? null,
  };
}

export function matchesOverviewCategoryFilter(
  item: UnifiedOverviewActivityItem,
  filter: OverviewCategoryFilter
): boolean {
  if (filter === 'ALL') return true;
  if (filter === 'SCAN') {
    return item.category === 'SCAN' || item.category === 'EVALUATION';
  }
  if (filter === 'TRADE') {
    return (
      item.category === 'ENTRY' ||
      item.category === 'EXIT' ||
      item.category === 'PYRAMID_ADD'
    );
  }
  if (filter === 'REBALANCE') {
    return item.category === 'REBALANCE' || item.category === 'CONFIG';
  }
  return (
    item.category === 'SKIPPED' ||
    item.category === 'RISK' ||
    item.outcome === 'SKIPPED' ||
    item.outcome === 'BLOCKED' ||
    item.outcome === 'FAILED'
  );
}

export function mergeAndFilterOverviewActivity(params: {
  singleActions: readonly StrategyActionRecord[];
  utaActions: readonly UtaActionRecord[];
  utaState: UtaPortfolioStateResponse | null;
  engineFilter: OverviewEngineFilter;
  categoryFilter: OverviewCategoryFilter;
  selectedAccountId: string;
  isConsolidated: boolean;
  limit?: number;
}): UnifiedOverviewActivityItem[] {
  const {
    singleActions,
    utaActions,
    utaState,
    engineFilter,
    categoryFilter,
    selectedAccountId,
    isConsolidated,
    limit = 30,
  } = params;

  const items: UnifiedOverviewActivityItem[] = [];

  if (engineFilter === 'ALL' || engineFilter === 'SINGLE') {
    for (const action of singleActions) {
      if (!isConsolidated && selectedAccountId !== 'ALL' && action.accountId !== selectedAccountId) {
        continue;
      }
      items.push(normalizeSingleStrategyAction(action));
    }
  }

  if (engineFilter === 'ALL' || engineFilter === 'UTA_7') {
    const linkedId = utaState?.spec.subaccount.linkedApexAccountId ?? null;
    const includeUta =
      engineFilter === 'UTA_7' ||
      isConsolidated ||
      selectedAccountId === 'ALL' ||
      (linkedId !== null && linkedId === selectedAccountId);
    if (includeUta) {
      for (const action of utaActions) {
        items.push(normalizeUtaAction(action, utaState));
      }
    }
  }

  return items
    .filter((item) => matchesOverviewCategoryFilter(item, categoryFilter))
    .sort((a, b) => b.timestamp - a.timestamp || b.id - a.id)
    .slice(0, limit);
}

export function formatActivityScope(item: UnifiedOverviewActivityItem): string {
  if (item.scannedCount > 0) {
    const sample = item.symbolsScanned.slice(0, 3).map((s) => s.replace(/USDT$/, ''));
    const extra = item.symbolsScanned.length > 3 ? ` +${item.symbolsScanned.length - 3}` : '';
    const passText = item.passedCount > 0 ? ` (${item.passedCount} pass)` : '';
    return `${item.scannedCount} scanned${passText}${sample.length > 0 ? ` · ${sample.join(', ')}${extra}` : ''}`;
  }
  if (item.symbol) {
    return item.side ? `${item.symbol} · ${item.side}` : item.symbol;
  }
  return 'Portfolio';
}
