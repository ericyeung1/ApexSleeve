import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Radar, RefreshCw } from 'lucide-react';
import type {
  AuthStatus,
  StrategyActionHistoryResponse,
  StrategyActionRecord,
} from '../../shared/schemas/trading';
import type {
  UtaActionHistoryResponse,
  UtaActionRecord,
  UtaPortfolioStateResponse,
} from '../../shared/schemas/utaPortfolioSpec';
import {
  formatActivityScope,
  mergeAndFilterOverviewActivity,
  type OverviewCategoryFilter,
  type OverviewEngineFilter,
  type UnifiedOverviewActivityItem,
} from '../utils/overviewActivity';

interface OverviewStrategyActivityPanelProps {
  selectedAccountId: string;
  targetAccountId: string;
  isConsolidated: boolean;
  latestStrategyAction: StrategyActionRecord | null;
  authStatus?: AuthStatus;
  onAuthorizedGet?: <T = unknown>(
    url: string
  ) => Promise<{ ok: boolean; error?: string; needsAuth?: boolean; data?: T }>;
  onTriggerScanSnapshot?: (
    accountId?: string
  ) => Promise<{ ok: boolean; error?: string; data?: { ok: boolean; action: StrategyActionRecord } }>;
  onOpenFullHistory: (engine: 'single' | 'portfolio') => void;
}

const ENGINE_FILTERS: Array<{ id: OverviewEngineFilter; label: string }> = [
  { id: 'ALL', label: 'All Engines' },
  { id: 'SINGLE', label: 'Single-Strategy' },
  { id: 'UTA_7', label: 'UTA 7-Engine' },
];

const CATEGORY_FILTERS: Array<{ id: OverviewCategoryFilter; label: string }> = [
  { id: 'ALL', label: 'All' },
  { id: 'SCAN', label: 'Scans' },
  { id: 'TRADE', label: 'Trades' },
  { id: 'REBALANCE', label: 'Rebalances' },
  { id: 'RISK_SKIP', label: 'Skipped & Risk' },
];

