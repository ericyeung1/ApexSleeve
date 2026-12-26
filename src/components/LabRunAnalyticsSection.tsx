import React from 'react';
import { AlertTriangle, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight } from 'lucide-react';
import type { LabExitReason, LabRunDetail } from '../../shared/schemas/trading';
import { formatPct, formatUsdt } from '../utils/format';

interface LabRunAnalyticsSectionProps {
  detail: LabRunDetail;
  compareDetails: readonly LabRunDetail[];
  chartContainerRef: React.RefObject<HTMLDivElement | null>;
  tradesPage: number;
  tradesPageSize: number;
  totalPages: number;
  loadingTradesPage: boolean;
  onChangeTradesPage: (nextPage: number) => void;
  onChangeTradesPageSize: (nextSize: number) => void;
}

const PAGE_SIZE_OPTIONS = [25, 50, 100] as const;

function formatDateTimeFull(ts: number): string {
  const iso = new Date(ts).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

function formatDateCompact(ts: number): string {
  const iso = new Date(ts).toISOString();
  return iso.slice(2, 10);
}

function formatUsdtCompact(val: number, signed: boolean = false): string {
  const abs = Math.abs(val);
  const sign = val < 0 ? '-' : signed && val > 0 ? '+' : '';
  if (abs >= 1000) {
    return `${sign}$${abs.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
  }
  return `${sign}$${abs.toFixed(2)}`;
}

function formatPf(pf: number): string {
  if (!Number.isFinite(pf) || pf >= 99) return '99+';
  return pf.toFixed(2);
}

function formatPriceSmart(px: number): string {
  if (!Number.isFinite(px) || px === 0) return '0';
  const abs = Math.abs(px);
  if (abs >= 1000) return px.toLocaleString('en-US', { maximumFractionDigits: 2 });
  if (abs >= 1) return px.toFixed(4).replace(/\.?0+$/, '');
  if (abs >= 0.01) return px.toFixed(5).replace(/\.?0+$/, '');
  return px.toFixed(7).replace(/\.?0+$/, '');
}

function formatDurationMs(ms: number): string {
  const hours = Math.max(0, ms) / (60 * 60 * 1000);
  if (hours < 1) return `${Math.round(hours * 60)}m`;
  if (hours < 48) return `${hours.toFixed(1)}h`;
  return `${(hours / 24).toFixed(1)}d`;
}

function formatHoldHours(hours: number): string {
  if (!Number.isFinite(hours) || hours <= 0) return '0h';
  if (hours < 48) return `${hours.toFixed(1)}h`;
  return `${(hours / 24).toFixed(1)}d`;
}

function formatExitReasonLabel(reason: LabExitReason): string {
  switch (reason) {
    case 'STOP_LOSS':
      return 'Stop Loss';
    case 'TRAILING_STOP':
      return 'Trail Stop';
    case 'TAKE_PROFIT':
      return 'Take Profit';
    case 'SIGNAL_EXIT':
      return 'Signal Exit';
    case 'TIME_STOP':
      return 'Time Stop';
    case 'FUNDING_EXIT':
      return 'Funding Exit';
    case 'ISO_LIQ':
      return 'Iso Liq';
    case 'END_OF_TEST':
      return 'End of Test';
    default:
      return reason;
  }
}

export const LabRunAnalyticsSection: React.FC<LabRunAnalyticsSectionProps> = ({
  detail,
  compareDetails,
  chartContainerRef,
  tradesPage,
  tradesPageSize,
  totalPages,
  loadingTradesPage,
  onChangeTradesPage,
  onChangeTradesPageSize,
}) => {
  const metrics = detail.metrics;
  if (!metrics) return null;

  const summary = detail.tradeSummary;
  const initialEquity = detail.config.initialEquity;
  const totalNetPnlUsdt = metrics.finalEquity - initialEquity;
  const yearlyEntries = Object.entries(metrics.yearlyRetPct ?? {}).sort((a, b) =>
    a[0].localeCompare(b[0])
  );

  const displayedPage = detail.tradesPage || tradesPage;
  const displayedPageSize = detail.tradesPageSize || tradesPageSize;
  const startRowIdx =
    detail.totalTradesCount === 0 ? 0 : (displayedPage - 1) * displayedPageSize + 1;
  const endRowIdx = Math.min(detail.totalTradesCount, startRowIdx + detail.trades.length - 1);

  return (
    <>
      {/* Expanded Performance & Risk KPI Grid (8 Cards) */}
      <div
        className="grid grid-cols-2 lg:grid-cols-4 gap-2.5"
        data-testid="lab-metrics-grid"
      >
        {/* 1. Total Return / CAGR / Equity */}
        <div className="rounded-md border border-border-subtle bg-surface p-2.5">
          <span className="block text-[11px] text-text-muted">Total Return / CAGR</span>
          <span
            className={`block font-mono text-sm font-semibold tabular-nums mt-0.5 ${
              metrics.retPct >= 0 ? 'text-semantic-green' : 'text-semantic-red'
            }`}
          >
            {formatPct(metrics.retPct)} ({formatPct(metrics.cagrPct)}/yr)
          </span>
          <span className="block font-mono text-[10px] text-text-muted mt-0.5 tabular-nums">
            {formatUsdt(initialEquity)} → {formatUsdt(metrics.finalEquity)} ({formatUsdt(totalNetPnlUsdt, true)})
          </span>
        </div>

        {/* 2. Risk-Adjusted Ratios */}
        <div className="rounded-md border border-border-subtle bg-surface p-2.5">
          <span className="block text-[11px] text-text-muted">Sharpe / Sortino / Calmar</span>
          <span className="block font-mono text-sm font-semibold tabular-nums text-text-primary mt-0.5">
            {metrics.sharpe.toFixed(2)} / {metrics.sortino.toFixed(2)} / {metrics.calmar.toFixed(2)}
          </span>
          <span className="block font-mono text-[10px] text-text-muted mt-0.5 tabular-nums">
            Profit Factor {formatPf(metrics.profitFactor)} · Payoff{' '}
            {summary ? `${formatPf(summary.payoffRatio)}x` : '—'}
          </span>
        </div>

        {/* 3. Drawdown & Tail Risk */}
        <div className="rounded-md border border-border-subtle bg-surface p-2.5">
          <span className="block text-[11px] text-text-muted">Max DD / Tail Risk</span>
          <span className="block font-mono text-sm font-semibold tabular-nums text-semantic-red mt-0.5">
            -{metrics.maxDdPct.toFixed(2)}%
          </span>
          <span className="block font-mono text-[10px] text-text-muted mt-0.5 tabular-nums">
            &gt;1% Loss: {metrics.tradesOver1PctLoss} · IsoLiq: {metrics.isoLiqCount}
          </span>
        </div>

        {/* 4. Win Rate & Expectancy */}
        <div className="rounded-md border border-border-subtle bg-surface p-2.5">
          <span className="block text-[11px] text-text-muted">Win Rate / Expectancy</span>
          <span className="block font-mono text-sm font-semibold tabular-nums text-text-primary mt-0.5">
            {metrics.winRate.toFixed(1)}%{' '}
            {summary ? (
              <span className="text-[11px] font-normal text-text-muted">
                ({summary.winCount}W / {summary.lossCount}L)
              </span>
            ) : (
              <span className="text-[11px] font-normal text-text-muted">({metrics.trades})</span>
            )}
          </span>
          <span className="block font-mono text-[10px] text-text-muted mt-0.5 tabular-nums">
            {summary
              ? `Exp ${formatUsdt(summary.expectancyUsdt, true)} · Avg ${summary.avgR >= 0 ? '+' : ''}${summary.avgR.toFixed(2)}R`
              : `${metrics.trades} total trades`}
          </span>
        </div>

        {/* 5. Avg Win / Avg Loss & Best / Worst */}
        <div className="rounded-md border border-border-subtle bg-surface p-2.5">
          <span className="block text-[11px] text-text-muted">Avg Win / Avg Loss</span>
          <span className="block font-mono text-xs font-semibold tabular-nums mt-0.5">
            <span className="text-semantic-green">{formatPct(metrics.avgWinPct)}</span>
            <span className="text-text-muted mx-1">/</span>
            <span className="text-semantic-red">{formatPct(metrics.avgLossPct)}</span>
          </span>
          <span className="block font-mono text-[10px] text-text-muted mt-0.5 tabular-nums">
            {summary
              ? `Best ${formatUsdt(summary.bestTradeUsdt, true)} · Worst ${formatUsdt(summary.worstTradeUsdt, true)}`
              : `Worst ${metrics.worstTradePct.toFixed(2)}%`}
          </span>
        </div>

        {/* 6. Gross PnL, Fees & Funding Drag */}
        <div className="rounded-md border border-border-subtle bg-surface p-2.5">
          <span className="block text-[11px] text-text-muted">Gross PnL / Fees / Funding</span>
          <span
            className={`block font-mono text-xs font-semibold tabular-nums mt-0.5 ${
              (summary?.grossPnlUsdt ?? totalNetPnlUsdt) >= 0
                ? 'text-semantic-green'
                : 'text-semantic-red'
            }`}
          >
            {summary ? `Gross ${formatUsdt(summary.grossPnlUsdt, true)}` : `Fees ${metrics.feesPaidPct.toFixed(2)}%`}
          </span>
          <span className="block font-mono text-[10px] text-text-muted mt-0.5 tabular-nums">
            Fees {metrics.feesPaidPct.toFixed(2)}%
            {summary ? ` (${formatUsdt(summary.feesUsdt)})` : ''} · Fund{' '}
            {metrics.fundingPaidPct.toFixed(2)}%
            {summary ? ` (${formatUsdt(summary.fundingUsdt, true)})` : ''}
          </span>
        </div>

        {/* 7. Long vs Short Breakdown */}
        <div className="rounded-md border border-border-subtle bg-surface p-2.5">
          <span className="block text-[11px] text-text-muted">Long vs Short Split</span>
          {summary ? (
            <>
              <div className="font-mono text-[10.5px] tabular-nums mt-0.5 flex items-center justify-between gap-1 whitespace-nowrap">
                <span className="text-semantic-green font-semibold">
                  L {summary.longStats.count} ({summary.longStats.winRatePct.toFixed(0)}%)
                </span>
                <span
                  className={
                    summary.longStats.netPnlUsdt >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                  }
                >
                  {formatUsdtCompact(summary.longStats.netPnlUsdt, true)}
                </span>
              </div>
              <div className="font-mono text-[10.5px] tabular-nums mt-0.5 flex items-center justify-between gap-1 whitespace-nowrap">
                <span className="text-semantic-red font-semibold">
                  S {summary.shortStats.count} ({summary.shortStats.winRatePct.toFixed(0)}%)
                </span>
                <span
                  className={
                    summary.shortStats.netPnlUsdt >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                  }
                >
                  {formatUsdtCompact(summary.shortStats.netPnlUsdt, true)}
                </span>
              </div>
            </>
          ) : (
            <span className="block font-mono text-xs text-text-muted mt-1">—</span>
          )}
        </div>

        {/* 8. Hold Time, Streaks & Median R */}
        <div className="rounded-md border border-border-subtle bg-surface p-2.5">
          <span className="block text-[11px] text-text-muted">Avg Hold / Streaks</span>
          <span className="block font-mono text-sm font-semibold tabular-nums text-text-primary mt-0.5">
            {summary ? formatHoldHours(summary.avgHoldHours) : '—'}
            {summary && summary.medianR !== null && summary.medianR !== undefined && (
              <span className="text-[11px] font-normal text-text-muted ml-1.5">
                Med {summary.medianR >= 0 ? '+' : ''}
                {summary.medianR.toFixed(2)}R
              </span>
            )}
          </span>
          <span className="block font-mono text-[10px] text-text-muted mt-0.5 tabular-nums">
            {summary
              ? `Win Streak ${summary.maxWinStreak} · Loss Streak ${summary.maxLossStreak}`
              : '—'}
          </span>
        </div>
      </div>

      {/* Yearly Returns Strip */}
      {yearlyEntries.length > 0 && (
        <div
          className="rounded-md border border-border-subtle bg-surface px-3 py-2 flex flex-wrap items-center gap-x-4 gap-y-1.5"
          data-testid="lab-yearly-returns"
        >
          <span className="text-[11px] font-semibold text-text-secondary shrink-0">
            Yearly Returns
          </span>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-xs tabular-nums">
            {yearlyEntries.map(([year, ret]) => (
              <span key={year} className="inline-flex items-center gap-1">
                <span className="text-text-muted">{year}:</span>
                <span
                  className={`font-semibold ${
                    ret >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                  }`}
                >
                  {formatPct(ret)}
                </span>
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Exit Reason Breakdown */}
      {summary && summary.exitReasons.length > 0 && (
        <div
          className="rounded-md border border-border-subtle bg-surface px-3 py-2 space-y-1.5"
          data-testid="lab-exit-reasons"
        >
          <div className="text-[11px] font-semibold text-text-secondary">
            Exit Reason Breakdown
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2 font-mono text-[11px] tabular-nums">
            {summary.exitReasons.map((item) => {
              const sharePct =
                summary.totalTrades > 0 ? (item.count / summary.totalTrades) * 100 : 0;
              return (
                <div
                  key={item.reason}
                  className="rounded border border-border-subtle/70 bg-surface-elevated px-2 py-1.5"
                >
                  <div className="flex items-center justify-between gap-1">
                    <span className="font-sans text-[11px] font-medium text-text-primary truncate">
                      {formatExitReasonLabel(item.reason)}
                    </span>
                    <span className="text-[10px] text-text-muted">
                      {item.count} ({sharePct.toFixed(0)}%)
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-1 mt-0.5 text-[10px]">
                    <span className="text-text-muted">
                      {item.count > 0 ? `${((item.winCount / item.count) * 100).toFixed(0)}% win` : '0%'}
                    </span>
                    <span
                      className={`font-semibold ${
                        item.netPnlUsdt >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                      }`}
                    >
                      {formatUsdt(item.netPnlUsdt, true)}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* UTA Spot Collateral Overlay Telemetry */}
      {metrics.spotBtcQtyFinal !== undefined && (
        <div className="rounded-md border border-accent-primary/30 bg-surface p-3 grid grid-cols-2 sm:grid-cols-5 gap-2.5 font-mono text-xs tabular-nums">
          <div>
            <span className="block font-sans text-[10px] text-text-muted">Final Spot BTC</span>
            <span className="font-semibold text-text-primary">
              {metrics.spotBtcQtyFinal.toFixed(4)} BTC
            </span>
          </div>
          <div>
            <span className="block font-sans text-[10px] text-text-muted">Rebalances</span>
            <span className="text-text-primary">{metrics.spotCollateralRebalances ?? 0}</span>
          </div>
          <div>
            <span className="block font-sans text-[10px] text-text-muted">USDT Borrow Interest</span>
            <span className="text-semantic-amber">
              {formatUsdt(metrics.usdtBorrowInterestUsdt ?? 0)}
            </span>
          </div>
          <div>
            <span className="block font-sans text-[10px] text-text-muted">BTC Haircut</span>
            <span className="text-text-primary">
              {(metrics.effectiveBtcHaircutPct ?? 5).toFixed(1)}%
            </span>
          </div>
          <div>
            <span className="block font-sans text-[10px] text-text-muted">
              Min Eff. Collateral Ratio
            </span>
            <span className="text-text-primary">
              {metrics.minEffectiveCollateralRatio !== null &&
              metrics.minEffectiveCollateralRatio !== undefined
                ? `${(metrics.minEffectiveCollateralRatio * 100).toFixed(1)}%`
                : '—'}
            </span>
          </div>
        </div>
      )}

      {/* Parity & Mechanics Notes */}
      {metrics.parityNotes && metrics.parityNotes.length > 0 && (
        <div className="rounded-md border border-border-subtle bg-surface px-3 py-2 space-y-1">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold text-text-secondary">
            <AlertTriangle className="h-3.5 w-3.5 text-semantic-amber shrink-0" aria-hidden="true" />
            <span>Execution Parity Notes</span>
          </div>
          <ul className="list-disc pl-4 space-y-0.5 text-[11px] text-text-muted">
            {metrics.parityNotes.map((note, idx) => (
              <li key={idx}>{note}</li>
            ))}
          </ul>
        </div>
      )}

      {/* Equity Curve */}
      <div
        ref={chartContainerRef}
        data-testid="lab-equity-chart"
        className="w-full h-[220px] rounded-md border border-border-subtle overflow-hidden"
      />

      {/* Run Comparison Table */}
      {compareDetails.length >= 2 && (
        <div className="rounded-md border border-border-subtle bg-surface p-3 space-y-2">
          <div className="text-xs font-semibold text-text-primary">
            Side-by-Side Run Comparison
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs font-mono tabular-nums">
              <thead>
                <tr className="border-b border-border-subtle text-[11px] font-sans text-text-muted">
                  <th className="py-1.5 pr-2">Run</th>
                  <th className="py-1.5 px-2 text-right">Return</th>
                  <th className="py-1.5 px-2 text-right">CAGR</th>
                  <th className="py-1.5 px-2 text-right">Sharpe</th>
                  <th className="py-1.5 px-2 text-right">PF</th>
                  <th className="py-1.5 px-2 text-right">Max DD</th>
                  <th className="py-1.5 pl-2 text-right">Trades</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle/50">
                {compareDetails.map((c) => (
                  <tr key={c.id}>
                    <td className="py-1.5 pr-2 font-sans text-text-primary">{c.name}</td>
                    <td className="py-1.5 px-2 text-right">
                      {c.metrics ? formatPct(c.metrics.retPct) : '—'}
                    </td>
                    <td className="py-1.5 px-2 text-right">
                      {c.metrics ? formatPct(c.metrics.cagrPct) : '—'}
                    </td>
                    <td className="py-1.5 px-2 text-right">
                      {c.metrics ? c.metrics.sharpe.toFixed(2) : '—'}
                    </td>
                    <td className="py-1.5 px-2 text-right">
                      {c.metrics ? formatPf(c.metrics.profitFactor) : '—'}
                    </td>
                    <td className="py-1.5 px-2 text-right text-semantic-red">
                      {c.metrics ? `-${c.metrics.maxDdPct.toFixed(2)}%` : '—'}
                    </td>
                    <td className="py-1.5 pl-2 text-right">{c.metrics?.trades ?? 0}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Paginated Trades Ledger */}
      <div className="space-y-2" data-testid="lab-simulated-trades">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold text-text-primary">
              Simulated Trades ({detail.totalTradesCount.toLocaleString()})
            </span>
            {detail.totalTradesCount > 0 && (
              <span className="font-mono text-[11px] text-text-muted tabular-nums">
                Showing {startRowIdx.toLocaleString()}–{endRowIdx.toLocaleString()}
                {loadingTradesPage ? ' · Loading...' : ''}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
            <label className="inline-flex items-center gap-1 text-text-muted mr-1">
              <span className="font-sans text-[11px]">Rows</span>
              <select
                aria-label="Simulated trades rows per page"
                value={tradesPageSize}
                onChange={(e) => onChangeTradesPageSize(Number(e.target.value) || 50)}
                className="rounded border border-border-strong bg-surface px-1.5 py-0.5 text-[11px] text-text-primary focus:outline-none focus:border-accent-primary"
              >
                {PAGE_SIZE_OPTIONS.map((opt) => (
                  <option key={opt} value={opt}>
                    {opt}
                  </option>
                ))}
              </select>
            </label>

            <button
              type="button"
              aria-label="First trades page"
              disabled={tradesPage <= 1 || loadingTradesPage}
              onClick={() => onChangeTradesPage(1)}
              className="rounded border border-border-strong px-1.5 py-1 hover:bg-surface-hover disabled:opacity-40 transition-colors"
            >
              <ChevronsLeft className="h-3.5 w-3.5" aria-hidden="true" />
            </button>

            <button
              type="button"
              disabled={tradesPage <= 1 || loadingTradesPage}
              onClick={() => onChangeTradesPage(Math.max(1, tradesPage - 1))}
              className="inline-flex items-center gap-0.5 rounded border border-border-strong px-2 py-0.5 hover:bg-surface-hover disabled:opacity-40 transition-colors"
            >
              <ChevronLeft className="h-3 w-3" aria-hidden="true" />
              <span>Prev</span>
            </button>

            <span className="text-text-muted px-1 tabular-nums" data-testid="lab-trades-page-indicator">
              Page {tradesPage} / {totalPages}
            </span>

            <button
              type="button"
              disabled={tradesPage >= totalPages || loadingTradesPage}
              onClick={() => onChangeTradesPage(Math.min(totalPages, tradesPage + 1))}
              className="inline-flex items-center gap-0.5 rounded border border-border-strong px-2 py-0.5 hover:bg-surface-hover disabled:opacity-40 transition-colors"
            >
              <span>Next</span>
              <ChevronRight className="h-3 w-3" aria-hidden="true" />
            </button>

            <button
              type="button"
              aria-label="Last trades page"
              disabled={tradesPage >= totalPages || loadingTradesPage}
              onClick={() => onChangeTradesPage(totalPages)}
              className="rounded border border-border-strong px-1.5 py-1 hover:bg-surface-hover disabled:opacity-40 transition-colors"
            >
              <ChevronsRight className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>

        {detail.trades.length === 0 ? (
          <p className="text-xs text-text-muted py-4 text-center">
            No closed trades in this simulation window.
          </p>
        ) : (
          <div className="overflow-x-auto rounded-md border border-border-subtle">
            <table className="w-full text-left border-collapse text-[11px]">
              <thead className="bg-surface">
                <tr className="border-b border-border-subtle text-[10px] text-text-muted whitespace-nowrap">
                  <th className="py-1.5 px-1.5 text-right">#</th>
                  <th className="py-1.5 px-1.5">Symbol</th>
                  <th className="py-1.5 px-1.5">Side</th>
                  <th className="py-1.5 px-1.5">Window / Hold</th>
                  <th className="py-1.5 px-1.5 text-right">Entry → Exit Px</th>
                  <th className="py-1.5 px-1.5 text-right">Notional</th>
                  <th className="py-1.5 px-1.5">Reason</th>
                  <th className="py-1.5 px-1.5 text-right">Fee / Fund</th>
                  <th className="py-1.5 px-1.5 text-right">R / Eq%</th>
                  <th className="py-1.5 px-1.5 text-right">Net PnL</th>
                </tr>
              </thead>
              <tbody
                className={`divide-y divide-border-subtle/50 font-mono tabular-nums transition-opacity ${
                  loadingTradesPage ? 'opacity-60' : 'opacity-100'
                }`}
              >
                {detail.trades.map((t, idx) => {
                  const rowNum = startRowIdx + idx;
                  const notional = t.qty * t.entryPrice;
                  const holdStr = formatDurationMs(t.exitTime - t.entryTime);
                  return (
                    <tr key={t.id} className="hover:bg-surface-hover/40 whitespace-nowrap">
                      <td className="py-1.5 px-1.5 text-right text-[10px] text-text-muted">
                        {rowNum}
                      </td>
                      <td className="py-1.5 px-1.5 font-semibold text-text-primary">{t.symbol}</td>
                      <td
                        className={`py-1.5 px-1.5 font-semibold ${
                          t.side === 'LONG' ? 'text-semantic-green' : 'text-semantic-red'
                        }`}
                      >
                        {t.side}
                      </td>
                      <td
                        className="py-1.5 px-1.5 text-[10px] text-text-muted"
                        title={`${formatDateTimeFull(t.entryTime)} → ${formatDateTimeFull(t.exitTime)}`}
                      >
                        {formatDateCompact(t.entryTime)}→{formatDateCompact(t.exitTime)}{' '}
                        <span className="text-text-secondary">({holdStr})</span>
                      </td>
                      <td className="py-1.5 px-1.5 text-right text-[10px] text-text-secondary">
                        {formatPriceSmart(t.entryPrice)}→{formatPriceSmart(t.exitPrice)}
                      </td>
                      <td className="py-1.5 px-1.5 text-right text-[10px] text-text-secondary">
                        {formatUsdtCompact(notional)}
                      </td>
                      <td className="py-1.5 px-1.5 text-[10px] text-text-secondary">
                        {formatExitReasonLabel(t.exitReason)}
                      </td>
                      <td className="py-1.5 px-1.5 text-right text-[10px] text-text-muted">
                        -{t.feesUsdt.toFixed(1)}/
                        <span
                          className={
                            t.fundingUsdt >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                          }
                        >
                          {t.fundingUsdt >= 0 ? '+' : ''}
                          {t.fundingUsdt.toFixed(1)}
                        </span>
                      </td>
                      <td
                        className={`py-1.5 px-1.5 text-right text-[10px] ${
                          t.rMultiple >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                        }`}
                      >
                        {t.rMultiple >= 0 ? '+' : ''}
                        {t.rMultiple.toFixed(2)}R{' '}
                        <span className="text-text-muted">
                          ({t.pnlPctEquity >= 0 ? '+' : ''}
                          {t.pnlPctEquity.toFixed(2)}%)
                        </span>
                      </td>
                      <td
                        className={`py-1.5 px-1.5 text-right font-semibold ${
                          t.netPnl >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                        }`}
                      >
                        {formatUsdt(t.netPnl, true)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
};
