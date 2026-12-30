import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Download,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import type {
  UtaActionCategory,
  UtaActionHistoryResponse,
  UtaActionRecord,
  UtaScannedCoinItem,
  UtaSleeveId,
} from '../../shared/schemas/utaPortfolioSpec';

interface UtaActionHistoryPanelProps {
  onRunPaperEval: () => Promise<void>;
  evaluatingPaper: boolean;
  refreshSignal: number;
}

const SLEEVE_FILTERS: Array<{ id: UtaSleeveId | 'PORTFOLIO' | 'ALL'; label: string }> = [
  { id: 'ALL', label: 'All Sleeves' },
  { id: 'PORTFOLIO', label: 'Portfolio' },
  { id: 'TREND_L', label: 'TREND_L' },
  { id: 'FLSH_R2', label: 'FLSH_R2' },
  { id: 'FLSH_Z25', label: 'FLSH_Z25' },
  { id: 'IDLS_V3', label: 'IDLS_V3' },
  { id: 'PFADE', label: 'PFADE' },
  { id: 'XS_14D', label: 'XS_14D' },
  { id: 'SPOT_BTC', label: 'SPOT_BTC' },
];

const CATEGORY_FILTERS: Array<{ id: UtaActionCategory | 'ALL'; label: string }> = [
  { id: 'ALL', label: 'All' },
  { id: 'SCAN', label: 'Scans' },
  { id: 'ENTRY', label: 'Entries' },
  { id: 'PYRAMID_ADD', label: 'Adds' },
  { id: 'EXIT', label: 'Exits' },
  { id: 'SKIPPED', label: 'Skipped' },
  { id: 'REBALANCE', label: 'Rebalances' },
  { id: 'RISK', label: 'Risk' },
];