function formatUtcTimestamp(ts: number): string {
  const d = new Date(ts);
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const min = String(d.getUTCMinutes()).padStart(2, '0');
  const sec = String(d.getUTCSeconds()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${min}:${sec}`;
}

function formatCoinPrice(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  if (value >= 1000) return `$${value.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
  if (value >= 1) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(6)}`;
}

function getCategoryClass(category: string): string {
  switch (category) {
    case 'ENTRY':
    case 'PYRAMID_ADD':
      return 'text-semantic-green';
    case 'EXIT':
      return 'text-semantic-amber';
    case 'RISK':
      return 'text-semantic-red';
    case 'SCAN':
    case 'EVALUATION':
    case 'REBALANCE':
      return 'text-accent-primary';
    default:
      return 'text-text-secondary';
  }
}

function getOutcomeClass(outcome: string): string {
  switch (outcome) {
    case 'EXECUTED':
      return 'text-semantic-green';
    case 'SCANNED':
      return 'text-accent-primary';
    case 'BLOCKED':
      return 'text-semantic-amber';
    case 'FAILED':
      return 'text-semantic-red';
    default:
      return 'text-text-secondary';
  }
}

function getDecisionClass(decision: string): string {
  const upper = decision.toUpperCase();
  if (
    upper.includes('ENTER') ||
    upper.includes('SELECTED') ||
    upper.includes('ADD') ||
    upper.includes('BUY') ||
    upper.includes('LONG') ||
    upper.includes('SHORT')
  ) {
    return 'text-semantic-green';
  }
  if (upper.includes('EXIT') || upper.includes('CLOSE') || upper.includes('REBAL')) {
    return 'text-semantic-amber';
  }
  if (
    upper.includes('SKIP') ||
    upper.includes('REJECT') ||
    upper.includes('BLOCK') ||
    upper.includes('FAIL')
  ) {
    return 'text-semantic-red';
  }
  return 'text-text-secondary';
}

function formatDetailVal(val: unknown): string {
  if (val === null || val === undefined) return '—';
  if (typeof val === 'boolean') return val ? 'Yes' : 'No';
  if (typeof val === 'number') return Number.isInteger(val) ? String(val) : val.toFixed(4);
  if (typeof val === 'string') return val;
  if (Array.isArray(val)) return val.map((v) => String(v)).join(', ');
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

export const OverviewStrategyActivityPanel: React.FC<OverviewStrategyActivityPanelProps> = ({
  selectedAccountId,
  targetAccountId,
  isConsolidated,
  latestStrategyAction,
  authStatus,
  onAuthorizedGet,
  onTriggerScanSnapshot,
  onOpenFullHistory,
}) => {
  const [singleActions, setSingleActions] = useState<StrategyActionRecord[]>([]);
  const [utaActions, setUtaActions] = useState<UtaActionRecord[]>([]);
  const [utaState, setUtaState] = useState<UtaPortfolioStateResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [engineFilter, setEngineFilter] = useState<OverviewEngineFilter>('ALL');
  const [categoryFilter, setCategoryFilter] = useState<OverviewCategoryFilter>('ALL');
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);

  const fetchSeqRef = useRef(0);
  const canFetchProtectedUta = !(authStatus?.configured && !authStatus.authenticated);

  const fetchActivity = useCallback(async () => {
    const seq = ++fetchSeqRef.current;
    setError(null);
    const singleParams = new URLSearchParams();
    singleParams.set('accountId', selectedAccountId || 'ALL');
    singleParams.set('limit', '40');

    if (!canFetchProtectedUta) {
      setUtaActions([]);
      setUtaState(null);
    }

    try {
      const singlePromise = fetch(`/api/strategy-actions?${singleParams.toString()}`);

      let utaActionsData: UtaActionHistoryResponse | null = null;
      let utaStateData: UtaPortfolioStateResponse | null = null;
      let clearUtaAuth = !canFetchProtectedUta;
      let utaOk = false;

      if (canFetchProtectedUta) {
        if (onAuthorizedGet) {
          const [singleRes, actionsRes, stateRes] = await Promise.all([
            singlePromise,
            onAuthorizedGet<UtaActionHistoryResponse>('/api/uta-portfolio/actions?limit=40'),
            onAuthorizedGet<UtaPortfolioStateResponse>('/api/uta-portfolio/state'),
          ]);
          if (seq !== fetchSeqRef.current) return;
          if (actionsRes.needsAuth || stateRes.needsAuth) {
            clearUtaAuth = true;
          }
          if (actionsRes.ok && actionsRes.data) {
            utaActionsData = actionsRes.data;
            utaOk = true;
          }
          if (stateRes.ok && stateRes.data) {
            utaStateData = stateRes.data;
          }
          if (!singleRes.ok && !utaOk) {
            throw new Error(`Unable to load activity feed (${singleRes.status})`);
          }
          if (singleRes.ok) {
            const json = (await singleRes.json()) as StrategyActionHistoryResponse;
            if (seq !== fetchSeqRef.current) return;
            setSingleActions(json.actions ?? []);
          }
        } else {
          const [singleRes, utaActionsRes, utaStateRes] = await Promise.all([
            singlePromise,
            fetch('/api/uta-portfolio/actions?limit=40'),
            fetch('/api/uta-portfolio/state'),
          ]);
          if (seq !== fetchSeqRef.current) return;
          if (utaActionsRes.status === 401 || utaStateRes.status === 401) {
            clearUtaAuth = true;
          }
          if (!singleRes.ok && !utaActionsRes.ok) {
            throw new Error(`Unable to load activity feed (${singleRes.status})`);
          }
          if (singleRes.ok) {
            const json = (await singleRes.json()) as StrategyActionHistoryResponse;
            if (seq !== fetchSeqRef.current) return;
            setSingleActions(json.actions ?? []);
          }
          if (utaActionsRes.ok) {
            utaActionsData = (await utaActionsRes.json()) as UtaActionHistoryResponse;
            if (seq !== fetchSeqRef.current) return;
          }
          if (utaStateRes.ok) {
            utaStateData = (await utaStateRes.json()) as UtaPortfolioStateResponse;
            if (seq !== fetchSeqRef.current) return;
          }
        }
      } else {
        const singleRes = await singlePromise;
        if (seq !== fetchSeqRef.current) return;
        if (!singleRes.ok) {
          throw new Error(`Unable to load activity feed (${singleRes.status})`);
        }
        const json = (await singleRes.json()) as StrategyActionHistoryResponse;
        if (seq !== fetchSeqRef.current) return;
        setSingleActions(json.actions ?? []);
      }

      if (seq !== fetchSeqRef.current) return;
      if (clearUtaAuth) {
        setUtaActions([]);
        setUtaState(null);
      } else {
        if (utaActionsData) {
          setUtaActions(utaActionsData.actions ?? []);
        }
        if (utaStateData) {
          setUtaState(utaStateData);
        }
      }
    } catch (err) {
      if (seq !== fetchSeqRef.current) return;
      setError(err instanceof Error ? err.message : 'Unable to fetch recent strategy activity');
    } finally {
      if (seq === fetchSeqRef.current) {
        setLoading(false);
      }
    }
  }, [selectedAccountId, canFetchProtectedUta, onAuthorizedGet]);

  useEffect(() => {
    setLoading(true);
    void fetchActivity();
  }, [fetchActivity]);

  // Merge live WebSocket strategy action updates immediately into Overview
  useEffect(() => {
    if (!latestStrategyAction) return;
    if (!isConsolidated && selectedAccountId !== 'ALL' && latestStrategyAction.accountId !== selectedAccountId) {
      return;
    }
    setSingleActions((prev) => {
      if (prev.some((a) => a.id === latestStrategyAction.id)) return prev;
      return [latestStrategyAction, ...prev].slice(0, 40);
    });
  }, [latestStrategyAction, selectedAccountId, isConsolidated]);

  const items = useMemo(
    () =>
      mergeAndFilterOverviewActivity({
        singleActions,
        utaActions,
        utaState,
        engineFilter,
        categoryFilter,
        selectedAccountId,
        isConsolidated,
        limit: 15,
      }),
    [singleActions, utaActions, utaState, engineFilter, categoryFilter, selectedAccountId, isConsolidated]
  );

  const handleScanNow = async () => {
    if (!onTriggerScanSnapshot) return;
    setScanning(true);
    try {
      const res = await onTriggerScanSnapshot(targetAccountId);
      if (res.ok && res.data?.action) {
        setExpandedKey(`single:${res.data.action.id}`);
        void fetchActivity();
      }
    } finally {
      setScanning(false);
    }
  };

  const renderExpandedDetails = (item: UnifiedOverviewActivityItem) => (
    <div className="space-y-3">
      <p className="text-xs text-text-primary leading-relaxed">{item.summary}</p>

      {item.scannedCoins.length > 0 && (
        <div className="space-y-1.5">
          <div className="text-[11px] font-medium text-text-muted">
            Scanned Coins ({item.scannedCoins.length})
          </div>
          <div className="overflow-x-auto rounded-md border border-border-subtle bg-surface">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-border-subtle text-[11px] text-text-muted">
                <tr>
                  <th className="px-2.5 py-1.5 font-medium">#</th>
                  <th className="px-2.5 py-1.5 font-medium">Coin</th>
                  <th className="px-2.5 py-1.5 font-medium text-right">Price</th>
                  <th className="px-2.5 py-1.5 font-medium">Metrics</th>
                  <th className="px-2.5 py-1.5 font-medium">Decision</th>
                  <th className="px-2.5 py-1.5 font-medium">Reason</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle/70 font-mono tabular-nums">
                {item.scannedCoins.slice(0, 12).map((coin, idx) => (
                  <tr key={`${coin.symbol}-${idx}`} className="hover:bg-surface-hover/40">
                    <td className="px-2.5 py-1.5 text-text-muted">{coin.rank ?? idx + 1}</td>
                    <td className="px-2.5 py-1.5 font-semibold text-text-primary whitespace-nowrap">
                      {coin.symbol}
                      {coin.sleeveOrContext && (
                        <span className="ml-1.5 font-normal text-text-muted">
                          · {coin.sleeveOrContext}
                        </span>
                      )}
                    </td>
                    <td className="px-2.5 py-1.5 text-right text-text-secondary whitespace-nowrap">
                      {formatCoinPrice(coin.price)}
                    </td>
                    <td className="px-2.5 py-1.5 text-text-secondary whitespace-nowrap">
                      {coin.metricText}
                    </td>
                    <td
                      className={`px-2.5 py-1.5 font-semibold whitespace-nowrap ${getDecisionClass(
                        coin.decision
                      )}`}
                    >
                      {coin.decision}
                    </td>
                    <td className="px-2.5 py-1.5 font-sans text-text-secondary max-w-xs break-words">
                      {coin.reason}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {item.scannedCoins.length > 12 && (
            <button
              type="button"
              onClick={() => onOpenFullHistory(item.source === 'UTA_7' ? 'portfolio' : 'single')}
              className="text-[11px] font-medium text-accent-primary hover:underline"
            >
              View all {item.scannedCoins.length} scanned coins in full history
            </button>
          )}
        </div>
      )}

      {item.details && Object.keys(item.details).length > 0 && (
        <dl className="grid grid-cols-2 sm:grid-cols-4 gap-x-4 gap-y-2 rounded-md border border-border-subtle bg-surface px-3 py-2 text-xs">
          {Object.entries(item.details)
            .slice(0, 8)
            .map(([key, value]) => (
              <div key={key} className="min-w-0">
                <dt className="text-[10px] text-text-muted truncate">{key}</dt>
                <dd className="font-mono text-[11px] text-text-primary break-words">
                  {formatDetailVal(value)}
                </dd>
              </div>
            ))}
        </dl>
      )}
    </div>
  );

  return (
    <section
      aria-label="Recent strategy activity"
      data-testid="overview-strategy-activity"
      className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-3"
    >
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-2.5">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-text-primary">Recent Strategy Activity</h2>
          <p className="text-xs text-text-muted">
            Account, running strategy, and actions performed across live scans, entries, exits, and rebalances
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {onTriggerScanSnapshot && (
            <button
              type="button"
              disabled={scanning}
              onClick={() => void handleScanNow()}
              data-testid="overview-scan-now-btn"
              className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-1.5 text-xs font-medium text-text-primary hover:border-accent-primary hover:bg-surface-hover disabled:opacity-50 transition-colors whitespace-nowrap min-h-[34px]"
            >
              <Radar
                className={`h-3.5 w-3.5 text-accent-primary ${scanning ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>{scanning ? 'Scanning...' : 'Scan Now'}</span>
            </button>
          )}

          <button
            type="button"
            disabled={loading}
            onClick={() => void fetchActivity()}
            className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover disabled:opacity-50 transition-colors whitespace-nowrap min-h-[34px]"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>Refresh</span>
          </button>

          <button
            type="button"
            onClick={() => onOpenFullHistory(engineFilter === 'UTA_7' ? 'portfolio' : 'single')}
            data-testid="overview-open-full-history-btn"
            className="text-xs font-medium text-accent-primary hover:underline whitespace-nowrap px-1"
          >
            Full History
          </button>
        </div>
      </div>

      {/* Filter Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-2 border-t border-border-subtle">
        <div
          role="tablist"
          aria-label="Filter activity by engine"
          className="inline-flex items-center gap-1 rounded-md border border-border-subtle bg-surface p-0.5 self-start"
        >
          {ENGINE_FILTERS.map((f) => {
            const active = engineFilter === f.id;
            return (
              <button
                key={f.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setEngineFilter(f.id)}
                className={`rounded px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 min-h-[28px] ${
                  active
                    ? 'bg-accent-primary text-white'
                    : 'text-text-secondary hover:text-text-primary hover:bg-surface-hover'
                }`}
              >
                {f.label}
              </button>
            );
          })}
        </div>

        <div
          role="tablist"
          aria-label="Filter activity by action type"
          className="flex flex-nowrap items-center gap-1 overflow-x-auto no-scrollbar rounded-md border border-border-subtle bg-surface p-0.5"
        >
          {CATEGORY_FILTERS.map((f) => {
            const active = categoryFilter === f.id;
            return (
              <button
                key={f.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setCategoryFilter(f.id)}
                className={`rounded px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 min-h-[28px] ${
                  active
                    ? 'bg-surface-hover text-text-primary'
                    : 'text-text-muted hover:text-text-primary'
                }`}
              >
                {f.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Feed Content */}
      {error ? (
        <div className="rounded-md border border-semantic-red/40 bg-semantic-red-muted/20 px-3.5 py-2.5 text-xs text-semantic-red flex items-center justify-between gap-3">
          <span>{error}</span>
          <button
            type="button"
            onClick={() => void fetchActivity()}
            className="rounded border border-semantic-red/50 px-2.5 py-1 font-medium hover:bg-semantic-red-muted/30"
          >
            Retry
          </button>
        </div>
      ) : loading && items.length === 0 ? (
        <div className="space-y-2 py-1">
          {[1, 2, 3, 4].map((n) => (
            <div
              key={n}
              className="h-11 rounded-md border border-border-subtle bg-surface animate-pulse"
            />
          ))}
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-md border border-border-subtle bg-surface px-4 py-6 text-center space-y-2.5">
          <div className="text-xs font-semibold text-text-primary">
            No strategy actions recorded yet for this view
          </div>
          <p className="text-xs text-text-muted max-w-md mx-auto">
            Every universe scan, candle evaluation, trade entry/exit, and rebalance appears here with its account and strategy.
          </p>
          <div className="flex items-center justify-center gap-2 pt-1">
            {(engineFilter !== 'ALL' || categoryFilter !== 'ALL') && (
              <button
                type="button"
                onClick={() => {
                  setEngineFilter('ALL');
                  setCategoryFilter('ALL');
                }}
                className="rounded-md border border-border-strong bg-surface-elevated px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-surface-hover"
              >
                Clear Filters
              </button>
            )}
            {onTriggerScanSnapshot && (
              <button
                type="button"
                disabled={scanning}
                onClick={() => void handleScanNow()}
                className="inline-flex items-center gap-1.5 rounded-md bg-accent-primary px-3 py-1.5 text-xs font-semibold text-white hover:bg-accent-primary-hover disabled:opacity-50"
              >
                <Radar className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Run Live Scan</span>
              </button>
            )}
          </div>
        </div>
      ) : (
        <>
          {/* Desktop Table: Time · Account · Strategy · Action Performed · Outcome */}
          <div className="hidden md:block">
            <table className="w-full table-fixed text-left border-collapse">
              <thead>
                <tr className="border-b border-border-subtle text-[11px] font-medium text-text-muted">
                  <th className="py-2 pr-1 w-[3%]" aria-label="Expand" />
                  <th className="py-2 px-2 w-[12%]">Time (UTC)</th>
                  <th className="py-2 px-2 w-[17%]">Account</th>
                  <th className="py-2 px-2 w-[21%]">Strategy</th>
                  <th className="py-2 px-2 w-[37%]">Action Performed</th>
                  <th className="py-2 pl-2 w-[10%] text-right">Outcome</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle/70 text-xs">
                {items.map((item) => {
                  const isExpanded = expandedKey === item.key;
                  const hasDetails =
                    item.scannedCoins.length > 0 ||
                    (item.details !== null && Object.keys(item.details).length > 0);
                  const scopeText = formatActivityScope(item);

                  return (
                    <React.Fragment key={item.key}>
                      <tr
                        onClick={() => setExpandedKey(isExpanded ? null : item.key)}
                        className={`cursor-pointer transition-colors ${
                          isExpanded ? 'bg-surface-hover/60' : 'hover:bg-surface-hover/40'
                        }`}
                      >
                        <td className="py-2.5 pr-1 text-text-muted align-top">
                          {hasDetails ? (
                            isExpanded ? (
                              <ChevronDown className="h-3.5 w-3.5 mt-0.5" aria-hidden="true" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5 mt-0.5" aria-hidden="true" />
                            )
                          ) : null}
                        </td>
                        <td className="py-2.5 px-2 font-mono text-[11px] tabular-nums text-text-secondary whitespace-nowrap align-top">
                          {formatUtcTimestamp(item.timestamp)}
                        </td>
                        <td className="py-2.5 px-2 truncate align-top">
                          <div className="font-semibold text-text-primary truncate">
                            {item.accountLabel}
                          </div>
                          <div className="text-[11px] font-mono text-text-muted truncate">
                            {item.accountMeta}
                          </div>
                        </td>
                        <td className="py-2.5 px-2 truncate align-top">
                          <div className="font-medium text-text-primary truncate">
                            {item.strategyLabel}
                          </div>
                          <div className="text-[11px] font-mono text-text-muted truncate">
                            {item.timeframe ? `${item.timeframe} · ` : ''}
                            {scopeText}
                          </div>
                        </td>
                        <td className="py-2.5 px-2 align-top min-w-0">
                          <div className="truncate">
                            <span
                              className={`font-mono text-[11px] font-semibold ${getCategoryClass(
                                item.category
                              )}`}
                            >
                              {item.category}
                            </span>
                            <span className="text-text-muted mx-1.5" aria-hidden="true">
                              ·
                            </span>
                            <span className="font-medium text-text-primary">
                              {item.actionLabel}
                            </span>
                          </div>
                          <div className="text-[11px] text-text-secondary truncate mt-0.5">
                            {item.summary}
                          </div>
                        </td>
                        <td
                          className={`py-2.5 pl-2 text-right font-mono text-[11px] font-semibold whitespace-nowrap align-top ${getOutcomeClass(
                            item.outcome
                          )}`}
                        >
                          {item.outcome}
                        </td>
                      </tr>

                      {isExpanded && (
                        <tr className="bg-surface/70">
                          <td colSpan={6} className="px-4 py-3 border-t border-border-subtle/60">
                            {renderExpandedDetails(item)}
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Mobile Stacked Cards */}
          <div className="md:hidden divide-y divide-border-subtle rounded-md border border-border-subtle bg-surface">
            {items.map((item) => {
              const isExpanded = expandedKey === item.key;
              return (
                <div key={item.key} className="p-3 space-y-2">
                  <button
                    type="button"
                    onClick={() => setExpandedKey(isExpanded ? null : item.key)}
                    className="w-full text-left space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px] font-mono">
                      <span className="font-semibold text-text-primary truncate">
                        {item.accountLabel}
                      </span>
                      <span className="text-text-muted tabular-nums shrink-0">
                        {formatUtcTimestamp(item.timestamp)}
                      </span>
                    </div>

                    <div className="text-xs font-medium text-text-primary truncate">
                      {item.strategyLabel}
                      {item.timeframe && (
                        <span className="text-text-muted font-mono text-[11px]">
                          {' '}
                          · {item.timeframe}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <div className="truncate">
                        <span
                          className={`font-mono font-semibold ${getCategoryClass(item.category)}`}
                        >
                          {item.category}
                        </span>
                        <span className="text-text-muted mx-1">·</span>
                        <span className="text-text-secondary">{item.actionLabel}</span>
                      </div>
                      <span
                        className={`font-mono font-semibold shrink-0 ${getOutcomeClass(
                          item.outcome
                        )}`}
                      >
                        {item.outcome}
                      </span>
                    </div>

                    <p className="text-xs text-text-secondary break-words">{item.summary}</p>
                  </button>

                  {isExpanded && (
                    <div className="pt-2 border-t border-border-subtle/70">
                      {renderExpandedDetails(item)}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="flex items-center justify-between text-[11px] font-mono text-text-muted">
            <span>Showing latest {items.length} actions · Click any row to inspect scanned coins</span>
            <span>{isConsolidated ? 'All accounts + UTA 7-Engine' : 'Scoped view'}</span>
          </div>
        </>
      )}
    </section>
  );
};
