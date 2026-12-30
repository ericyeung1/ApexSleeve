import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Download,
  Radar,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import type {
  ScannedCoinItem,
  StrategyActionCategory,
  StrategyActionHistoryResponse,
  StrategyActionOutcome,
  StrategyActionRecord,
} from '../../shared/schemas/trading';

interface StrategyActionHistoryPanelProps {
  selectedAccountId: string;
  targetAccountId: string;
  isConsolidated: boolean;
  latestAction: StrategyActionRecord | null;
  onTriggerScanSnapshot: (
    accountId?: string
  ) => Promise<{ ok: boolean; error?: string; data?: { ok: boolean; action: StrategyActionRecord } }>;
}

const CATEGORY_FILTERS: Array<{ id: StrategyActionCategory | 'ALL'; label: string }> = [
  { id: 'ALL', label: 'All' },
  { id: 'SCAN', label: 'Scans' },
  { id: 'EVALUATION', label: 'Evaluations' },
  { id: 'ENTRY', label: 'Entries' },
  { id: 'EXIT', label: 'Exits' },
  { id: 'SKIPPED', label: 'Skipped' },
  { id: 'REBALANCE', label: 'Rebalances' },
  { id: 'RISK', label: 'Risk' },
  { id: 'CONFIG', label: 'Config' },
];

const OUTCOME_FILTERS: Array<{ id: StrategyActionOutcome | 'ALL'; label: string }> = [
  { id: 'ALL', label: 'All Outcomes' },
  { id: 'EXECUTED', label: 'Executed' },
  { id: 'SCANNED', label: 'Scanned' },
  { id: 'SKIPPED', label: 'Skipped' },
  { id: 'HOLD', label: 'Hold' },
  { id: 'BLOCKED', label: 'Blocked' },
  { id: 'FAILED', label: 'Failed' },
];

