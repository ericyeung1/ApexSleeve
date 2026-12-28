import React, { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { LabRunSummary, LiveParityAttribution } from '../../shared/schemas/trading';
import { formatPct, formatUsdt } from '../utils/format';

interface LiveParityPanelProps {
  accountId: string;
  isConsolidated: boolean;
}

export const LiveParityPanel: React.FC<LiveParityPanelProps> = ({
  accountId,
  isConsolidated,
}) => {
  const [runs, setRuns] = useState<LabRunSummary[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string>('');
  const [parity, setParity] = useState<LiveParityAttribution | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadRuns = useCallback(async () => {
    try {
      const res = await fetch('/api/lab/runs');
      if (!res.ok) return;
      const data = await res.json();
      const completed = ((data?.runs ?? []) as LabRunSummary[]).filter(
        (r) => r.status === 'COMPLETED' && r.metrics !== null
      );
      setRuns(completed);
      setSelectedRunId((prev) => prev || completed[0]?.id || '');
    } catch {
      // silent fallback
    }
  }, []);

  const loadParity = useCallback(
    async (runId: string) => {
      if (isConsolidated || !accountId || !runId) return;
      setLoading(true);
      setError(null);
      try {
        const res = await fetch(
          `/api/lab/parity?accountId=${encodeURIComponent(accountId)}&runId=${encodeURIComponent(runId)}`
        );
        const data = await res.json();
        if (!res.ok) {
          throw new Error(data?.error ?? 'Failed to load Live-vs-Lab parity');
        }
        setParity(data as LiveParityAttribution);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to compute parity drift');
      } finally {
        setLoading(false);
      }
    },
    [accountId, isConsolidated]
  );

  useEffect(() => {
    void loadRuns();
  }, [loadRuns]);

  useEffect(() => {
    if (selectedRunId && !isConsolidated) {
      void loadParity(selectedRunId);
    }
  }, [selectedRunId, isConsolidated, loadParity]);

  if (isConsolidated) {
    return null;
  }

  return (
    <section
      aria-label="Live versus Strategy Lab parity monitor"
      data-testid="live-parity-panel"
      className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-text-primary">
            Live vs. Strategy Lab Parity Monitor
          </h2>
          <p className="text-xs text-text-muted">
            Attributes return, trade count, fee, funding, and slippage drift between this account and a completed Strategy Lab baseline
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
          {runs.length > 0 && (
            <select
              aria-label="Select Strategy Lab baseline run"
              value={selectedRunId}
              onChange={(e) => setSelectedRunId(e.target.value)}
              className="w-full sm:w-auto sm:max-w-[240px] rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs text-text-primary min-h-[44px] sm:min-h-[34px]"
            >
              {runs.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name} ({r.timeframe})
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            disabled={loading || !selectedRunId}
            onClick={() => void loadParity(selectedRunId)}
            className="w-full sm:w-auto inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover disabled:opacity-50 min-h-[44px] sm:min-h-[34px]"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>{loading ? 'Checking...' : 'Refresh'}</span>
          </button>
        </div>
      </div>

      {runs.length === 0 ? (
        <p className="text-xs text-text-muted">
          No completed Strategy Lab runs available yet. Complete a Strategy Lab backtest to compare live execution drift.
        </p>
      ) : error ? (
        <p role="alert" className="text-xs text-semantic-red font-mono">
          {error}
        </p>
      ) : parity ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono tabular-nums border-b border-border-subtle pb-2">
            <span className="text-text-muted">
              {parity.accountName} ({parity.mode}) vs {parity.runName} · Window{' '}
              {new Date(parity.windowStartTs).toISOString().slice(0, 10)} →{' '}
              {new Date(parity.windowEndTs).toISOString().slice(0, 10)}
            </span>
            <span
              className={`font-semibold ${
                parity.drift.status === 'ALIGNED'
                  ? 'text-semantic-green'
                  : parity.drift.status === 'MODERATE_DRIFT'
                    ? 'text-semantic-amber'
                    : 'text-semantic-red'
              }`}
            >
              {parity.drift.status.replace('_', ' ')}
            </span>
          </div>

          <div className="sm:hidden space-y-2">
            {[
              {
                label: 'Period Return',
                live: formatPct(parity.live.returnPct),
                lab: formatPct(parity.lab.returnPct),
                drift: formatPct(parity.drift.returnDriftPct),
                driftClass:
                  parity.drift.returnDriftPct >= 0
                    ? 'text-semantic-green font-semibold'
                    : 'text-semantic-red font-semibold',
              },
              {
                label: 'Closed Trades',
                live: String(parity.live.tradeCount),
                lab: String(parity.lab.tradeCount),
                drift: `${parity.drift.tradeCountDiff >= 0 ? '+' : ''}${parity.drift.tradeCountDiff}`,
                driftClass: 'text-text-secondary',
              },
              {
                label: 'Execution Fees',
                live: formatUsdt(parity.live.feesUsdt),
                lab: formatUsdt(parity.lab.feesUsdt),
                drift: formatUsdt(parity.drift.feeDiffUsdt, true),
                driftClass: 'text-text-secondary',
              },
              {
                label: 'Net Funding',
                live: formatUsdt(parity.live.fundingUsdt, true),
                lab: formatUsdt(parity.lab.fundingUsdt, true),
                drift: formatUsdt(parity.drift.fundingDiffUsdt, true),
                driftClass: 'text-text-secondary',
              },
              {
                label: 'Avg Slippage',
                live: `${parity.live.avgSlippageBps.toFixed(2)} bps (${parity.live.makerFillRatePct.toFixed(0)}% maker)`,
                lab: `${parity.lab.expectedSlippageBps.toFixed(2)} bps`,
                drift: `${parity.drift.slippageDiffBps >= 0 ? '+' : ''}${parity.drift.slippageDiffBps.toFixed(2)} bps`,
                driftClass:
                  parity.drift.slippageDiffBps <= 2 ? 'text-semantic-green' : 'text-semantic-amber',
              },
            ].map((row) => (
              <div
                key={row.label}
                className="rounded-md border border-border-subtle bg-surface p-3 space-y-1.5 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-text-secondary">{row.label}</span>
                  <span className={`font-mono tabular-nums ${row.driftClass}`}>{row.drift}</span>
                </div>
                <div className="grid grid-cols-2 gap-2 pt-1 border-t border-border-subtle/60 font-mono tabular-nums text-[11px]">
                  <div>
                    <span className="block font-sans text-text-muted">Live / Account</span>
                    <span className="text-text-primary">{row.live}</span>
                  </div>
                  <div className="text-right">
                    <span className="block font-sans text-text-muted">Strategy Lab</span>
                    <span className="text-text-secondary">{row.lab}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>

          <div className="hidden sm:block overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse font-mono tabular-nums">
              <thead>
                <tr className="border-b border-border-subtle text-[11px] font-sans text-text-muted">
                  <th className="py-1.5 pr-3 font-medium">Metric</th>
                  <th className="py-1.5 px-3 text-right font-medium">Live / Account</th>
                  <th className="py-1.5 px-3 text-right font-medium">Strategy Lab</th>
                  <th className="py-1.5 pl-3 text-right font-medium">Drift (Live − Lab)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle/60">
                <tr>
                  <td className="py-1.5 pr-3 font-sans text-text-secondary">Period Return</td>
                  <td className="py-1.5 px-3 text-right text-text-primary">
                    {formatPct(parity.live.returnPct)}
                  </td>
                  <td className="py-1.5 px-3 text-right text-text-secondary">
                    {formatPct(parity.lab.returnPct)}
                  </td>
                  <td
                    className={`py-1.5 pl-3 text-right font-semibold ${
                      parity.drift.returnDriftPct >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                    }`}
                  >
                    {formatPct(parity.drift.returnDriftPct)}
                  </td>
                </tr>
                <tr>
                  <td className="py-1.5 pr-3 font-sans text-text-secondary">Closed Trades</td>
                  <td className="py-1.5 px-3 text-right text-text-primary">
                    {parity.live.tradeCount}
                  </td>
                  <td className="py-1.5 px-3 text-right text-text-secondary">
                    {parity.lab.tradeCount}
                  </td>
                  <td className="py-1.5 pl-3 text-right text-text-secondary">
                    {parity.drift.tradeCountDiff >= 0 ? '+' : ''}
                    {parity.drift.tradeCountDiff}
                  </td>
                </tr>
                <tr>
                  <td className="py-1.5 pr-3 font-sans text-text-secondary">Execution Fees</td>
                  <td className="py-1.5 px-3 text-right text-text-primary">
                    {formatUsdt(parity.live.feesUsdt)}
                  </td>
                  <td className="py-1.5 px-3 text-right text-text-secondary">
                    {formatUsdt(parity.lab.feesUsdt)}
                  </td>
                  <td className="py-1.5 pl-3 text-right text-text-secondary">
                    {formatUsdt(parity.drift.feeDiffUsdt, true)}
                  </td>
                </tr>
                <tr>
                  <td className="py-1.5 pr-3 font-sans text-text-secondary">Net Funding</td>
                  <td className="py-1.5 px-3 text-right text-text-primary">
                    {formatUsdt(parity.live.fundingUsdt, true)}
                  </td>
                  <td className="py-1.5 px-3 text-right text-text-secondary">
                    {formatUsdt(parity.lab.fundingUsdt, true)}
                  </td>
                  <td className="py-1.5 pl-3 text-right text-text-secondary">
                    {formatUsdt(parity.drift.fundingDiffUsdt, true)}
                  </td>
                </tr>
                <tr>
                  <td className="py-1.5 pr-3 font-sans text-text-secondary">Avg Slippage</td>
                  <td className="py-1.5 px-3 text-right text-text-primary">
                    {parity.live.avgSlippageBps.toFixed(2)} bps ({parity.live.makerFillRatePct.toFixed(0)}% maker)
                  </td>
                  <td className="py-1.5 px-3 text-right text-text-secondary">
                    {parity.lab.expectedSlippageBps.toFixed(2)} bps
                  </td>
                  <td
                    className={`py-1.5 pl-3 text-right ${
                      parity.drift.slippageDiffBps <= 2 ? 'text-semantic-green' : 'text-semantic-amber'
                    }`}
                  >
                    {parity.drift.slippageDiffBps >= 0 ? '+' : ''}
                    {parity.drift.slippageDiffBps.toFixed(2)} bps
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          {parity.drift.notes.length > 0 && (
            <div className="space-y-1 text-xs text-text-muted">
              {parity.drift.notes.map((note, idx) => (
                <p key={idx}>· {note}</p>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
};