function formatUtc(ts: number): string {
  const d = new Date(ts);
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const min = String(d.getUTCMinutes()).padStart(2, '0');
  const sec = String(d.getUTCSeconds()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${min}:${sec}`;
}

function formatCompactMoney(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `$${(value / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `$${(value / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `$${(value / 1_000).toFixed(0)}k`;
  return `$${value.toFixed(0)}`;
}

function formatPrice(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (value >= 1000) return `$${value.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
  if (value >= 1) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(6)}`;
}

function getCategoryClass(category: UtaActionCategory): string {
  switch (category) {
    case 'ENTRY':
    case 'PYRAMID_ADD':
      return 'text-semantic-green';
    case 'EXIT':
      return 'text-semantic-amber';
    case 'RISK':
      return 'text-semantic-red';
    case 'SCAN':
    case 'REBALANCE':
      return 'text-accent-primary';
    default:
      return 'text-text-secondary';
  }
}

function getOutcomeClass(outcome: UtaActionRecord['outcome']): string {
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
  if (upper.includes('ENTER') || upper.includes('ADD') || upper.includes('LONG') || upper.includes('SHORT')) {
    return 'text-semantic-green';
  }
  if (upper.includes('EXIT') || upper.includes('CLOSE') || upper.includes('REBAL')) {
    return 'text-semantic-amber';
  }
  if (upper.includes('SKIP') || upper.includes('REJECT') || upper.includes('BLOCK')) {
    return 'text-semantic-red';
  }
  return 'text-text-secondary';
}

function formatActionLabel(actionType: string): string {
  return actionType
    .replace(/_/g, ' ')
    .toLowerCase()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function csvSafeCell(value: unknown): string {
  const raw = String(value ?? '');
  const sanitized = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${sanitized.replace(/"/g, '""')}"`;
}

function formatCoinsPreview(action: UtaActionRecord): string {
  if (action.scannedCount > 0) {
    const sample = action.symbolsScanned.slice(0, 3).map((s) => s.replace(/USDT$/, ''));
    const extra = action.symbolsScanned.length > 3 ? ` +${action.symbolsScanned.length - 3}` : '';
    const passText = action.passedCount > 0 ? ` (${action.passedCount} pass)` : '';
    return `${action.scannedCount} scanned${passText}${sample.length > 0 ? ` · ${sample.join(', ')}${extra}` : ''}`;
  }
  if (action.symbol) {
    return action.side ? `${action.symbol} · ${action.side}` : action.symbol;
  }
  return '—';
}

const UtaScannedCoinsTable: React.FC<{ coins: UtaScannedCoinItem[] }> = ({ coins }) => {
  const [coinFilter, setCoinFilter] = useState('');

  const filtered = useMemo(() => {
    const q = coinFilter.trim().toUpperCase();
    if (!q) return coins;
    return coins.filter(
      (c) =>
        c.symbol.toUpperCase().includes(q) ||
        (c.sleeveId ?? '').toUpperCase().includes(q) ||
        c.decision.toUpperCase().includes(q) ||
        (c.reason ?? '').toUpperCase().includes(q)
    );
  }, [coins, coinFilter]);

  if (coins.length === 0) return null;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-[11px] font-semibold uppercase tracking-wide text-text-muted">
          Scanned Coins ({filtered.length}
          {filtered.length !== coins.length ? ` of ${coins.length}` : ''})
        </div>
        {coins.length > 10 && (
          <div className="relative w-full sm:w-52">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-text-muted"
              aria-hidden="true"
            />
            <input
              type="text"
              value={coinFilter}
              onChange={(e) => setCoinFilter(e.target.value)}
              placeholder="Filter scanned coins..."
              className="w-full rounded-md border border-border-strong bg-surface pl-8 pr-2.5 py-1 text-xs text-text-primary placeholder:text-text-muted focus:border-accent-primary focus:outline-none"
            />
          </div>
        )}
      </div>

      <div className="overflow-x-auto rounded-md border border-border-subtle bg-surface">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-border-subtle text-[11px] text-text-muted">
            <tr>
              <th className="px-2.5 py-2 font-medium">#</th>
              <th className="px-2.5 py-2 font-medium">Coin</th>
              <th className="px-2.5 py-2 font-medium">Sleeve</th>
              <th className="px-2.5 py-2 font-medium text-right">Price</th>
              <th className="px-2.5 py-2 font-medium text-right">Turnover</th>
              <th className="px-2.5 py-2 font-medium">Metric</th>
              <th className="px-2.5 py-2 font-medium">Decision</th>
              <th className="px-2.5 py-2 font-medium">Reason</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border-subtle/70 font-mono tabular-nums">
            {filtered.map((coin, idx) => (
              <tr key={`${coin.symbol}-${coin.sleeveId ?? 'any'}-${idx}`} className="hover:bg-surface-hover/40">
                <td className="px-2.5 py-1.5 text-text-muted">{coin.rank ?? idx + 1}</td>
                <td className="px-2.5 py-1.5 font-semibold text-text-primary whitespace-nowrap">
                  {coin.symbol}
                </td>
                <td className="px-2.5 py-1.5 text-text-secondary whitespace-nowrap">
                  {coin.sleeveId ?? '—'}
                </td>
                <td className="px-2.5 py-1.5 text-right text-text-secondary whitespace-nowrap">
                  {formatPrice(coin.price)}
                </td>
                <td className="px-2.5 py-1.5 text-right text-text-secondary whitespace-nowrap">
                  {formatCompactMoney(coin.turnoverUsdt)}
                </td>
                <td className="px-2.5 py-1.5 text-text-secondary whitespace-nowrap">
                  {coin.metricLabel ?? '—'}
                </td>
                <td
                  className={`px-2.5 py-1.5 font-semibold whitespace-nowrap ${getDecisionClass(
                    coin.decision
                  )}`}
                >
                  {coin.decision}
                </td>
                <td className="px-2.5 py-1.5 font-sans text-text-secondary max-w-xs break-words">
                  {coin.reason ?? '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};

export const UtaActionHistoryPanel: React.FC<UtaActionHistoryPanelProps> = ({
  onRunPaperEval,
  evaluatingPaper,
  refreshSignal,
}) => {
  const [data, setData] = useState<UtaActionHistoryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sleeveFilter, setSleeveFilter] = useState<UtaSleeveId | 'PORTFOLIO' | 'ALL'>('ALL');
  const [categoryFilter, setCategoryFilter] = useState<UtaActionCategory | 'ALL'>('ALL');
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [expandedId, setExpandedId] = useState<number | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setAppliedSearch(searchInput.trim());
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const fetchActions = useCallback(async () => {
    setError(null);
    const params = new URLSearchParams();
    params.set('limit', '200');
    if (sleeveFilter !== 'ALL') params.set('sleeveId', sleeveFilter);
    if (categoryFilter !== 'ALL') params.set('category', categoryFilter);
    if (appliedSearch) params.set('search', appliedSearch);

    try {
      const res = await fetch(`/api/uta-portfolio/actions?${params.toString()}`);
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const json = (await res.json()) as UtaActionHistoryResponse;
      setData(json);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load UTA action history');
    } finally {
      setLoading(false);
    }
  }, [sleeveFilter, categoryFilter, appliedSearch]);

  useEffect(() => {
    setLoading(true);
    void fetchActions();
  }, [fetchActions, refreshSignal]);

  const handleExportCsv = () => {
    if (!data || data.actions.length === 0) return;
    const headers = [
      'Timestamp (UTC)',
      'Mode',
      'Sleeve',
      'Timeframe',
      'Category',
      'Action',
      'Outcome',
      'Symbol',
      'Side',
      'Scanned Count',
      'Passed Count',
      'Coins Scanned',
      'Summary',
    ];
    const rows = data.actions.map((a) => [
      new Date(a.timestamp).toISOString(),
      a.mode,
      a.sleeveId,
      a.timeframe ?? '',
      a.category,
      a.actionType,
      a.outcome,
      a.symbol ?? '',
      a.side ?? '',
      a.scannedCount,
      a.passedCount,
      a.symbolsScanned.join(' '),
      a.summary,
    ]);
    const csv = [headers, ...rows].map((row) => row.map(csvSafeCell).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `uta-7engine-action-history-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const stats = data?.stats;
  const actions = data?.actions ?? [];

  return (
    <div className="space-y-4" data-testid="uta-action-history-panel">
      {/* KPI Strip */}
      <section className="grid grid-cols-2 sm:grid-cols-5 gap-3">
        <div className="rounded-lg border border-border-subtle bg-surface-elevated px-3.5 py-3">
          <div className="text-[11px] text-text-muted">UTA Events Logged</div>
          <div className="mt-1 font-mono text-lg font-semibold tabular-nums text-text-primary">
            {stats ? stats.totalEvents.toLocaleString() : '—'}
          </div>
          <div className="text-[11px] font-mono text-text-muted">
            {stats?.lastActionAt ? `Last ${formatUtc(stats.lastActionAt)} UTC` : 'No events yet'}
          </div>
        </div>

        <div className="rounded-lg border border-border-subtle bg-surface-elevated px-3.5 py-3">
          <div className="text-[11px] text-text-muted">4H / 1D Scans</div>
          <div className="mt-1 font-mono text-lg font-semibold tabular-nums text-accent-primary">
            {stats ? stats.scansCount.toLocaleString() : '—'}
          </div>
          <div className="text-[11px] text-text-muted">Universe evaluations</div>
        </div>

        <div className="rounded-lg border border-border-subtle bg-surface-elevated px-3.5 py-3">
          <div className="text-[11px] text-text-muted">Entries / Exits</div>
          <div className="mt-1 font-mono text-lg font-semibold tabular-nums text-text-primary">
            <span className="text-semantic-green">{stats ? stats.entriesCount : '—'}</span>
            <span className="text-text-muted mx-1">/</span>
            <span className="text-semantic-amber">{stats ? stats.exitsCount : '—'}</span>
          </div>
          <div className="text-[11px] text-text-muted">Includes pyramid adds</div>
        </div>

        <div className="rounded-lg border border-border-subtle bg-surface-elevated px-3.5 py-3">
          <div className="text-[11px] text-text-muted">Rebalances / Risk</div>
          <div className="mt-1 font-mono text-lg font-semibold tabular-nums text-text-primary">
            <span>{stats ? stats.rebalancesCount : '—'}</span>
            <span className="text-text-muted mx-1">/</span>
            <span className={stats && stats.riskCount > 0 ? 'text-semantic-red' : 'text-text-secondary'}>
              {stats ? stats.riskCount : '—'}
            </span>
          </div>
          <div className="text-[11px] text-text-muted">Spot BTC, XS_14D &amp; safety</div>
        </div>

        <div className="col-span-2 sm:col-span-1 rounded-lg border border-border-subtle bg-surface-elevated px-3.5 py-3">
          <div className="text-[11px] text-text-muted">Coins Scanned</div>
          <div className="mt-1 font-mono text-lg font-semibold tabular-nums text-text-primary">
            {stats ? stats.uniqueCoinsScanned.toLocaleString() : '—'}
          </div>
          <div className="text-[11px] text-text-muted">Isolated UTA history</div>
        </div>
      </section>

      {/* Controls & Action Log */}
      <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
          <div className="space-y-0.5">
            <h3 className="text-sm font-semibold text-text-primary">
              UTA 7-Engine Action &amp; Scan History
            </h3>
            <p className="text-xs text-text-secondary">
              Tracks every 4H &amp; 1D coin scan, sleeve signal evaluation, pyramid add, exit,
              SPOT_BTC/XS_14D rebalance, and emergency flatten in isolated{' '}
              <span className="font-mono text-text-primary">uta_portfolio_actions</span> storage.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={evaluatingPaper}
              onClick={() => void onRunPaperEval().then(() => void fetchActions())}
              className="inline-flex items-center justify-center gap-1.5 rounded-md bg-accent-primary px-3 py-1.5 text-xs font-semibold text-white hover:bg-accent-primary-hover disabled:opacity-50 min-h-[36px] whitespace-nowrap shrink-0"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${evaluatingPaper ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>{evaluatingPaper ? 'Evaluating...' : 'Run Paper Scan'}</span>
            </button>

            <button
              type="button"
              disabled={loading}
              onClick={() => void fetchActions()}
              className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-surface-hover disabled:opacity-50 min-h-[36px] whitespace-nowrap shrink-0"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>Refresh</span>
            </button>

            <button
              type="button"
              disabled={actions.length === 0}
              onClick={handleExportCsv}
              className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-1.5 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover disabled:opacity-40 min-h-[36px] whitespace-nowrap shrink-0"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Export CSV</span>
            </button>
          </div>
        </div>

        {/* Filters */}
        <div className="flex flex-col xl:flex-row xl:items-center gap-2.5 pt-1 border-t border-border-subtle">
          <div
            role="tablist"
            aria-label="Filter UTA actions by category"
            className="flex flex-nowrap items-center gap-1 overflow-x-auto no-scrollbar rounded-md border border-border-subtle bg-surface p-1"
          >
            {CATEGORY_FILTERS.map((cat) => {
              const active = categoryFilter === cat.id;
              return (
                <button
                  key={cat.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setCategoryFilter(cat.id)}
                  className={`rounded px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 min-h-[30px] ${
                    active
                      ? 'bg-accent-primary text-white'
                      : 'text-text-secondary hover:text-text-primary hover:bg-surface-hover'
                  }`}
                >
                  {cat.label}
                </button>
              );
            })}
          </div>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 xl:ml-auto">
            <select
              aria-label="Filter by UTA sleeve"
              value={sleeveFilter}
              onChange={(e) =>
                setSleeveFilter(e.target.value as UtaSleeveId | 'PORTFOLIO' | 'ALL')
              }
              className="rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-mono text-text-primary min-h-[36px]"
            >
              {SLEEVE_FILTERS.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>

            <div className="relative flex-1 sm:w-56">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-text-muted"
                aria-hidden="true"
              />
              <input
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Search coin or sleeve action..."
                aria-label="Search UTA actions"
                className="w-full rounded-md border border-border-strong bg-surface pl-8 pr-7 py-1.5 text-xs text-text-primary placeholder:text-text-muted focus:border-accent-primary focus:outline-none min-h-[36px]"
              />
              {searchInput && (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => setSearchInput('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-text-muted hover:text-text-primary"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Content */}
        {error ? (
          <div className="rounded-md border border-semantic-red/40 bg-semantic-red-muted/25 px-4 py-3 text-xs text-semantic-red flex items-center justify-between gap-3">
            <span>Unable to load UTA action history: {error}</span>
            <button
              type="button"
              onClick={() => void fetchActions()}
              className="rounded border border-semantic-red/50 px-2.5 py-1 font-medium hover:bg-semantic-red-muted/40"
            >
              Retry
            </button>
          </div>
        ) : loading && !data ? (
          <div className="space-y-2 py-2">
            {[1, 2, 3].map((n) => (
              <div
                key={n}
                className="h-11 rounded-md border border-border-subtle bg-surface animate-pulse"
              />
            ))}
          </div>
        ) : actions.length === 0 ? (
          <div className="rounded-md border border-border-subtle bg-surface px-5 py-8 text-center space-y-3">
            <div className="text-sm font-medium text-text-primary">
              No UTA 7-Engine actions recorded yet
            </div>
            <p className="text-xs text-text-secondary max-w-md mx-auto">
              Run a paper evaluation snapshot or wait for the next 4H / 00:00 UTC rebalance cycle to
              record scanned coins, entries, pyramid adds, exits, and collateral rebalances.
            </p>
            <button
              type="button"
              disabled={evaluatingPaper}
              onClick={() => void onRunPaperEval().then(() => void fetchActions())}
              className="inline-flex items-center gap-1.5 rounded-md bg-accent-primary px-3 py-1.5 text-xs font-semibold text-white hover:bg-accent-primary-hover disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${evaluatingPaper ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>Run Paper Scan Now</span>
            </button>
          </div>
        ) : (
          <>
            {/* Desktop Table */}
            <div className="hidden md:block overflow-x-auto rounded-md border border-border-subtle bg-surface">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border-subtle text-[11px] text-text-muted">
                  <tr>
                    <th className="w-8 px-2 py-2.5" aria-label="Expand" />
                    <th className="px-3 py-2.5 font-medium whitespace-nowrap">Time (UTC)</th>
                    <th className="px-3 py-2.5 font-medium whitespace-nowrap">Sleeve</th>
                    <th className="px-3 py-2.5 font-medium whitespace-nowrap">Action</th>
                    <th className="px-3 py-2.5 font-medium whitespace-nowrap">Coins / Scope</th>
                    <th className="px-3 py-2.5 font-medium whitespace-nowrap">Outcome</th>
                    <th className="px-3 py-2.5 font-medium">Summary</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-subtle/80">
                  {actions.map((action) => {
                    const isExpanded = expandedId === action.id;
                    const hasDetails =
                      action.scannedCoins.length > 0 ||
                      (action.details && Object.keys(action.details).length > 0);
                    return (
                      <React.Fragment key={action.id}>
                        <tr
                          onClick={() => setExpandedId(isExpanded ? null : action.id)}
                          className={`cursor-pointer transition-colors ${
                            isExpanded ? 'bg-surface-hover/60' : 'hover:bg-surface-hover/40'
                          }`}
                        >
                          <td className="px-2 py-2.5 text-text-muted">
                            {hasDetails ? (
                              isExpanded ? (
                                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                              ) : (
                                <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                              )
                            ) : null}
                          </td>
                          <td className="px-3 py-2.5 font-mono tabular-nums text-text-secondary whitespace-nowrap">
                            {formatUtc(action.timestamp)}
                          </td>
                          <td className="px-3 py-2.5 font-mono whitespace-nowrap">
                            <span className="font-semibold text-text-primary">{action.sleeveId}</span>
                            {action.timeframe && (
                              <span className="ml-1.5 text-[11px] text-text-muted">
                                · {action.timeframe}
                              </span>
                            )}
                          </td>
                          <td className="px-3 py-2.5 whitespace-nowrap">
                            <span
                              className={`font-mono text-[11px] font-semibold ${getCategoryClass(
                                action.category
                              )}`}
                            >
                              {action.category}
                            </span>
                            <span className="text-text-muted mx-1">·</span>
                            <span className="text-text-secondary">
                              {formatActionLabel(action.actionType)}
                            </span>
                          </td>
                          <td className="px-3 py-2.5 font-mono text-[11px] text-text-primary whitespace-nowrap">
                            {formatCoinsPreview(action)}
                          </td>
                          <td
                            className={`px-3 py-2.5 font-mono text-[11px] font-semibold whitespace-nowrap ${getOutcomeClass(
                              action.outcome
                            )}`}
                          >
                            {action.outcome}
                          </td>
                          <td className="px-3 py-2.5 text-text-secondary max-w-md truncate">
                            {action.summary}
                          </td>
                        </tr>

                        {isExpanded && (
                          <tr className="bg-surface-elevated/70">
                            <td colSpan={7} className="px-4 py-3.5 space-y-3 border-t border-border-subtle/60">
                              <div className="text-xs text-text-primary leading-relaxed">
                                {action.summary}
                              </div>

                              {action.scannedCoins.length > 0 && (
                                <UtaScannedCoinsTable coins={action.scannedCoins} />
                              )}

                              {action.details && Object.keys(action.details).length > 0 && (
                                <div className="space-y-1.5">
                                  <div className="text-[11px] font-semibold uppercase tracking-wide text-text-muted">
                                    Cycle Metadata
                                  </div>
                                  <dl className="grid grid-cols-2 sm:grid-cols-4 gap-x-4 gap-y-2 rounded-md border border-border-subtle bg-surface px-3 py-2.5 text-xs">
                                    {Object.entries(action.details).map(([k, v]) => (
                                      <div key={k} className="min-w-0">
                                        <dt className="text-[10px] text-text-muted truncate">{k}</dt>
                                        <dd className="font-mono text-[11px] text-text-primary break-words">
                                          {typeof v === 'object' && v !== null
                                            ? JSON.stringify(v)
                                            : String(v ?? '—')}
                                        </dd>
                                      </div>
                                    ))}
                                  </dl>
                                </div>
                              )}
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Mobile Cards */}
            <div className="md:hidden divide-y divide-border-subtle rounded-md border border-border-subtle bg-surface">
              {actions.map((action) => {
                const isExpanded = expandedId === action.id;
                return (
                  <div key={action.id} className="p-3.5 space-y-2">
                    <button
                      type="button"
                      onClick={() => setExpandedId(isExpanded ? null : action.id)}
                      className="w-full text-left space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2 text-[11px] font-mono">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="font-semibold text-text-primary">{action.sleeveId}</span>
                          <span className="text-text-muted">·</span>
                          <span className={`font-semibold ${getCategoryClass(action.category)}`}>
                            {action.category}
                          </span>
                        </div>
                        <span className="text-text-muted tabular-nums shrink-0">
                          {formatUtc(action.timestamp)}
                        </span>
                      </div>
                      <div className="text-xs text-text-secondary break-words">{action.summary}</div>
                      <div className="flex items-center justify-between text-[11px] font-mono text-text-muted">
                        <span className="truncate">{formatCoinsPreview(action)}</span>
                        <span className={`shrink-0 ml-2 font-semibold ${getOutcomeClass(action.outcome)}`}>
                          {action.outcome}
                        </span>
                      </div>
                    </button>

                    {isExpanded && (
                      <div className="pt-2 border-t border-border-subtle/70 space-y-3">
                        {action.scannedCoins.length > 0 && (
                          <UtaScannedCoinsTable coins={action.scannedCoins} />
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="text-[11px] font-mono text-text-muted">
              Showing {actions.length} of {data?.total ?? actions.length} UTA action records
            </div>
          </>
        )}
      </section>
    </div>
  );
};