function formatTimestampUtc(ts: number): string {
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

function formatCoinPrice(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (value >= 1000) return `$${value.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
  if (value >= 1) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(6)}`;
}

function formatPct(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(digits)}%`;
}

function getCategoryColorClass(category: StrategyActionCategory): string {
  switch (category) {
    case 'ENTRY':
      return 'text-semantic-green';
    case 'EXIT':
      return 'text-semantic-amber';
    case 'RISK':
      return 'text-semantic-red';
    case 'SCAN':
    case 'REBALANCE':
      return 'text-accent-primary';
    case 'SKIPPED':
      return 'text-text-secondary';
    default:
      return 'text-text-primary';
  }
}

function getOutcomeColorClass(outcome: StrategyActionOutcome): string {
  switch (outcome) {
    case 'EXECUTED':
      return 'text-semantic-green';
    case 'SCANNED':
      return 'text-accent-primary';
    case 'SKIPPED':
    case 'HOLD':
      return 'text-text-secondary';
    case 'BLOCKED':
      return 'text-semantic-amber';
    case 'FAILED':
      return 'text-semantic-red';
  }
}

function getDecisionColorClass(decision: string): string {
  const upper = decision.toUpperCase();
  if (upper.includes('ENTER') || upper.includes('SELECTED') || upper.includes('BUY') || upper.includes('SHORT')) {
    return 'text-semantic-green';
  }
  if (upper.includes('EXIT') || upper.includes('CLOSE') || upper.includes('STOP')) {
    return 'text-semantic-amber';
  }
  if (upper.includes('SKIP') || upper.includes('REJECT') || upper.includes('BLOCK') || upper.includes('FAIL')) {
    return 'text-semantic-red';
  }
  return 'text-text-secondary';
}

function formatActionTypeLabel(actionType: string): string {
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

function formatDetailValue(val: unknown): string {
  if (val === null || val === undefined) return '—';
  if (typeof val === 'boolean') return val ? 'Yes' : 'No';
  if (typeof val === 'number') {
    return Number.isInteger(val) ? String(val) : val.toFixed(4);
  }
  if (typeof val === 'string') return val;
  if (Array.isArray(val)) return val.map((v) => String(v)).join(', ');
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

function formatCoinsPreview(action: StrategyActionRecord): string {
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

const ScannedCoinsTable: React.FC<{ coins: ScannedCoinItem[] }> = ({ coins }) => {
  const [coinFilter, setCoinFilter] = useState('');

  const filtered = useMemo(() => {
    const q = coinFilter.trim().toUpperCase();
    if (!q) return coins;
    return coins.filter(
      (c) =>
        c.symbol.toUpperCase().includes(q) ||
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
              <th className="px-2.5 py-2 font-medium text-right">Price</th>
              <th className="px-2.5 py-2 font-medium text-right">24h %</th>
              <th className="px-2.5 py-2 font-medium text-right">24h Vol</th>
              <th className="px-2.5 py-2 font-medium text-right">Spread</th>
              <th className="px-2.5 py-2 font-medium text-right">24h Fund</th>
              <th className="px-2.5 py-2 font-medium">Decision</th>
              <th className="px-2.5 py-2 font-medium">Reason</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border-subtle/70 font-mono tabular-nums">
            {filtered.map((coin, idx) => (
              <tr key={`${coin.symbol}-${idx}`} className="hover:bg-surface-hover/40">
                <td className="px-2.5 py-1.5 text-text-muted">{coin.rank ?? idx + 1}</td>
                <td className="px-2.5 py-1.5 font-semibold text-text-primary whitespace-nowrap">
                  {coin.symbol}
                </td>
                <td className="px-2.5 py-1.5 text-right text-text-secondary whitespace-nowrap">
                  {formatCoinPrice(coin.price)}
                </td>
                <td
                  className={`px-2.5 py-1.5 text-right whitespace-nowrap ${
                    coin.ret24hPct === null || coin.ret24hPct === undefined
                      ? 'text-text-muted'
                      : coin.ret24hPct >= 0
                        ? 'text-semantic-green'
                        : 'text-semantic-red'
                  }`}
                >
                  {formatPct(coin.ret24hPct, 2)}
                </td>
                <td className="px-2.5 py-1.5 text-right text-text-secondary whitespace-nowrap">
                  {formatCompactMoney(coin.turnover24hUsdt)}
                </td>
                <td className="px-2.5 py-1.5 text-right text-text-secondary whitespace-nowrap">
                  {coin.spreadBps !== null && coin.spreadBps !== undefined
                    ? `${coin.spreadBps.toFixed(1)}bp`
                    : '—'}
                </td>
                <td className="px-2.5 py-1.5 text-right text-text-secondary whitespace-nowrap">
                  {formatPct(coin.funding24hPct, 3)}
                </td>
                <td
                  className={`px-2.5 py-1.5 font-semibold whitespace-nowrap ${getDecisionColorClass(
                    coin.decision
                  )}`}
                >
                  {coin.decision}
                </td>
                <td className="px-2.5 py-1.5 font-sans text-text-secondary max-w-xs break-words">
                  {coin.reason || coin.signal || '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};

export const StrategyActionHistoryPanel: React.FC<StrategyActionHistoryPanelProps> = ({
  selectedAccountId,
  targetAccountId,
  isConsolidated,
  latestAction,
  onTriggerScanSnapshot,
}) => {
  const [data, setData] = useState<StrategyActionHistoryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [category, setCategory] = useState<StrategyActionCategory | 'ALL'>('ALL');
  const [outcome, setOutcome] = useState<StrategyActionOutcome | 'ALL'>('ALL');
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [scanning, setScanning] = useState(false);
  const [notice, setNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setAppliedSearch(searchInput.trim());
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const fetchHistory = useCallback(async () => {
    setError(null);
    const params = new URLSearchParams();
    params.set('accountId', selectedAccountId || 'ALL');
    params.set('limit', '200');
    if (category !== 'ALL') params.set('category', category);
    if (outcome !== 'ALL') params.set('outcome', outcome);
    if (appliedSearch) params.set('search', appliedSearch);

    try {
      const res = await fetch(`/api/strategy-actions?${params.toString()}`);
      if (!res.ok) {
        throw new Error(`Failed to load action history (${res.status})`);
      }
      const json = (await res.json()) as StrategyActionHistoryResponse;
      setData(json);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to fetch strategy action history');
    } finally {
      setLoading(false);
    }
  }, [selectedAccountId, category, outcome, appliedSearch]);

  useEffect(() => {
    setLoading(true);
    void fetchHistory();
  }, [fetchHistory]);

  // Merge live WebSocket action:append records seamlessly
  useEffect(() => {
    if (!latestAction) return;
    if (selectedAccountId !== 'ALL' && latestAction.accountId !== selectedAccountId) return;

    const matchesCategory = category === 'ALL' || latestAction.category === category;
    const matchesOutcome = outcome === 'ALL' || latestAction.outcome === outcome;
    const q = appliedSearch.toUpperCase();
    const matchesSearch =
      !q ||
      latestAction.summary.toUpperCase().includes(q) ||
      (latestAction.symbol ?? '').toUpperCase().includes(q) ||
      latestAction.actionType.toUpperCase().includes(q) ||
      latestAction.symbolsScanned.some((s) => s.toUpperCase().includes(q));

    setData((prev) => {
      if (!prev) return prev;
      if (prev.actions.some((a) => a.id === latestAction.id)) return prev;

      const nextStats = {
        ...prev.stats,
        totalEvents: prev.stats.totalEvents + 1,
        scansCount:
          prev.stats.scansCount +
          (latestAction.category === 'SCAN' || latestAction.category === 'EVALUATION' ? 1 : 0),
        entriesCount: prev.stats.entriesCount + (latestAction.category === 'ENTRY' ? 1 : 0),
        exitsCount: prev.stats.exitsCount + (latestAction.category === 'EXIT' ? 1 : 0),
        skippedCount:
          prev.stats.skippedCount +
          (latestAction.category === 'SKIPPED' ||
          latestAction.outcome === 'SKIPPED' ||
          latestAction.outcome === 'BLOCKED'
            ? 1
            : 0),
        rebalancesCount:
          prev.stats.rebalancesCount + (latestAction.category === 'REBALANCE' ? 1 : 0),
        riskCount: prev.stats.riskCount + (latestAction.category === 'RISK' ? 1 : 0),
        lastActionAt: Math.max(prev.stats.lastActionAt ?? 0, latestAction.timestamp),
      };

      if (!matchesCategory || !matchesOutcome || !matchesSearch) {
        return { ...prev, stats: nextStats };
      }

      return {
        ...prev,
        total: prev.total + 1,
        stats: nextStats,
        actions: [latestAction, ...prev.actions].slice(0, 200),
      };
    });
  }, [latestAction, selectedAccountId, category, outcome, appliedSearch]);

  const handleRunScanSnapshot = async () => {
    setScanning(true);
    setNotice(null);
    const res = await onTriggerScanSnapshot(targetAccountId);
    setScanning(false);
    if (res.ok && res.data?.action) {
      setNotice({
        type: 'ok',
        text: `Live scan captured (${res.data.action.scannedCount} coins evaluated).`,
      });
      setExpandedId(res.data.action.id);
      void fetchHistory();
    } else if (res.error) {
      setNotice({ type: 'err', text: res.error });
    }
  };

  const handleExportCsv = () => {
    if (!data || data.actions.length === 0) return;
    const headers = [
      'Timestamp (UTC)',
      'Account',
      'Strategy',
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
      a.accountName,
      a.strategyName,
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
    a.download = `strategy-action-history-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const stats = data?.stats;
  const actions = data?.actions ?? [];

  return (
    <div className="space-y-4" data-testid="strategy-action-history-panel">
      {/* Top KPI Strip */}
      <section className="grid grid-cols-2 sm:grid-cols-5 gap-3">
        <div className="rounded-lg border border-border-subtle bg-surface-elevated px-3.5 py-3">
          <div className="text-[11px] text-text-muted">Tracked Actions</div>
          <div className="mt-1 font-mono text-lg font-semibold tabular-nums text-text-primary">
            {stats ? stats.totalEvents.toLocaleString() : '—'}
          </div>
          <div className="text-[11px] font-mono text-text-muted">
            {stats?.lastActionAt ? `Last ${formatTimestampUtc(stats.lastActionAt)} UTC` : 'No events yet'}
          </div>
        </div>

        <div className="rounded-lg border border-border-subtle bg-surface-elevated px-3.5 py-3">
          <div className="text-[11px] text-text-muted">Scans &amp; Evals</div>
          <div className="mt-1 font-mono text-lg font-semibold tabular-nums text-accent-primary">
            {stats ? stats.scansCount.toLocaleString() : '—'}
          </div>
          <div className="text-[11px] text-text-muted">Universe &amp; candle passes</div>
        </div>

        <div className="rounded-lg border border-border-subtle bg-surface-elevated px-3.5 py-3">
          <div className="text-[11px] text-text-muted">Entries / Exits</div>
          <div className="mt-1 font-mono text-lg font-semibold tabular-nums text-text-primary">
            <span className="text-semantic-green">{stats ? stats.entriesCount : '—'}</span>
            <span className="text-text-muted mx-1">/</span>
            <span className="text-semantic-amber">{stats ? stats.exitsCount : '—'}</span>
          </div>
          <div className="text-[11px] text-text-muted">Executed trade lifecycle</div>
        </div>

        <div className="rounded-lg border border-border-subtle bg-surface-elevated px-3.5 py-3">
          <div className="text-[11px] text-text-muted">Skipped / Risk</div>
          <div className="mt-1 font-mono text-lg font-semibold tabular-nums text-text-primary">
            <span>{stats ? stats.skippedCount : '—'}</span>
            <span className="text-text-muted mx-1">/</span>
            <span className={stats && stats.riskCount > 0 ? 'text-semantic-red' : 'text-text-secondary'}>
              {stats ? stats.riskCount : '—'}
            </span>
          </div>
          <div className="text-[11px] text-text-muted">Filtered &amp; guardrail events</div>
        </div>

        <div className="col-span-2 sm:col-span-1 rounded-lg border border-border-subtle bg-surface-elevated px-3.5 py-3">
          <div className="text-[11px] text-text-muted">Coins Scanned</div>
          <div className="mt-1 font-mono text-lg font-semibold tabular-nums text-text-primary">
            {stats ? stats.uniqueCoinsScanned.toLocaleString() : '—'}
          </div>
          <div className="text-[11px] text-text-muted">Unique symbols inspected</div>
        </div>
      </section>

      {/* Toolbar & Filters */}
      <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
          <div className="space-y-0.5">
            <h3 className="text-sm font-semibold text-text-primary">
              Strategy Action &amp; Coin Scan History
            </h3>
            <p className="text-xs text-text-secondary">
              Click any row to inspect the full list of scanned coins, filter pass/fail reasons, and
              execution details.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void handleRunScanSnapshot()}
              disabled={scanning}
              data-testid="strategy-scan-now-btn"
              className="inline-flex items-center justify-center gap-1.5 rounded-md bg-accent-primary px-3 py-1.5 text-xs font-semibold text-white hover:bg-accent-primary-hover disabled:opacity-50 min-h-[36px] whitespace-nowrap shrink-0"
            >
              <Radar
                className={`h-3.5 w-3.5 ${scanning ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>{scanning ? 'Scanning...' : 'Scan Now'}</span>
            </button>

            <button
              type="button"
              onClick={() => void fetchHistory()}
              disabled={loading}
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
              onClick={handleExportCsv}
              disabled={actions.length === 0}
              className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-1.5 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover disabled:opacity-40 min-h-[36px] whitespace-nowrap shrink-0"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Export CSV</span>
            </button>
          </div>
        </div>

        {notice && (
          <div
            role="status"
            className={`rounded-md border px-3 py-2 text-xs flex items-center justify-between gap-2 ${
              notice.type === 'ok'
                ? 'border-semantic-green/40 bg-semantic-green-muted/25 text-semantic-green'
                : 'border-semantic-red/40 bg-semantic-red-muted/25 text-semantic-red'
            }`}
          >
            <span>{notice.text}</span>
            <button
              type="button"
              onClick={() => setNotice(null)}
              aria-label="Dismiss message"
              className="rounded p-0.5 hover:bg-surface-hover"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        )}

        {/* Category Filter Tabs + Search + Outcome Select */}
        <div className="flex flex-col xl:flex-row xl:items-center gap-2.5 pt-1 border-t border-border-subtle">
          <div
            role="tablist"
            aria-label="Filter by action category"
            className="flex flex-nowrap items-center gap-1 overflow-x-auto no-scrollbar rounded-md border border-border-subtle bg-surface p-1"
          >
            {CATEGORY_FILTERS.map((item) => {
              const active = category === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setCategory(item.id)}
                  className={`rounded px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 min-h-[30px] ${
                    active
                      ? 'bg-accent-primary text-white'
                      : 'text-text-secondary hover:text-text-primary hover:bg-surface-hover'
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </div>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 xl:ml-auto">
            <select
              aria-label="Filter by outcome"
              value={outcome}
              onChange={(e) => setOutcome(e.target.value as StrategyActionOutcome | 'ALL')}
              className="rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs text-text-primary min-h-[36px]"
            >
              {OUTCOME_FILTERS.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </select>

            <div className="relative flex-1 sm:w-60">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-text-muted"
                aria-hidden="true"
              />
              <input
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Search coin, action, or reason..."
                aria-label="Search strategy actions"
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

        {/* History List */}
        {error ? (
          <div className="rounded-md border border-semantic-red/40 bg-semantic-red-muted/25 px-4 py-3 text-xs text-semantic-red flex items-center justify-between gap-3">
            <span>{error}</span>
            <button
              type="button"
              onClick={() => void fetchHistory()}
              className="rounded border border-semantic-red/50 px-2.5 py-1 font-medium hover:bg-semantic-red-muted/40"
            >
              Retry
            </button>
          </div>
        ) : loading && !data ? (
          <div className="space-y-2 py-2">
            {[1, 2, 3, 4].map((n) => (
              <div
                key={n}
                className="h-11 rounded-md border border-border-subtle bg-surface animate-pulse"
              />
            ))}
          </div>
        ) : actions.length === 0 ? (
          <div className="rounded-md border border-border-subtle bg-surface px-5 py-8 text-center space-y-3">
            <div className="text-sm font-medium text-text-primary">
              No strategy actions match the current filters
            </div>
            <p className="text-xs text-text-secondary max-w-md mx-auto">
              Actions are automatically recorded on every universe scan, closed candle evaluation,
              rebalance, entry, exit, and risk check. You can also capture a live coin scan right
              now.
            </p>
            <div className="flex items-center justify-center gap-2 pt-1">
              {(category !== 'ALL' || outcome !== 'ALL' || appliedSearch) && (
                <button
                  type="button"
                  onClick={() => {
                    setCategory('ALL');
                    setOutcome('ALL');
                    setSearchInput('');
                  }}
                  className="rounded-md border border-border-strong bg-surface-elevated px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-surface-hover"
                >
                  Clear Filters
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleRunScanSnapshot()}
                disabled={scanning}
                className="inline-flex items-center gap-1.5 rounded-md bg-accent-primary px-3 py-1.5 text-xs font-semibold text-white hover:bg-accent-primary-hover disabled:opacity-50"
              >
                <Radar className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Run Live Scan Snapshot</span>
              </button>
            </div>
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
                    {isConsolidated && (
                      <th className="px-3 py-2.5 font-medium whitespace-nowrap">Account</th>
                    )}
                    <th className="px-3 py-2.5 font-medium whitespace-nowrap">Strategy</th>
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
                            {formatTimestampUtc(action.timestamp)}
                          </td>
                          {isConsolidated && (
                            <td className="px-3 py-2.5 text-text-secondary whitespace-nowrap">
                              {action.accountName}
                            </td>
                          )}
                          <td className="px-3 py-2.5 whitespace-nowrap">
                            <span className="font-medium text-text-primary">
                              {action.strategyName}
                            </span>
                            {action.timeframe && (
                              <span className="ml-1.5 font-mono text-[11px] text-text-muted">
                                · {action.timeframe}
                              </span>
                            )}
                          </td>
                          <td className="px-3 py-2.5 whitespace-nowrap">
                            <span
                              className={`font-mono text-[11px] font-semibold ${getCategoryColorClass(
                                action.category
                              )}`}
                            >
                              {action.category}
                            </span>
                            <span className="text-text-muted mx-1">·</span>
                            <span className="text-text-secondary">
                              {formatActionTypeLabel(action.actionType)}
                            </span>
                          </td>
                          <td className="px-3 py-2.5 font-mono text-[11px] text-text-primary whitespace-nowrap">
                            {formatCoinsPreview(action)}
                          </td>
                          <td
                            className={`px-3 py-2.5 font-mono text-[11px] font-semibold whitespace-nowrap ${getOutcomeColorClass(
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
                            <td
                              colSpan={isConsolidated ? 8 : 7}
                              className="px-4 py-3.5 space-y-3 border-t border-border-subtle/60"
                            >
                              <div className="text-xs text-text-primary leading-relaxed">
                                {action.summary}
                              </div>

                              {action.scannedCoins.length > 0 && (
                                <ScannedCoinsTable coins={action.scannedCoins} />
                              )}

                              {action.details && Object.keys(action.details).length > 0 && (
                                <div className="space-y-1.5">
                                  <div className="text-[11px] font-semibold uppercase tracking-wide text-text-muted">
                                    Event Details
                                  </div>
                                  <dl className="grid grid-cols-2 sm:grid-cols-4 gap-x-4 gap-y-2 rounded-md border border-border-subtle bg-surface px-3 py-2.5 text-xs">
                                    {Object.entries(action.details).map(([key, value]) => (
                                      <div key={key} className="min-w-0">
                                        <dt className="text-[10px] text-text-muted truncate">
                                          {key}
                                        </dt>
                                        <dd className="font-mono text-[11px] text-text-primary break-words">
                                          {formatDetailValue(value)}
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

            {/* Mobile Stacked Cards */}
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
                          <span className={`font-semibold ${getCategoryColorClass(action.category)}`}>
                            {action.category}
                          </span>
                          <span className="text-text-muted">·</span>
                          <span className={`font-semibold ${getOutcomeColorClass(action.outcome)}`}>
                            {action.outcome}
                          </span>
                        </div>
                        <span className="text-text-muted tabular-nums shrink-0">
                          {formatTimestampUtc(action.timestamp)}
                        </span>
                      </div>

                      <div className="text-xs font-medium text-text-primary">
                        {formatActionTypeLabel(action.actionType)}
                        <span className="text-text-muted font-normal"> · {action.strategyName}</span>
                      </div>

                      <div className="text-xs text-text-secondary break-words">{action.summary}</div>

                      <div className="flex items-center justify-between text-[11px] font-mono text-text-muted">
                        <span className="truncate">{formatCoinsPreview(action)}</span>
                        <span className="shrink-0 ml-2">
                          {isExpanded ? 'Hide details' : 'Inspect'}
                        </span>
                      </div>
                    </button>

                    {isExpanded && (
                      <div className="pt-2 border-t border-border-subtle/70 space-y-3">
                        {action.scannedCoins.length > 0 && (
                          <ScannedCoinsTable coins={action.scannedCoins} />
                        )}
                        {action.details && Object.keys(action.details).length > 0 && (
                          <dl className="grid grid-cols-2 gap-2 text-xs">
                            {Object.entries(action.details).map(([key, value]) => (
                              <div key={key} className="min-w-0">
                                <dt className="text-[10px] text-text-muted truncate">{key}</dt>
                                <dd className="font-mono text-[11px] text-text-primary break-words">
                                  {formatDetailValue(value)}
                                </dd>
                              </div>
                            ))}
                          </dl>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="flex items-center justify-between text-[11px] font-mono text-text-muted">
              <span>
                Showing {actions.length} of {data?.total ?? actions.length} matching records
              </span>
              <span>Live updates active</span>
            </div>
          </>
        )}
      </section>
    </div>
  );
};
