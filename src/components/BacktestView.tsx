import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  FileJson,
  FolderOpen,
  RefreshCw,
  XCircle,
} from 'lucide-react';
import type {
  BacktestMetrics,
  BacktestOverview,
  BacktestRunDetail,
  BacktestRunSummary,
  NormalizedBacktestReport,
  NormalizedReportRow,
} from '../features/backtest/backtestService';
import { EmptyPanelState, ErrorRetryBanner } from './StateViews';

type SubTab = 'runs' | 'reports';
type SortKey = 'name' | 'oos_ret' | 'oos_sharpe' | 'oos_dd' | 'oos_pf' | 'full_cagr' | 'is_sharpe';

function fmtPct(v?: number | null, digits = 2): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  const sign = v > 0 ? '+' : '';
  return `${sign}${v.toFixed(digits)}%`;
}

function fmtNum(v?: number | null, digits = 2): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  return v.toFixed(digits);
}

function fmtWinRate(v?: number | null): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  return `${(v * 100).toFixed(1)}%`;
}

function pctColor(v?: number | null): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return 'text-text-muted';
  if (v > 0) return 'text-semantic-green';
  if (v < 0) return 'text-semantic-red';
  return 'text-text-secondary';
}

function VerdictBadge({ verdict }: { verdict: string }) {
  const isPass = verdict.toUpperCase() === 'PASS';
  return (
    <span
      className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-mono font-semibold ${
        isPass
          ? 'bg-semantic-green-muted text-semantic-green border-semantic-green/40'
          : 'bg-semantic-red-muted text-semantic-red border-semantic-red/40'
      }`}
    >
      {isPass ? (
        <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
      ) : (
        <XCircle className="h-3 w-3" aria-hidden="true" />
      )}
      {verdict}
    </span>
  );
}

function MetricsCard({ title, m }: { title: string; m?: BacktestMetrics }) {
  if (!m) return null;
  const cells = [
    { label: 'Return', value: fmtPct(m.ret_pct), cls: pctColor(m.ret_pct) },
    { label: 'CAGR', value: fmtPct(m.cagr_pct), cls: pctColor(m.cagr_pct) },
    { label: 'Sharpe', value: fmtNum(m.sharpe), cls: 'text-text-primary' },
    { label: 'Sortino', value: fmtNum(m.sortino), cls: 'text-text-primary' },
    { label: 'Max DD', value: fmtPct(m.max_dd_pct), cls: pctColor(m.max_dd_pct) },
    { label: 'PF', value: fmtNum(m.pf), cls: 'text-text-primary' },
    { label: 'Trades', value: m.trades != null ? String(m.trades) : '—', cls: 'text-text-primary' },
    { label: 'Win Rate', value: fmtWinRate(m.win_rate), cls: 'text-text-primary' },
  ];
  return (
    <div className="rounded-lg border border-border-subtle bg-surface p-3">
      <div className="text-[11px] font-medium text-text-muted mb-2">{title}</div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
        {cells.map((c) => (
          <div key={c.label}>
            <div className="text-[10px] text-text-muted">{c.label}</div>
            <div className={`font-mono text-xs font-semibold tabular-nums ${c.cls}`}>
              {c.value}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function YearlyGrid({ data }: { data?: Record<string, number> }) {
  if (!data) return null;
  const years = Object.keys(data).sort();
  if (years.length === 0) return null;
  return (
    <div className="rounded-lg border border-border-subtle bg-surface p-3">
      <div className="text-[11px] font-medium text-text-muted mb-2">Yearly Returns</div>
      <div className="flex flex-wrap gap-1.5">
        {years.map((yr) => {
          const val = data[yr];
          const bg =
            val >= 30
              ? 'bg-semantic-green/25 text-semantic-green border-semantic-green/40'
              : val > 0
                ? 'bg-semantic-green/10 text-semantic-green border-semantic-green/25'
                : val < 0
                  ? 'bg-semantic-red/15 text-semantic-red border-semantic-red/30'
                  : 'bg-surface-hover text-text-secondary border-border-subtle';
          return (
            <div
              key={yr}
              className={`rounded border px-2 py-1 text-center min-w-[68px] ${bg}`}
            >
              <div className="text-[10px] opacity-80 font-mono">{yr}</div>
              <div className="text-xs font-mono font-semibold tabular-nums">
                {fmtPct(val, 1)}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export const BacktestView: React.FC = () => {
  const [subTab, setSubTab] = useState<SubTab>('runs');
  const [overview, setOverview] = useState<BacktestOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [scanNotice, setScanNotice] = useState<{ type: 'ok' | 'warn'; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [runDetail, setRunDetail] = useState<BacktestRunDetail | null>(null);
  const [runLoading, setRunLoading] = useState(false);

  const [selectedReportFile, setSelectedReportFile] = useState<string | null>(null);
  const [report, setReport] = useState<NormalizedBacktestReport | null>(null);
  const [reportLoading, setReportLoading] = useState(false);
  const [sortKey, setSortKey] = useState<SortKey>('oos_sharpe');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [expandedRow, setExpandedRow] = useState<string | null>(null);

  const fetchOverview = useCallback(async (isManualScan = false) => {
    if (isManualScan) {
      setScanning(true);
      setScanNotice(null);
    } else {
      setLoading(true);
    }
    setError(null);
    try {
      const res = isManualScan
        ? await fetch('/api/backtests/scan', { method: 'POST', cache: 'no-store' })
        : await fetch('/api/backtests/overview', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as BacktestOverview & { sync_warning?: string };
      setOverview(data);
      setSelectedRunId((prev) => prev ?? (data.runs[0]?.run_id ?? null));
      setSelectedReportFile((prev) => {
        if (prev) return prev;
        const preferred =
          data.reports.find((r) => r.filename === 'final_verified_audit.json') ??
          data.reports[0];
        return preferred?.filename ?? null;
      });
      if (isManualScan) {
        const ts = new Date(data.last_scanned_at).toLocaleTimeString();
        if (data.sync_warning) {
          setScanNotice({
            type: 'warn',
            text: `Scanned ${ts} (${data.runs.length} runs, ${data.reports.length} reports) — ${data.sync_warning}`,
          });
        } else {
          setScanNotice({
            type: 'ok',
            text: `Scanned at ${ts} — ${data.runs.length} runs, ${data.reports.length} reports`,
          });
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to load backtest overview';
      if (isManualScan) {
        setScanNotice({ type: 'warn', text: `Scan failed: ${msg}` });
      } else {
        setError(msg);
      }
    } finally {
      setLoading(false);
      setScanning(false);
    }
  }, []);

  useEffect(() => {
    void fetchOverview(false);
  }, [fetchOverview]);

  useEffect(() => {
    if (!selectedRunId) {
      setRunDetail(null);
      return;
    }
    let cancelled = false;
    setRunLoading(true);
    fetch(`/api/backtests/runs/${encodeURIComponent(selectedRunId)}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: BacktestRunDetail) => {
        if (!cancelled) setRunDetail(d);
      })
      .catch(() => {
        if (!cancelled) setRunDetail(null);
      })
      .finally(() => {
        if (!cancelled) setRunLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedRunId]);

  useEffect(() => {
    if (!selectedReportFile) {
      setReport(null);
      return;
    }
    let cancelled = false;
    setReportLoading(true);
    setExpandedRow(null);
    fetch(`/api/backtests/reports/${encodeURIComponent(selectedReportFile)}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: NormalizedBacktestReport) => {
        if (!cancelled) setReport(d);
      })
      .catch(() => {
        if (!cancelled) setReport(null);
      })
      .finally(() => {
        if (!cancelled) setReportLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedReportFile]);

  const sortedRows = useMemo<NormalizedReportRow[]>(() => {
    if (!report) return [];
    const copy = [...report.rows];
    copy.sort((a, b) => {
      const getVal = (r: NormalizedReportRow): number | string => {
        switch (sortKey) {
          case 'name':
            return r.name;
          case 'oos_ret':
            return r.oos?.ret_pct ?? -Infinity;
          case 'oos_sharpe':
            return r.oos?.sharpe ?? -Infinity;
          case 'oos_dd':
            return r.oos?.max_dd_pct ?? -Infinity;
          case 'oos_pf':
            return r.oos?.pf ?? -Infinity;
          case 'full_cagr':
            return r.full?.cagr_pct ?? -Infinity;
          case 'is_sharpe':
            return r.is?.sharpe ?? -Infinity;
        }
      };
      const av = getVal(a);
      const bv = getVal(b);
      if (typeof av === 'string' && typeof bv === 'string') {
        return sortDir === 'asc' ? av.localeCompare(bv) : bv.localeCompare(av);
      }
      const diff = Number(av) - Number(bv);
      return sortDir === 'asc' ? diff : -diff;
    });
    return copy;
  }, [report, sortKey, sortDir]);

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortKey(key);
      setSortDir(key === 'name' ? 'asc' : 'desc');
    }
  };

  if (loading && !overview) {
    return (
      <div className="rounded-xl border border-border-subtle bg-surface-elevated p-6 text-sm text-text-muted">
        Scanning backtest results...
      </div>
    );
  }

  if (error && !overview) {
    return <ErrorRetryBanner title="Backtest API error" message={error} onRetry={() => void fetchOverview(false)} />;
  }

  if (overview && (!overview.configured || !overview.exists)) {
    return (
      <div className="rounded-xl border border-border-subtle bg-surface-elevated p-6">
        <EmptyPanelState
          title={overview.configured ? 'Backtest directory not accessible' : 'Backtest directory not configured'}
          description={
            overview.configured
              ? `Configured path "${overview.results_dir}" could not be read (${overview.error ?? 'missing folder'}). Verify the mount or path in BACKTEST_RESULTS_DIR.`
              : 'Set BACKTEST_RESULTS_DIR in .env (e.g. G:\\My Drive\\project\\Backtest\\results or /app/backtest-results in Docker).'
          }
        />
      </div>
    );
  }

  const runs = overview?.runs ?? [];
  const reports = overview?.reports ?? [];
  const selectedRun: BacktestRunSummary | undefined = runDetail?.summary ?? runs.find((r) => r.run_id === selectedRunId);

  return (
    <div className="space-y-4">
      {/* Header bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border-subtle bg-surface-elevated p-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <FolderOpen className="h-4 w-4 text-accent-primary shrink-0" aria-hidden="true" />
            <h2 className="text-sm font-semibold text-text-primary">Backtest Results Viewer</h2>
          </div>
          <p className="text-[11px] font-mono text-text-muted truncate mt-0.5">
            {overview?.results_dir} · {runs.length} runs · {reports.length} research reports
          </p>
        </div>

        <div className="flex items-center gap-2">
          <div className="inline-flex rounded-lg border border-border-subtle bg-surface p-0.5">
            <button
              type="button"
              onClick={() => setSubTab('runs')}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                subTab === 'runs'
                  ? 'bg-accent-primary/15 text-accent-primary'
                  : 'text-text-secondary hover:text-text-primary'
              }`}
            >
              Runs ({runs.length})
            </button>
            <button
              type="button"
              onClick={() => setSubTab('reports')}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                subTab === 'reports'
                  ? 'bg-accent-primary/15 text-accent-primary'
                  : 'text-text-secondary hover:text-text-primary'
              }`}
            >
              Research Audits ({reports.length})
            </button>
          </div>

          <button
            type="button"
            disabled={scanning}
            onClick={() => void fetchOverview(true)}
            className="inline-flex items-center gap-1.5 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover transition-colors disabled:opacity-60"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${scanning ? 'animate-spin' : ''}`} />
            {scanning ? 'Scanning...' : 'Scan'}
          </button>
        </div>
      </div>

      {scanNotice && (
        <div
          role="status"
          className={`rounded-lg border px-3 py-2 text-xs font-mono ${
            scanNotice.type === 'ok'
              ? 'border-semantic-green/40 bg-semantic-green-muted text-semantic-green'
              : 'border-semantic-amber/40 bg-semantic-amber-muted text-semantic-amber'
          }`}
        >
          {scanNotice.text}
        </div>
      )}

      {/* Runs Tab */}
      {subTab === 'runs' && (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
          <div className="xl:col-span-5 rounded-xl border border-border-subtle bg-surface-elevated overflow-hidden">
            <div className="px-4 py-3 border-b border-border-subtle text-xs font-semibold text-text-primary">
              Experiment Runs Leaderboard
            </div>
            {runs.length === 0 ? (
              <div className="p-6">
                <EmptyPanelState
                  title="No run folders found"
                  description="Standard runs appear when results/<run_id>/summary.json exists."
                />
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-surface text-text-muted border-b border-border-subtle">
                    <tr>
                      <th className="text-left font-medium px-3 py-2">Run / Strategy</th>
                      <th className="text-right font-medium px-2 py-2">OOS Ret</th>
                      <th className="text-right font-medium px-2 py-2">Sharpe</th>
                      <th className="text-right font-medium px-2 py-2">DD</th>
                      <th className="text-center font-medium px-3 py-2">Verdict</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border-subtle">
                    {runs.map((r) => {
                      const active = r.run_id === selectedRunId;
                      return (
                        <tr
                          key={r.run_id}
                          onClick={() => setSelectedRunId(r.run_id)}
                          className={`cursor-pointer transition-colors ${
                            active ? 'bg-accent-primary/10' : 'hover:bg-surface-hover'
                          }`}
                        >
                          <td className="px-3 py-2.5">
                            <div className="font-mono text-[11px] font-medium text-text-primary">
                              {r.strategy} · {r.universe.symbol ?? '—'} ({r.universe.tf ?? '—'})
                            </div>
                            <div className="font-mono text-[10px] text-text-muted truncate max-w-[200px]">
                              {r.run_id}
                            </div>
                          </td>
                          <td className={`px-2 py-2.5 text-right font-mono tabular-nums ${pctColor(r.metrics_oos?.ret_pct)}`}>
                            {fmtPct(r.metrics_oos?.ret_pct)}
                          </td>
                          <td className="px-2 py-2.5 text-right font-mono tabular-nums text-text-primary">
                            {fmtNum(r.metrics_oos?.sharpe)}
                          </td>
                          <td className={`px-2 py-2.5 text-right font-mono tabular-nums ${pctColor(r.metrics_oos?.max_dd_pct)}`}>
                            {fmtPct(r.metrics_oos?.max_dd_pct)}
                          </td>
                          <td className="px-3 py-2.5 text-center">
                            <VerdictBadge verdict={r.verdict} />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="xl:col-span-7 space-y-4">
            {selectedRun ? (
              <div className="rounded-xl border border-border-subtle bg-surface-elevated p-4 space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <h3 className="text-sm font-semibold text-text-primary font-mono">
                        {selectedRun.run_id}
                      </h3>
                      <VerdictBadge verdict={selectedRun.verdict} />
                    </div>
                    <p className="text-xs text-text-muted mt-0.5 font-mono">
                      {selectedRun.strategy} · {selectedRun.market} · {selectedRun.universe.symbol} ({selectedRun.universe.tf}) ·{' '}
                      {selectedRun.universe.start} → {selectedRun.universe.end} ({selectedRun.universe.bars} bars)
                    </p>
                  </div>
                  {selectedRun.stress_2x_costs && (
                    <div className="rounded-lg border border-border-subtle bg-surface px-3 py-1.5 text-right">
                      <div className="text-[10px] text-text-muted">2× Cost Stress (OOS)</div>
                      <div className={`font-mono text-xs font-semibold tabular-nums ${pctColor(selectedRun.stress_2x_costs.oos_ret_pct)}`}>
                        {fmtPct(selectedRun.stress_2x_costs.oos_ret_pct)} · Sharpe {fmtNum(selectedRun.stress_2x_costs.oos_sharpe)}
                      </div>
                    </div>
                  )}
                </div>

                {selectedRun.fail_reasons.length > 0 && (
                  <div className="rounded-lg border border-semantic-red/40 bg-semantic-red-muted px-3 py-2 text-xs text-semantic-red">
                    <span className="font-semibold">Fail Reasons: </span>
                    {selectedRun.fail_reasons.join(' · ')}
                  </div>
                )}

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <MetricsCard title={`In-Sample (→ ${selectedRun.split?.is_end ?? '—'})`} m={selectedRun.metrics_is} />
                  <MetricsCard title={`Out-of-Sample (${selectedRun.split?.oos_start ?? '—'} →)`} m={selectedRun.metrics_oos} />
                </div>

                <YearlyGrid data={selectedRun.yearly_ret_pct} />

                {selectedRun.has_equity_png && (
                  <div className="rounded-lg border border-border-subtle bg-surface p-3">
                    <div className="text-[11px] font-medium text-text-muted mb-2">Equity Curve</div>
                    <img
                      src={`/api/backtests/runs/${encodeURIComponent(selectedRun.run_id)}/equity.png`}
                      alt={`Equity curve for ${selectedRun.run_id}`}
                      className="w-full rounded border border-border-subtle bg-white"
                    />
                  </div>
                )}

                {selectedRun.worst_3_drawdowns && selectedRun.worst_3_drawdowns.length > 0 && (
                  <div className="rounded-lg border border-border-subtle bg-surface p-3">
                    <div className="text-[11px] font-medium text-text-muted mb-2">Worst Drawdowns</div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-xs font-mono">
                        <thead className="text-text-muted border-b border-border-subtle">
                          <tr>
                            <th className="text-left py-1 pr-3 font-medium">Start</th>
                            <th className="text-left py-1 pr-3 font-medium">Trough</th>
                            <th className="text-right py-1 px-3 font-medium">Depth</th>
                            <th className="text-right py-1 pl-3 font-medium">Days</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-border-subtle">
                          {selectedRun.worst_3_drawdowns.map((dd, i) => (
                            <tr key={`${dd.start}-${i}`}>
                              <td className="py-1.5 pr-3">{dd.start}</td>
                              <td className="py-1.5 pr-3">{dd.trough}</td>
                              <td className="py-1.5 px-3 text-right text-semantic-red tabular-nums">
                                {fmtPct(dd.dd_pct)}
                              </td>
                              <td className="py-1.5 pl-3 text-right text-text-secondary tabular-nums">
                                {dd.days}d
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {runLoading ? (
                  <div className="text-xs text-text-muted">Loading config snapshot...</div>
                ) : (
                  runDetail?.config_yaml && (
                    <details className="rounded-lg border border-border-subtle bg-surface">
                      <summary className="cursor-pointer px-3 py-2 text-xs font-medium text-text-secondary hover:text-text-primary">
                        Config Snapshot (config_snapshot.yaml)
                      </summary>
                      <pre className="px-3 pb-3 text-[11px] font-mono text-text-secondary overflow-x-auto whitespace-pre">
                        {runDetail.config_yaml}
                      </pre>
                    </details>
                  )
                )}
              </div>
            ) : (
              <div className="rounded-xl border border-border-subtle bg-surface-elevated p-6">
                <EmptyPanelState title="Select a run" description="Choose an experiment run on the left to inspect its metrics and equity curve." />
              </div>
            )}
          </div>
        </div>
      )}

      {/* Research Audits Tab */}
      {subTab === 'reports' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-3 rounded-xl border border-border-subtle bg-surface-elevated p-4">
            <FileJson className="h-4 w-4 text-accent-primary shrink-0" aria-hidden="true" />
            <label htmlFor="bt-report-select" className="text-xs font-medium text-text-secondary">
              Report:
            </label>
            <select
              id="bt-report-select"
              value={selectedReportFile ?? ''}
              onChange={(e) => setSelectedReportFile(e.target.value || null)}
              className="rounded-md border border-border-strong bg-surface px-3 py-1.5 text-xs font-mono text-text-primary min-w-[260px]"
            >
              {reports.map((r) => (
                <option key={r.filename} value={r.filename}>
                  {r.filename} ({r.row_count} entries)
                </option>
              ))}
            </select>
            {report && (
              <span className="text-[11px] font-mono text-text-muted ml-auto">
                Updated {new Date(report.updated_at).toLocaleString()}
              </span>
            )}
          </div>

          {reportLoading ? (
            <div className="rounded-xl border border-border-subtle bg-surface-elevated p-6 text-xs text-text-muted">
              Loading report...
            </div>
          ) : report ? (
            <>
              {Object.keys(report.meta).length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {Object.entries(report.meta).map(([k, v]) => (
                    <div
                      key={k}
                      className="rounded-lg border border-border-subtle bg-surface-elevated px-3 py-2 text-xs"
                    >
                      <span className="text-text-muted mr-1.5">{k}:</span>
                      <span className="font-mono text-text-primary">
                        {typeof v === 'object' ? JSON.stringify(v) : String(v)}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {sortedRows.length > 0 && (
                <div className="rounded-xl border border-border-subtle bg-surface-elevated overflow-hidden">
                  <div className="px-4 py-3 border-b border-border-subtle text-xs font-semibold text-text-primary">
                    Strategy / Configuration Audit ({sortedRows.length}) — click a row for yearly returns & diagnostics
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead className="bg-surface text-text-muted border-b border-border-subtle">
                        <tr>
                          {(
                            [
                              ['name', 'Config', 'text-left'],
                              ['is_sharpe', 'IS Sharpe', 'text-right'],
                              ['oos_ret', 'OOS Ret', 'text-right'],
                              ['oos_sharpe', 'OOS Sharpe', 'text-right'],
                              ['oos_dd', 'OOS DD', 'text-right'],
                              ['oos_pf', 'OOS PF', 'text-right'],
                              ['full_cagr', 'Full CAGR', 'text-right'],
                            ] as Array<[SortKey, string, string]>
                          ).map(([key, label, align]) => (
                            <th
                              key={key}
                              onClick={() => toggleSort(key)}
                              className={`${align} font-medium px-3 py-2 cursor-pointer hover:text-text-primary whitespace-nowrap`}
                            >
                              {label} {sortKey === key ? (sortDir === 'desc' ? '↓' : '↑') : ''}
                            </th>
                          ))}
                          <th className="text-right font-medium px-3 py-2 whitespace-nowrap">2× Stress</th>
                          <th className="text-right font-medium px-3 py-2 whitespace-nowrap">Trades</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border-subtle">
                        {sortedRows.map((row) => {
                          const isExpanded = expandedRow === row.name;
                          return (
                            <React.Fragment key={row.name}>
                              <tr
                                onClick={() => setExpandedRow(isExpanded ? null : row.name)}
                                className="cursor-pointer hover:bg-surface-hover transition-colors"
                              >
                                <td className="px-3 py-2.5">
                                  <div className="font-mono font-medium text-text-primary">
                                    {row.name}
                                  </div>
                                  {row.desc && (
                                    <div className="text-[11px] text-text-muted truncate max-w-[280px]">
                                      {row.desc}
                                    </div>
                                  )}
                                </td>
                                <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                                  {fmtNum(row.is?.sharpe)}
                                </td>
                                <td className={`px-3 py-2.5 text-right font-mono tabular-nums font-medium ${pctColor(row.oos?.ret_pct)}`}>
                                  {fmtPct(row.oos?.ret_pct)}
                                </td>
                                <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                                  {fmtNum(row.oos?.sharpe)}
                                </td>
                                <td className={`px-3 py-2.5 text-right font-mono tabular-nums ${pctColor(row.oos?.max_dd_pct)}`}>
                                  {fmtPct(row.oos?.max_dd_pct)}
                                </td>
                                <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                                  {fmtNum(row.oos?.pf)}
                                </td>
                                <td className={`px-3 py-2.5 text-right font-mono tabular-nums ${pctColor(row.full?.cagr_pct)}`}>
                                  {fmtPct(row.full?.cagr_pct)}
                                </td>
                                <td className={`px-3 py-2.5 text-right font-mono tabular-nums ${pctColor(row.stress_2x?.ret_pct)}`}>
                                  {fmtPct(row.stress_2x?.ret_pct)}
                                </td>
                                <td className="px-3 py-2.5 text-right font-mono tabular-nums text-text-secondary">
                                  {row.full?.trades ?? row.oos?.trades ?? row.is?.trades ?? '—'}
                                </td>
                              </tr>
                              {isExpanded && (
                                <tr className="bg-surface/60">
                                  <td colSpan={9} className="p-3 space-y-3">
                                    <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                                      <MetricsCard title="In-Sample" m={row.is} />
                                      <MetricsCard title="Out-of-Sample" m={row.oos} />
                                      <MetricsCard title="Full Period" m={row.full} />
                                    </div>
                                    <YearlyGrid data={row.yearly_ret_pct} />
                                    {row.diag && (
                                      <div className="rounded-lg border border-border-subtle bg-surface p-3">
                                        <div className="text-[11px] font-medium text-text-muted mb-2">
                                          Diagnostics
                                        </div>
                                        <div className="flex flex-wrap gap-x-5 gap-y-1.5 text-xs font-mono">
                                          {Object.entries(row.diag).map(([dk, dv]) => (
                                            <div key={dk}>
                                              <span className="text-text-muted">{dk}: </span>
                                              <span className="text-text-primary tabular-nums">
                                                {dv == null ? '—' : String(dv)}
                                              </span>
                                            </div>
                                          ))}
                                        </div>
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
                </div>
              )}

              {report.is_screen.length > 0 && (
                <div className="rounded-xl border border-border-subtle bg-surface-elevated overflow-hidden">
                  <div className="px-4 py-3 border-b border-border-subtle text-xs font-semibold text-text-primary">
                    In-Sample Screening ({report.is_screen.length})
                  </div>
                  <div className="overflow-x-auto max-h-[420px]">
                    <table className="w-full text-xs">
                      <thead className="bg-surface text-text-muted border-b border-border-subtle sticky top-0">
                        <tr>
                          <th className="text-left font-medium px-3 py-2">Hypothesis</th>
                          <th className="text-right font-medium px-3 py-2">IS Ret</th>
                          <th className="text-right font-medium px-3 py-2">IS CAGR</th>
                          <th className="text-right font-medium px-3 py-2">Sharpe</th>
                          <th className="text-right font-medium px-3 py-2">Max DD</th>
                          <th className="text-right font-medium px-3 py-2">PF</th>
                          <th className="text-right font-medium px-3 py-2">Trades</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border-subtle">
                        {report.is_screen.map((item) => (
                          <tr key={item.name} className="hover:bg-surface-hover">
                            <td className="px-3 py-2">
                              <div className="font-mono text-text-primary">{item.name}</div>
                              {item.desc && <div className="text-[11px] text-text-muted">{item.desc}</div>}
                            </td>
                            <td className={`px-3 py-2 text-right font-mono tabular-nums ${pctColor(item.is?.ret_pct)}`}>
                              {fmtPct(item.is?.ret_pct)}
                            </td>
                            <td className={`px-3 py-2 text-right font-mono tabular-nums ${pctColor(item.is?.cagr_pct)}`}>
                              {fmtPct(item.is?.cagr_pct)}
                            </td>
                            <td className="px-3 py-2 text-right font-mono tabular-nums">
                              {fmtNum(item.is?.sharpe)}
                            </td>
                            <td className={`px-3 py-2 text-right font-mono tabular-nums ${pctColor(item.is?.max_dd_pct)}`}>
                              {fmtPct(item.is?.max_dd_pct)}
                            </td>
                            <td className="px-3 py-2 text-right font-mono tabular-nums">
                              {fmtNum(item.is?.pf)}
                            </td>
                            <td className="px-3 py-2 text-right font-mono tabular-nums">
                              {item.is?.trades ?? '—'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {report.leverage_frontier.length > 0 && (
                <div className="rounded-xl border border-border-subtle bg-surface-elevated overflow-hidden">
                  <div className="px-4 py-3 border-b border-border-subtle text-xs font-semibold text-text-primary">
                    Leverage Frontier ({report.leverage_frontier.length})
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs font-mono">
                      <thead className="bg-surface text-text-muted border-b border-border-subtle">
                        <tr>
                          <th className="text-left font-medium px-3 py-2">Label / Lev</th>
                          <th className="text-right font-medium px-3 py-2">Full CAGR</th>
                          <th className="text-right font-medium px-3 py-2">Full Ret</th>
                          <th className="text-right font-medium px-3 py-2">OOS Ret</th>
                          <th className="text-right font-medium px-3 py-2">Sharpe</th>
                          <th className="text-right font-medium px-3 py-2">Max DD</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border-subtle">
                        {report.leverage_frontier.map((lf, idx) => {
                          const fullObj = (lf.metrics_full ?? lf.full) as BacktestMetrics | undefined;
                          const oosObj = (lf.metrics_oos ?? lf.oos) as BacktestMetrics | undefined;
                          const label = String(lf.name ?? `${lf.max_leverage ?? lf.lev ?? idx}x`);
                          const cagr = typeof lf.full_cagr_pct === 'number' ? lf.full_cagr_pct : fullObj?.cagr_pct;
                          const fullRet = typeof lf.full_ret_pct === 'number' ? lf.full_ret_pct : fullObj?.ret_pct;
                          const oosRet = typeof lf.oos_ret_pct === 'number' ? lf.oos_ret_pct : oosObj?.ret_pct;
                          const sharpe = typeof lf.full_sharpe === 'number' ? lf.full_sharpe : fullObj?.sharpe;
                          const maxDd = typeof lf.max_dd_pct === 'number' ? lf.max_dd_pct : fullObj?.max_dd_pct;
                          return (
                            <tr key={`${label}-${idx}`} className="hover:bg-surface-hover">
                              <td className="px-3 py-2 text-text-primary">{label}</td>
                              <td className={`px-3 py-2 text-right tabular-nums ${pctColor(cagr)}`}>{fmtPct(cagr)}</td>
                              <td className={`px-3 py-2 text-right tabular-nums ${pctColor(fullRet)}`}>{fmtPct(fullRet)}</td>
                              <td className={`px-3 py-2 text-right tabular-nums ${pctColor(oosRet)}`}>{fmtPct(oosRet)}</td>
                              <td className="px-3 py-2 text-right tabular-nums">{fmtNum(sharpe)}</td>
                              <td className={`px-3 py-2 text-right tabular-nums ${pctColor(maxDd)}`}>{fmtPct(maxDd)}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </>
          ) : (
            <EmptyPanelState title="No report selected" description="Select a research JSON report from the dropdown above." />
          )}
        </div>
      )}
    </div>
  );
};
