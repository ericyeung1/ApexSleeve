import React, { useCallback, useEffect, useState } from 'react';
import { ChevronDown, ChevronUp, RefreshCw } from 'lucide-react';
import type {
  RebalanceCandidateStatus,
  RebalancePreviewResponse,
} from '../../shared/schemas/trading';
import { formatCountdown, formatPct, formatPrice, formatUsdt } from '../utils/format';

interface RebalancePreviewPanelProps {
  accountId: string;
  isConsolidated: boolean;
  nowMs: number;
}

function candidateStatusLabel(status: RebalanceCandidateStatus): {
  label: string;
  className: string;
} {
  switch (status) {
    case 'WOULD_ENTER':
      return { label: 'Would Enter', className: 'text-semantic-green font-semibold' };
    case 'ALREADY_OPEN':
      return { label: 'Open', className: 'text-accent-primary' };
    case 'SLOTS_FULL':
      return { label: 'Slots Full', className: 'text-text-muted' };
    case 'FILTERED_BENCHMARK':
      return { label: 'BTC Gate', className: 'text-semantic-amber' };
    case 'FILTERED_FUNDING':
      return { label: 'Funding Filter', className: 'text-semantic-amber' };
    case 'FILTERED_HISTORY':
      return { label: 'Low History', className: 'text-text-muted' };
    case 'FILTERED_SPREAD':
      return { label: 'Wide Spread', className: 'text-semantic-red' };
    case 'FILTERED_DELISTING':
      return { label: 'Delisting Guard', className: 'text-semantic-red' };
    case 'SIGNAL_INACTIVE':
      return { label: 'No Signal', className: 'text-text-muted' };
  }
}

export const RebalancePreviewPanel: React.FC<RebalancePreviewPanelProps> = ({
  accountId,
  isConsolidated,
  nowMs,
}) => {
  const [preview, setPreview] = useState<RebalancePreviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);

  const fetchPreview = useCallback(async () => {
    if (isConsolidated || !accountId) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/portfolio/rebalance-preview?accountId=${encodeURIComponent(accountId)}`
      );
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error ?? 'Failed to load rebalance dry-run preview');
      }
      setPreview(data as RebalancePreviewResponse);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to fetch rebalance preview');
    } finally {
      setLoading(false);
    }
  }, [accountId, isConsolidated]);

  useEffect(() => {
    void fetchPreview();
  }, [fetchPreview]);

  if (isConsolidated) {
    return null;
  }

  const wouldEnterCount =
    preview?.candidates.filter((c) => c.status === 'WOULD_ENTER').length ?? 0;

  return (
    <section
      aria-label="Pre-close rebalance dry-run preview"
      data-testid="rebalance-preview-panel"
      className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <h2 className="text-sm font-semibold text-text-primary">
              Pre-Close Rebalance Dry-Run
            </h2>
            {preview && (
              <span className="text-xs text-text-muted font-mono tabular-nums">
                {preview.strategyName} · {preview.timeframe} · Next close{' '}
                <span className="text-accent-primary">
                  {formatCountdown(preview.nextCloseAt, nowMs)}
                </span>
              </span>
            )}
          </div>
          {preview && (
            <p className="mt-0.5 text-xs text-text-muted font-mono tabular-nums">
              {preview.benchmarkSymbol} 24h:{' '}
              <span
                className={
                  preview.benchmarkRet24hPct != null && preview.benchmarkRet24hPct >= 0
                    ? 'text-semantic-green'
                    : 'text-semantic-red'
                }
              >
                {preview.benchmarkRet24hPct != null
                  ? formatPct(preview.benchmarkRet24hPct)
                  : '—'}
              </span>{' '}
              · Gate:{' '}
              <span
                className={
                  preview.benchmarkGatePassed ? 'text-semantic-green' : 'text-semantic-amber'
                }
              >
                {preview.benchmarkGatePassed ? 'OPEN' : 'BLOCKED'}
              </span>{' '}
              · Slots {preview.openPositionsCount}/{preview.maxConcurrentPositions} · Exits{' '}
              {preview.projectedExitsCount} · Projected Entries {wouldEnterCount}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto sm:shrink-0">
          <button
            type="button"
            disabled={loading}
            onClick={() => void fetchPreview()}
            className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover disabled:opacity-50 min-h-[44px] sm:min-h-[34px]"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>{loading ? 'Refreshing...' : 'Refresh'}</span>
          </button>
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-medium text-text-primary hover:bg-surface-hover min-h-[44px] sm:min-h-[34px]"
          >
            <span>{expanded ? 'Hide Details' : 'Inspect Dry-Run'}</span>
            {expanded ? (
              <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
            )}
          </button>
        </div>
      </div>

      {error && (
        <div role="alert" className="text-xs text-semantic-red font-mono">
          {error}
        </div>
      )}

      {preview && preview.guardrails.warnings.length > 0 && (
        <div
          role="status"
          className="rounded-md border border-semantic-amber/40 bg-semantic-amber-muted/20 px-3 py-2 text-xs text-semantic-amber space-y-1"
        >
          {preview.guardrails.warnings.map((w, idx) => (
            <p key={idx} className="font-mono">
              {w}
            </p>
          ))}
        </div>
      )}

      {expanded && preview && (
        <div className="space-y-4 pt-2 border-t border-border-subtle">
          {/* Spot BTC Overlay Projection */}
          {preview.spotOverlay && preview.spotOverlay.enabled && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs border-b border-border-subtle pb-3">
              <div>
                <span className="font-semibold text-text-primary">
                  Spot Collateral Overlay ({preview.spotOverlay.symbol})
                </span>
                <span className="ml-2 font-mono text-text-muted tabular-nums">
                  {preview.spotOverlay.rebalanceFreq} · Current{' '}
                  {preview.spotOverlay.currentWeightPct.toFixed(1)}% vs Target{' '}
                  {preview.spotOverlay.targetWeightPct.toFixed(1)}%
                </span>
              </div>
              <div className="font-mono tabular-nums">
                {preview.spotOverlay.isDueAtNextClose ? (
                  <span className="text-accent-primary font-semibold">
                    Due at close: {preview.spotOverlay.projectedAction.replace('_', ' ')}{' '}
                    {Math.abs(preview.spotOverlay.projectedDeltaBtc).toFixed(5)} BTC (
                    {formatUsdt(preview.spotOverlay.projectedDeltaUsdt, true)})
                  </span>
                ) : (
                  <span className="text-text-muted">
                    Not due at next close · Delta {formatUsdt(preview.spotOverlay.projectedDeltaUsdt, true)}
                  </span>
                )}
              </div>
            </div>
          )}

          {/* Projected Exits */}
          <div className="space-y-1.5">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-text-secondary">
              Projected Exits ({preview.exits.length})
            </h3>
            {preview.exits.length === 0 ? (
              <p className="text-xs text-text-muted">
                No open positions are projected to exit at the next candle close.
              </p>
            ) : (
              <>
                <div className="sm:hidden space-y-2">
                  {preview.exits.map((ex) => (
                    <div
                      key={ex.sleeveId}
                      className="rounded-md border border-border-subtle bg-surface p-3 space-y-1.5 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 font-mono">
                          <span className="font-semibold text-text-primary">{ex.symbol}</span>
                          <span
                            className={
                              ex.side === 'LONG' ? 'text-semantic-green' : 'text-semantic-red'
                            }
                          >
                            {ex.side}
                          </span>
                        </div>
                        <span
                          className={`font-mono font-semibold tabular-nums ${
                            ex.unrealizedPnlUsdt >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                          }`}
                        >
                          {formatUsdt(ex.unrealizedPnlUsdt, true)}
                        </span>
                      </div>
                      <p className="text-text-secondary">{ex.reason}</p>
                      <div className="grid grid-cols-2 gap-2 pt-1 border-t border-border-subtle/60 font-mono tabular-nums text-[11px]">
                        <div>
                          <span className="block font-sans text-text-muted">Bars Held</span>
                          <span className="text-text-secondary">
                            {ex.barsHeld}
                            {ex.maxHoldBars ? `/${ex.maxHoldBars}` : ''}
                          </span>
                        </div>
                        <div className="text-right">
                          <span className="block font-sans text-text-muted">24h Funding</span>
                          <span className="text-text-secondary">
                            {ex.sumFunding24hPct != null ? `${ex.sumFunding24hPct.toFixed(3)}%` : '—'}
                          </span>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>

                <div className="hidden sm:block overflow-x-auto">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="border-b border-border-subtle text-[11px] text-text-muted">
                        <th className="py-1.5 pr-3 font-medium">Symbol</th>
                        <th className="py-1.5 pr-3 font-medium">Side</th>
                        <th className="py-1.5 pr-3 font-medium">Exit Trigger</th>
                        <th className="py-1.5 pr-3 font-medium text-right">Bars Held</th>
                        <th className="py-1.5 pr-3 font-medium text-right">24h Funding</th>
                        <th className="py-1.5 font-medium text-right">uPnL</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border-subtle font-mono tabular-nums">
                      {preview.exits.map((ex) => (
                        <tr key={ex.sleeveId}>
                          <td className="py-1.5 pr-3 font-semibold text-text-primary">{ex.symbol}</td>
                          <td
                            className={`py-1.5 pr-3 ${
                              ex.side === 'LONG' ? 'text-semantic-green' : 'text-semantic-red'
                            }`}
                          >
                            {ex.side}
                          </td>
                          <td className="py-1.5 pr-3 font-sans text-text-secondary">{ex.reason}</td>
                          <td className="py-1.5 pr-3 text-right text-text-secondary">
                            {ex.barsHeld}
                            {ex.maxHoldBars ? `/${ex.maxHoldBars}` : ''}
                          </td>
                          <td className="py-1.5 pr-3 text-right text-text-secondary">
                            {ex.sumFunding24hPct != null ? `${ex.sumFunding24hPct.toFixed(3)}%` : '—'}
                          </td>
                          <td
                            className={`py-1.5 text-right ${
                              ex.unrealizedPnlUsdt >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                            }`}
                          >
                            {formatUsdt(ex.unrealizedPnlUsdt, true)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>

          {/* Ranked Entry Candidates */}
          <div className="space-y-1.5">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-text-secondary">
              Top Ranked Candidates ({preview.candidates.length})
            </h3>
            {preview.candidates.length === 0 ? (
              <p className="text-xs text-text-muted">
                No universe candidates available yet. Wait for market scanner refresh.
              </p>
            ) : (
              <>
                <div className="sm:hidden space-y-2">
                  {preview.candidates.slice(0, 15).map((cand) => {
                    const st = candidateStatusLabel(cand.status);
                    return (
                      <div
                        key={cand.symbol}
                        className="rounded-md border border-border-subtle bg-surface p-3 space-y-2 text-xs"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2 font-mono min-w-0">
                            <span className="text-text-muted">#{cand.rank}</span>
                            <span className="font-semibold text-text-primary truncate">
                              {cand.symbol}
                            </span>
                          </div>
                          <span className={`text-xs shrink-0 ${st.className}`}>{st.label}</span>
                        </div>
                        <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 font-mono tabular-nums text-[11px]">
                          <div>
                            <span className="block font-sans text-text-muted">Last</span>
                            <span className="text-text-secondary">
                              {formatPrice(cand.symbol, cand.lastPrice)}
                            </span>
                          </div>
                          <div className="text-right">
                            <span className="block font-sans text-text-muted">24h Return</span>
                            <span
                              className={
                                cand.ret24hPct >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                              }
                            >
                              {formatPct(cand.ret24hPct)}
                            </span>
                          </div>
                          <div>
                            <span className="block font-sans text-text-muted">24h Funding</span>
                            <span className="text-text-secondary">
                              {cand.sumFunding24hPct != null
                                ? `${cand.sumFunding24hPct.toFixed(3)}%`
                                : '—'}
                            </span>
                          </div>
                          <div className="text-right">
                            <span className="block font-sans text-text-muted">Spread</span>
                            <span
                              className={
                                cand.spreadBps > preview.guardrails.maxEntrySpreadBps &&
                                preview.guardrails.maxEntrySpreadBps > 0
                                  ? 'text-semantic-red'
                                  : 'text-text-secondary'
                              }
                            >
                              {cand.spreadBps.toFixed(1)} bps
                            </span>
                          </div>
                        </div>
                        {cand.detail && (
                          <p className="text-[11px] text-text-muted pt-1 border-t border-border-subtle/60">
                            {cand.detail}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>

                <div className="hidden sm:block overflow-x-auto">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="border-b border-border-subtle text-[11px] text-text-muted">
                        <th className="py-1.5 pr-2 font-medium">#</th>
                        <th className="py-1.5 pr-3 font-medium">Symbol</th>
                        <th className="py-1.5 pr-3 font-medium text-right">Last</th>
                        <th className="py-1.5 pr-3 font-medium text-right">24h Ret</th>
                        <th className="py-1.5 pr-3 font-medium text-right">24h Fund</th>
                        <th className="py-1.5 pr-3 font-medium text-right">Spread</th>
                        <th className="py-1.5 pr-3 font-medium">Projection</th>
                        <th className="py-1.5 font-medium">Filter Detail</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border-subtle font-mono tabular-nums">
                      {preview.candidates.slice(0, 15).map((cand) => {
                        const st = candidateStatusLabel(cand.status);
                        return (
                          <tr key={cand.symbol}>
                            <td className="py-1.5 pr-2 text-text-muted">{cand.rank}</td>
                            <td className="py-1.5 pr-3 font-semibold text-text-primary">
                              {cand.symbol}
                            </td>
                            <td className="py-1.5 pr-3 text-right text-text-secondary">
                              {formatPrice(cand.symbol, cand.lastPrice)}
                            </td>
                            <td
                              className={`py-1.5 pr-3 text-right ${
                                cand.ret24hPct >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                              }`}
                            >
                              {formatPct(cand.ret24hPct)}
                            </td>
                            <td className="py-1.5 pr-3 text-right text-text-secondary">
                              {cand.sumFunding24hPct != null
                                ? `${cand.sumFunding24hPct.toFixed(3)}%`
                                : '—'}
                            </td>
                            <td
                              className={`py-1.5 pr-3 text-right ${
                                cand.spreadBps > preview.guardrails.maxEntrySpreadBps &&
                                preview.guardrails.maxEntrySpreadBps > 0
                                  ? 'text-semantic-red'
                                  : 'text-text-secondary'
                              }`}
                            >
                              {cand.spreadBps.toFixed(1)} bps
                            </td>
                            <td className={`py-1.5 pr-3 font-sans ${st.className}`}>{st.label}</td>
                            <td className="py-1.5 font-sans text-text-muted">{cand.detail}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </section>
  );
};
