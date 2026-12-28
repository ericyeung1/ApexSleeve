import React, { useMemo } from 'react';
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Flame,
  Search,
  X,
} from 'lucide-react';
import type {
  LabExitReason,
  LabHighlightTrade,
  LabRunDetail,
  LabYearlyExitCounts,
  LabYearlyTradeStat,
  PositionSide,
} from '../../shared/schemas/trading';
import type { StrategySpec } from '../../shared/schemas/strategySpec';
import {
  computeMonthlyReturnsHeatmap,
  detectPartialUtcYear,
} from '../features/strategy-lab/labTradeSummary';
import { formatPct, formatUsdt } from '../utils/format';

export type LabChartMode = 'EQUITY' | 'RETURN_PCT' | 'DRAWDOWN';
export type LabTradeSortBy = 'EXIT_DESC' | 'EXIT_ASC' | 'PNL_DESC' | 'PNL_ASC' | 'R_DESC' | 'R_ASC';

export interface LabTradeFilterState {
  symbol: string;
  side: '' | PositionSide;
  outcome: '' | 'WIN' | 'LOSS';
  exitReason: '' | LabExitReason;
  sortBy: LabTradeSortBy;
}

interface LabRunAnalyticsSectionProps {
  detail: LabRunDetail;
  compareDetails: readonly LabRunDetail[];
  chartContainerRef: React.RefObject<HTMLDivElement | null>;
  chartMode: LabChartMode;
  onChangeChartMode: (mode: LabChartMode) => void;
  tradesPage: number;
  tradesPageSize: number;
  totalPages: number;
  loadingTradesPage: boolean;
  tradeFilters: LabTradeFilterState;
  onChangeTradeFilters: (patch: Partial<LabTradeFilterState>) => void;
  onResetTradeFilters: () => void;
  onChangeTradesPage: (nextPage: number) => void;
  onChangeTradesPageSize: (nextSize: number) => void;
}

const PAGE_SIZE_OPTIONS = [25, 50, 100] as const;

const MONTH_LABELS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

const EXIT_REASON_OPTIONS: Array<{ value: LabExitReason; label: string }> = [
  { value: 'TAKE_PROFIT', label: 'Take Profit' },
  { value: 'STOP_LOSS', label: 'Stop Loss' },
  { value: 'TRAILING_STOP', label: 'Trail Stop' },
  { value: 'SIGNAL_EXIT', label: 'Signal Exit' },
  { value: 'TIME_STOP', label: 'Time Stop' },
  { value: 'FUNDING_EXIT', label: 'Funding Exit' },
  { value: 'ISO_LIQ', label: 'Iso Liq' },
  { value: 'END_OF_TEST', label: 'End of Test' },
];

function formatDateShort(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

function formatDateCompact(ts: number): string {
  return new Date(ts).toISOString().slice(2, 10);
}

function formatDateWindowCompact(entryTs: number, exitTs: number): string {
  const start = formatDateCompact(entryTs);
  const end = formatDateCompact(exitTs);
  return start.slice(0, 2) === end.slice(0, 2)
    ? `${start} → ${end.slice(3)}`
    : `${start} → ${end}`;
}

function formatDateTimeShort(ts: number): string {
  const iso = new Date(ts).toISOString();
  return `${iso.slice(2, 10)} ${iso.slice(11, 16)}`;
}

function formatDateTimeFull(ts: number): string {
  const iso = new Date(ts).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

function formatUsdtCompact(val: number, signed: boolean = false): string {
  const abs = Math.abs(val);
  const sign = val < 0 ? '-' : signed && val > 0 ? '+' : '';
  if (abs >= 1_000_000) {
    return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  }
  if (abs >= 10_000) {
    return `${sign}$${abs.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
  }
  return `${sign}$${abs.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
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

function formatExitReasonShort(reason: LabExitReason): string {
  switch (reason) {
    case 'STOP_LOSS':
      return 'SL';
    case 'TRAILING_STOP':
      return 'TRAIL';
    case 'TAKE_PROFIT':
      return 'TP';
    case 'SIGNAL_EXIT':
      return 'SIG';
    case 'TIME_STOP':
      return 'TIME';
    case 'FUNDING_EXIT':
      return 'FUND';
    case 'ISO_LIQ':
      return 'LIQ';
    case 'END_OF_TEST':
      return 'EOT';
    default:
      return reason;
  }
}

function formatSignedPctFixed(val: number, decimals: number = 2): string {
  if (!Number.isFinite(val)) return '—';
  const sign = val > 0 ? '+' : '';
  return `${sign}${val.toFixed(decimals)}%`;
}

function getHeatmapCellClasses(val: number | null): string {
  if (val === null) return 'text-text-muted/40';
  if (val === 0) return 'bg-surface/40 text-text-muted';
  if (val > 0) {
    if (val >= 15) return 'bg-semantic-green/35 text-text-primary font-semibold';
    if (val >= 7) return 'bg-semantic-green/25 text-semantic-green font-medium';
    if (val >= 2) return 'bg-semantic-green/15 text-semantic-green';
    return 'bg-semantic-green/10 text-semantic-green';
  }
  if (val <= -15) return 'bg-semantic-red/35 text-text-primary font-semibold';
  if (val <= -7) return 'bg-semantic-red/25 text-semantic-red font-medium';
  if (val <= -2) return 'bg-semantic-red/15 text-semantic-red';
  return 'bg-semantic-red/10 text-semantic-red';
}

function isFundingBleedTrade(trade: LabHighlightTrade): boolean {
  if (trade.fundingUsdt >= -1e-6) return false;
  const absFunding = Math.abs(trade.fundingUsdt);
  if (trade.netPnl < 0 && absFunding >= Math.abs(trade.netPnl) * 0.35) {
    return true;
  }
  if (trade.grossPnl > 0 && absFunding >= trade.grossPnl * 0.5) {
    return true;
  }
  return false;
}

function sumExitCounts(stats: readonly LabYearlyTradeStat[]): LabYearlyExitCounts {
  return stats.reduce<LabYearlyExitCounts>(
    (acc, row) => ({
      sl: acc.sl + row.exitCounts.sl,
      tp: acc.tp + row.exitCounts.tp,
      time: acc.time + row.exitCounts.time,
      fund: acc.fund + row.exitCounts.fund,
      signal: acc.signal + row.exitCounts.signal,
      trail: acc.trail + row.exitCounts.trail,
      isoLiq: acc.isoLiq + row.exitCounts.isoLiq,
      endOfTest: acc.endOfTest + row.exitCounts.endOfTest,
    }),
    { sl: 0, tp: 0, time: 0, fund: 0, signal: 0, trail: 0, isoLiq: 0, endOfTest: 0 }
  );
}

function formatExitCountsTooltip(c: LabYearlyExitCounts): string {
  const parts = [
    `SL: ${c.sl}`,
    `TP: ${c.tp}`,
    `TIME: ${c.time}`,
    `FUND: ${c.fund}`,
  ];
  if (c.signal > 0) parts.push(`SIGNAL: ${c.signal}`);
  if (c.trail > 0) parts.push(`TRAIL: ${c.trail}`);
  if (c.isoLiq > 0) parts.push(`ISO_LIQ: ${c.isoLiq}`);
  if (c.endOfTest > 0) parts.push(`END_OF_TEST: ${c.endOfTest}`);
  return parts.join(' · ');
}

interface ParsedFrozenSpecMeta {
  specId?: string;
  specName?: string;
  symbolMode?: string;
  topN?: number;
  spotOverlay?: StrategySpec['spotCollateralOverlay'];
  backtestDefaults?: StrategySpec['backtestDefaults'];
}

function parseFrozenSpecMeta(json: string | null | undefined): ParsedFrozenSpecMeta {
  if (!json) return {};
  try {
    const raw = JSON.parse(json) as Record<string, unknown>;
    const nestedSpec =
      raw.customSpec && typeof raw.customSpec === 'object'
        ? (raw.customSpec as Record<string, unknown>)
        : raw;

    const universe =
      nestedSpec.universe && typeof nestedSpec.universe === 'object'
        ? (nestedSpec.universe as Record<string, unknown>)
        : undefined;

    const spotOverlay =
      nestedSpec.spotCollateralOverlay && typeof nestedSpec.spotCollateralOverlay === 'object'
        ? (nestedSpec.spotCollateralOverlay as StrategySpec['spotCollateralOverlay'])
        : undefined;

    const backtestDefaults =
      nestedSpec.backtestDefaults && typeof nestedSpec.backtestDefaults === 'object'
        ? (nestedSpec.backtestDefaults as StrategySpec['backtestDefaults'])
        : undefined;

    return {
      specId: typeof nestedSpec.id === 'string' ? nestedSpec.id : undefined,
      specName: typeof nestedSpec.name === 'string' ? nestedSpec.name : undefined,
      symbolMode: typeof universe?.symbolMode === 'string' ? universe.symbolMode : undefined,
      topN: typeof universe?.topN === 'number' ? universe.topN : undefined,
      spotOverlay,
      backtestDefaults,
    };
  } catch {
    return {};
  }
}

interface MetricRowProps {
  label: string;
  title?: string;
  value: React.ReactNode;
}

const MetricRow: React.FC<MetricRowProps> = ({ label, title, value }) => (
  <div className="flex items-center justify-between gap-3 py-1.5 text-xs" title={title}>
    <span className="text-text-muted">{label}</span>
    <span className="font-mono tabular-nums text-text-primary text-right">{value}</span>
  </div>
);

interface HighlightTradesTableProps {
  title: string;
  subtitle: string;
  trades: readonly LabHighlightTrade[];
  variant: 'worst' | 'best';
  activeSymbolFilter: string;
  onSelectSymbol: (symbol: string) => void;
}

const HighlightTradesTable: React.FC<HighlightTradesTableProps> = ({
  title,
  subtitle,
  trades,
  variant,
  activeSymbolFilter,
  onSelectSymbol,
}) => (
  <div className="space-y-2">
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h4 className="text-xs font-semibold text-text-primary">{title}</h4>
      <span className="text-[11px] text-text-muted">{subtitle}</span>
    </div>
    <div className="overflow-x-auto rounded-md border border-border-subtle">
      <table className="w-full text-left border-collapse text-xs">
        <thead className="bg-surface sticky top-0 z-10">
          <tr className="border-b border-border-subtle text-[11px] text-text-muted whitespace-nowrap">
            <th className="py-1.5 px-2 font-medium">Symbol</th>
            <th className="py-1.5 px-1.5 font-medium">Side</th>
            <th className="py-1.5 px-1.5 font-medium">Window (UTC)</th>
            <th className="py-1.5 px-1.5 font-medium">Exit</th>
            <th className="py-1.5 px-1.5 font-medium text-right">Gross</th>
            <th className="py-1.5 px-1.5 font-medium text-right">Fees</th>
            <th
              className="py-1.5 px-1.5 font-medium text-right"
              title="Net funding cashflow (+ = received, - = paid)"
            >
              Funding
            </th>
            <th className="py-1.5 px-1.5 font-medium text-right">Net PnL</th>
            <th
              className="py-1.5 px-1.5 font-medium text-right"
              title="Trade net PnL as % of entry equity"
            >
              % Eq
            </th>
            <th className="py-1.5 px-2 font-medium text-right">R</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border-subtle/50 font-mono text-[11px] tabular-nums">
          {trades.map((t, idx) => {
            const fundingBleed = isFundingBleedTrade(t);
            const holdStr = formatDurationMs(t.exitTime - t.entryTime);
            const isFiltered = activeSymbolFilter.trim().toUpperCase() === t.symbol;
            return (
              <tr
                key={`${variant}-${t.symbol}-${t.exitTime}-${idx}`}
                className={`whitespace-nowrap transition-colors ${
                  fundingBleed
                    ? 'bg-semantic-amber/10 hover:bg-semantic-amber/15'
                    : isFiltered
                      ? 'bg-accent-primary/15'
                      : 'hover:bg-surface-hover/40'
                }`}
              >
                <td className="py-1.5 px-2">
                  <button
                    type="button"
                    onClick={() => onSelectSymbol(isFiltered ? '' : t.symbol)}
                    className="font-semibold text-text-primary hover:text-accent-primary transition-colors text-left"
                    title="Click to filter Simulated Trades by this symbol"
                  >
                    {t.symbol}
                  </button>
                </td>
                <td
                  className={`py-1.5 px-1.5 font-semibold ${
                    t.side === 'LONG' ? 'text-semantic-green' : 'text-semantic-red'
                  }`}
                >
                  {t.side === 'LONG' ? 'L' : 'S'}
                </td>
                <td
                  className="py-1.5 px-1.5 text-text-muted"
                  title={`${formatDateTimeFull(t.entryTime)} → ${formatDateTimeFull(t.exitTime)} (Hold ${holdStr})`}
                >
                  {formatDateWindowCompact(t.entryTime, t.exitTime)}
                </td>
                <td
                  className="py-1.5 px-1.5 font-sans text-text-secondary"
                  title={formatExitReasonLabel(t.exitReason)}
                >
                  {formatExitReasonShort(t.exitReason)}
                </td>
                <td
                  className={`py-1.5 px-1.5 text-right ${
                    t.grossPnl >= 0 ? 'text-text-secondary' : 'text-semantic-red/90'
                  }`}
                >
                  {formatUsdtCompact(t.grossPnl, true)}
                </td>
                <td className="py-1.5 px-1.5 text-right text-text-muted">
                  -{formatUsdtCompact(Math.abs(t.feesUsdt))}
                </td>
                <td
                  className={`py-1.5 px-1.5 text-right ${
                    fundingBleed
                      ? 'text-semantic-amber font-semibold'
                      : t.fundingUsdt >= 0
                        ? 'text-semantic-green'
                        : 'text-semantic-red'
                  }`}
                  title={
                    fundingBleed
                      ? `Funding bleed: paid ${formatUsdtCompact(Math.abs(t.fundingUsdt))} in funding`
                      : 'Net funding (+ = received, - = paid)'
                  }
                >
                  <span className="inline-flex items-center justify-end gap-1">
                    {fundingBleed && (
                      <span className="inline-flex items-center gap-0.5 rounded bg-semantic-amber/20 px-1 py-0.5 font-sans text-[10px] font-semibold text-semantic-amber">
                        <Flame className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                        <span>Bleed</span>
                      </span>
                    )}
                    <span>{formatUsdtCompact(t.fundingUsdt, true)}</span>
                  </span>
                </td>
                <td
                  className={`py-1.5 px-1.5 text-right font-semibold ${
                    t.netPnl >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                  }`}
                >
                  {formatUsdtCompact(t.netPnl, true)}
                </td>
                <td
                  className={`py-1.5 px-1.5 text-right font-semibold ${
                    t.pnlPctEquity >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                  }`}
                >
                  {formatSignedPctFixed(t.pnlPctEquity, 2)}
                </td>
                <td
                  className={`py-1.5 px-2 text-right ${
                    t.rMultiple >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                  }`}
                >
                  {t.rMultiple >= 0 ? '+' : ''}
                  {t.rMultiple.toFixed(2)}R
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  </div>
);

export const LabRunAnalyticsSection: React.FC<LabRunAnalyticsSectionProps> = ({
  detail,
  compareDetails,
  chartContainerRef,
  chartMode,
  onChangeChartMode,
  tradesPage,
  tradesPageSize,
  totalPages,
  loadingTradesPage,
  tradeFilters,
  onChangeTradeFilters,
  onResetTradeFilters,
  onChangeTradesPage,
  onChangeTradesPageSize,
}) => {
  const metrics = detail.metrics;
  const specMeta = useMemo(
    () => parseFrozenSpecMeta(detail.strategySpecJson),
    [detail.strategySpecJson]
  );

  const monthlyHeatmap = useMemo(
    () => computeMonthlyReturnsHeatmap(detail.equityCurve, detail.config.initialEquity),
    [detail.equityCurve, detail.config.initialEquity]
  );

  if (!metrics) return null;

  const summary = detail.tradeSummary;
  const initialEquity = detail.config.initialEquity;
  const totalNetPnlUsdt = metrics.finalEquity - initialEquity;

  const curveStart = detail.equityCurve[0]?.timestamp ?? null;
  const curveEnd = detail.equityCurve[detail.equityCurve.length - 1]?.timestamp ?? null;
  const simStartTs = metrics.startTime ?? curveStart;
  const simEndTs = metrics.endTime ?? curveEnd;
  const barsCount = metrics.barsSimulated ?? detail.equityCurve.length;

  const peakEquity = detail.equityCurve.reduce(
    (max, pt) => (pt.equity > max ? pt.equity : max),
    initialEquity
  );

  // Resolve Run Config Summary Banner values cleanly (supporting legacy runs too)
  const sourceLabel = detail.config.sourceType === 'CUSTOM_SPEC' ? 'CUSTOM_SPEC' : 'PRESET';
  const strategyIdLabel =
    detail.config.sourceType === 'CUSTOM_SPEC'
      ? (specMeta.specId ?? detail.strategyId ?? detail.config.strategyId ?? detail.name)
      : (detail.preset ?? detail.config.preset ?? detail.name);

  const universeModeLabel =
    detail.config.universeMode === 'ALL_SYNCED' || detail.config.universeMode === 'DYNAMIC_EXCHANGE_WIDE'
      ? detail.config.universeMode
      : (specMeta.symbolMode ?? 'FIXED');
  const symbolCountUsed = metrics.symbolsEvaluated ?? detail.config.symbols.length;

  const exitFillTimingLabel =
    detail.config.exitFillTiming ??
    specMeta.backtestDefaults?.exitFillTiming ??
    'NEXT_BAR_OPEN';
  const slSlippageBps =
    detail.config.stopLossSlippageBps ??
    specMeta.backtestDefaults?.stopLossSlippageBps ??
    detail.config.slippageBps;

  const spotOverlay = specMeta.spotOverlay?.enabled ? specMeta.spotOverlay : undefined;
  const hasSpotOverlay = Boolean(spotOverlay || metrics.spotBtcQtyFinal !== undefined);
  const spotSymbol = spotOverlay?.symbol ?? 'BTCUSDT';
  const spotTargetWeightPct =
    spotOverlay?.targetWeight !== undefined ? spotOverlay.targetWeight * 100 : 100;
  const spotRebalFreq = spotOverlay?.rebalanceFreq ?? 'MONTHLY';
  const spotHaircutPct =
    metrics.effectiveBtcHaircutPct ?? spotOverlay?.btcHaircutPct ?? 0;
  const spotBorrowAprPct = spotOverlay?.usdtBorrowAprPct ?? 8;
  const shortCompoundingMode =
    metrics.shortCompoundingMode ?? detail.config.shortCompoundingMode ?? 'MTM_EQUITY';

  // Build unified Yearly Breakdown rows (merging yearlyRetPct, yearlyBenchmarkRetPct, and summary.yearlyStats)
  const yearlyStatsByYear = new Map<string, LabYearlyTradeStat>();
  for (const row of summary?.yearlyStats ?? []) {
    yearlyStatsByYear.set(row.year, row);
  }
  const allYearKeys = Array.from(
    new Set([
      ...Object.keys(metrics.yearlyRetPct ?? {}),
      ...Object.keys(metrics.yearlyBenchmarkRetPct ?? {}),
      ...Array.from(yearlyStatsByYear.keys()),
    ])
  ).sort((a, b) => a.localeCompare(b));

  const hasBenchmarkYearly = Boolean(
    metrics.yearlyBenchmarkRetPct && Object.keys(metrics.yearlyBenchmarkRetPct).length > 0
  );
  const hasBenchmarkOverall = typeof metrics.benchmarkRetPct === 'number';
  const overallAlphaPct =
    hasBenchmarkOverall && metrics.benchmarkRetPct !== undefined
      ? metrics.retPct - metrics.benchmarkRetPct
      : null;

  const yearsWithReturn = allYearKeys.filter(
    (yr) => typeof metrics.yearlyRetPct?.[yr] === 'number'
  );
  const positiveYearsCount = yearsWithReturn.filter(
    (yr) => (metrics.yearlyRetPct?.[yr] ?? 0) > 0
  ).length;
  const totalExitCounts = sumExitCounts(summary?.yearlyStats ?? []);

  const topWorstTrades = summary?.topWorstTrades ?? [];
  const topBestTrades = summary?.topBestTrades ?? [];

  const displayedPage = detail.tradesPage || tradesPage;
  const displayedPageSize = detail.tradesPageSize || tradesPageSize;
  const startRowIdx =
    detail.totalTradesCount === 0 ? 0 : (displayedPage - 1) * displayedPageSize + 1;
  const endRowIdx = Math.min(detail.totalTradesCount, startRowIdx + detail.trades.length - 1);

  const hasActiveFilters = Boolean(
    tradeFilters.symbol.trim() ||
      tradeFilters.side ||
      tradeFilters.outcome ||
      tradeFilters.exitReason ||
      tradeFilters.sortBy !== 'EXIT_DESC'
  );

  return (
    <div className="space-y-6">
      {/* ================================================================== */}
      {/* 1. RUN CONFIG SUMMARY BANNER                                       */}
      {/* ================================================================== */}
      <div
        data-testid="lab-config-banner"
        className="rounded-md border border-border-subtle bg-surface/60 px-3.5 py-2.5 text-xs"
      >
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5">
          <div className="flex items-center gap-1.5">
            <span className="text-text-muted">Strategy</span>
            <span className="font-mono font-semibold text-text-primary">{strategyIdLabel}</span>
            <span className="font-mono text-[10px] uppercase tracking-wider text-text-muted border border-border-subtle rounded px-1.5 py-0.5">
              {sourceLabel}
            </span>
          </div>

          <div className="flex items-center gap-1.5 font-mono tabular-nums">
            <span className="font-sans text-text-muted">Window</span>
            <span className="text-text-primary font-medium">{detail.timeframe}</span>
            {simStartTs && simEndTs && (
              <span className="text-text-secondary">
                · {formatDateShort(simStartTs)} → {formatDateShort(simEndTs)}
              </span>
            )}
            {barsCount > 0 && (
              <span className="text-text-muted">({barsCount.toLocaleString()} bars)</span>
            )}
          </div>

          <div className="flex items-center gap-1.5 font-mono tabular-nums">
            <span className="font-sans text-text-muted">Universe</span>
            <span className="text-text-primary">
              {universeModeLabel}
              {specMeta.symbolMode === 'DYNAMIC_TOP_N' && specMeta.topN
                ? ` (Top ${specMeta.topN})`
                : ''}{' '}
              · {symbolCountUsed.toLocaleString()} syms
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono tabular-nums text-[11px] text-text-secondary">
            <span>
              <span className="font-sans text-text-muted">Start </span>
              {formatUsdtCompact(initialEquity)}
            </span>
            <span>
              <span className="font-sans text-text-muted">M/T Fees </span>
              {detail.config.feeBpsMaker}/{detail.config.feeBpsTaker} bps
            </span>
            <span>
              <span className="font-sans text-text-muted">Slip/SL </span>
              {detail.config.slippageBps}/{slSlippageBps} bps
            </span>
            <span>
              <span className="font-sans text-text-muted">Exit Fill </span>
              {exitFillTimingLabel}
            </span>
            <span>
              <span className="font-sans text-text-muted">Funding </span>
              <span
                className={
                  detail.config.includeFunding ? 'text-text-primary' : 'text-semantic-amber'
                }
              >
                {detail.config.includeFunding ? 'ON' : 'OFF'}
              </span>
            </span>
          </div>
        </div>

        {hasSpotOverlay && (
          <div className="mt-2 pt-2 border-t border-border-subtle/70 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] font-mono tabular-nums text-text-secondary">
            <span className="font-sans font-semibold text-accent-primary">
              UTA Spot Collateral Overlay
            </span>
            <span>
              {spotSymbol} · {spotTargetWeightPct.toFixed(0)}% target
            </span>
            <span>
              <span className="font-sans text-text-muted">Rebalance </span>
              {spotRebalFreq}
            </span>
            <span>
              <span className="font-sans text-text-muted">Haircut </span>
              {spotHaircutPct.toFixed(1)}%
            </span>
            <span>
              <span className="font-sans text-text-muted">Borrow APR </span>
              {spotBorrowAprPct.toFixed(1)}%
            </span>
            <span>
              <span className="font-sans text-text-muted">Compounding </span>
              {shortCompoundingMode}
            </span>
          </div>
        )}
      </div>

      {/* ================================================================== */}
      {/* 2. HERO PERFORMANCE STRIP                                          */}
      {/* ================================================================== */}
      <div
        className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 border-y border-border-subtle divide-y sm:divide-y-0 sm:divide-x divide-border-subtle"
        data-testid="lab-metrics-grid"
      >
        <div className="py-3 pr-4">
          <div className="text-[11px] font-medium text-text-muted">Total Return</div>
          <div
            className={`font-mono text-xl font-semibold tabular-nums tracking-tight mt-0.5 ${
              metrics.retPct >= 0 ? 'text-semantic-green' : 'text-semantic-red'
            }`}
          >
            {formatPct(metrics.retPct)}
          </div>
          <div className="font-mono text-[11px] text-text-muted tabular-nums mt-0.5">
            Net {formatUsdtCompact(totalNetPnlUsdt, true)}
            {hasBenchmarkOverall && metrics.benchmarkRetPct !== undefined && (
              <span>
                {' '}
                · BTC{' '}
                <span
                  className={
                    metrics.benchmarkRetPct >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                  }
                >
                  {formatPct(metrics.benchmarkRetPct)}
                </span>
              </span>
            )}
          </div>
        </div>

        <div className="py-3 sm:px-4">
          <div className="text-[11px] font-medium text-text-muted">CAGR</div>
          <div
            className={`font-mono text-xl font-semibold tabular-nums tracking-tight mt-0.5 ${
              metrics.cagrPct >= 0 ? 'text-semantic-green' : 'text-semantic-red'
            }`}
          >
            {formatPct(metrics.cagrPct)}
            <span className="text-xs font-normal text-text-muted">/yr</span>
          </div>
          <div className="font-mono text-[11px] text-text-muted tabular-nums mt-0.5">
            {formatUsdtCompact(initialEquity)} → {formatUsdtCompact(metrics.finalEquity)}
          </div>
        </div>

        <div className="py-3 lg:px-4">
          <div className="text-[11px] font-medium text-text-muted">Sharpe Ratio</div>
          <div className="font-mono text-xl font-semibold tabular-nums tracking-tight text-text-primary mt-0.5">
            {metrics.sharpe.toFixed(2)}
          </div>
          <div className="font-mono text-[11px] text-text-muted tabular-nums mt-0.5">
            Sortino {metrics.sortino.toFixed(2)} · Calmar {metrics.calmar.toFixed(2)}
          </div>
        </div>

        <div className="py-3 sm:px-4">
          <div className="text-[11px] font-medium text-text-muted">Max Drawdown</div>
          <div className="font-mono text-xl font-semibold tabular-nums tracking-tight text-semantic-red mt-0.5">
            -{metrics.maxDdPct.toFixed(2)}%
          </div>
          <div className="font-mono text-[11px] text-text-muted tabular-nums mt-0.5">
            PF {formatPf(metrics.profitFactor)} · Payoff{' '}
            {summary ? `${formatPf(summary.payoffRatio)}x` : '—'}
          </div>
        </div>

        <div className="py-3 lg:pl-4 col-span-2 sm:col-span-1">
          <div className="text-[11px] font-medium text-text-muted">Win Rate</div>
          <div className="font-mono text-xl font-semibold tabular-nums tracking-tight text-text-primary mt-0.5">
            {metrics.winRate.toFixed(1)}%
            <span className="text-xs font-normal text-text-muted ml-1.5">
              {metrics.trades.toLocaleString()} trades
            </span>
          </div>
          <div className="font-mono text-[11px] text-text-muted tabular-nums mt-0.5">
            {summary
              ? `${summary.winCount}W / ${summary.lossCount}L · Avg ${summary.avgR >= 0 ? '+' : ''}${summary.avgR.toFixed(2)}R`
              : `Worst ${metrics.worstTradePct.toFixed(2)}%`}
          </div>
        </div>
      </div>

      {/* ================================================================== */}
      {/* 3. FULL-WIDTH INTERACTIVE EQUITY / RETURN / DRAWDOWN CHART         */}
      {/* ================================================================== */}
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
            <h4 className="text-xs font-semibold text-text-primary">
              {chartMode === 'EQUITY'
                ? 'Equity Curve (USDT)'
                : chartMode === 'RETURN_PCT'
                  ? 'Cumulative Return (%)'
                  : 'Underwater Drawdown (%)'}
            </h4>
            {curveStart && curveEnd && (
              <span className="font-mono text-[11px] text-text-muted tabular-nums">
                {formatDateShort(curveStart)} → {formatDateShort(curveEnd)} · Peak{' '}
                {formatUsdtCompact(peakEquity)}
              </span>
            )}
          </div>

          <div
            role="group"
            aria-label="Chart display mode"
            className="inline-flex items-center rounded-md border border-border-subtle bg-surface p-0.5 text-[11px]"
          >
            {(
              [
                { id: 'EQUITY', label: 'Equity ($)' },
                { id: 'RETURN_PCT', label: 'Return (%)' },
                { id: 'DRAWDOWN', label: 'Drawdown (%)' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => onChangeChartMode(opt.id)}
                className={`rounded px-2.5 py-1 font-medium whitespace-nowrap transition-colors ${
                  chartMode === opt.id
                    ? 'bg-accent-primary text-text-primary'
                    : 'text-text-muted hover:text-text-primary'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div
          ref={chartContainerRef}
          data-testid="lab-equity-chart"
          className="w-full h-[270px] rounded-md border border-border-subtle overflow-hidden"
        />
      </div>

      {/* ================================================================== */}
      {/* 4. FULL YEARLY BREAKDOWN TABLE                                     */}
      {/* ================================================================== */}
      {allYearKeys.length > 0 && (
        <div className="space-y-2 pt-2 border-t border-border-subtle" data-testid="lab-yearly-returns">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2.5">
              <h4 className="text-xs font-semibold text-text-primary">
                Yearly Performance Breakdown
              </h4>
              {yearsWithReturn.length > 0 && (
                <span
                  className={`font-mono text-[11px] tabular-nums rounded border px-1.5 py-0.5 ${
                    positiveYearsCount === yearsWithReturn.length
                      ? 'border-semantic-green/40 bg-semantic-green/10 text-semantic-green'
                      : 'border-border-subtle bg-surface text-text-secondary'
                  }`}
                >
                  {positiveYearsCount} / {yearsWithReturn.length} positive
                </span>
              )}
            </div>
            <span className="text-[11px] text-text-muted">
              * Partial year · Funding (+ received / - paid) · Avg % Eq = mean trade PnL % of entry equity
            </span>
          </div>

          <div className="overflow-x-auto rounded-md border border-border-subtle">
            <table className="w-full text-left border-collapse text-xs">
              <thead className="bg-surface sticky top-0 z-10">
                <tr className="border-b border-border-subtle text-[11px] text-text-muted whitespace-nowrap">
                  <th className="py-2 px-2.5 font-medium">Year</th>
                  <th className="py-2 px-2 font-medium text-right">Total Ret %</th>
                  {hasBenchmarkYearly && (
                    <>
                      <th
                        className="py-2 px-2 font-medium text-right"
                        title={`Buy-and-hold return for ${detail.config.benchmarkSymbol} over the same UTC year`}
                      >
                        BTC Ret %
                      </th>
                      <th
                        className="py-2 px-2 font-medium text-right"
                        title="Strategy Total Ret % minus BTC Ret %"
                      >
                        Alpha vs BTC
                      </th>
                    </>
                  )}
                  <th className="py-2 px-2 font-medium text-right">Trades</th>
                  <th className="py-2 px-2 font-medium text-right">W / L</th>
                  <th className="py-2 px-2 font-medium text-right">Win %</th>
                  <th className="py-2 px-2 font-medium text-right">PF</th>
                  <th
                    className="py-2 px-2 font-medium text-right"
                    title="Mean trade net PnL as % of entry equity"
                  >
                    Avg % Eq
                  </th>
                  <th className="py-2 px-2 font-medium text-right">Net PnL</th>
                  <th className="py-2 px-2 font-medium text-right">Fees</th>
                  <th
                    className="py-2 px-2 font-medium text-right"
                    title="Net funding cashflow (+ = received, - = paid)"
                  >
                    Funding
                  </th>
                  <th
                    className="py-2 px-2 font-medium text-right"
                    title="Compact exit count breakdown: Stop Loss / Take Profit / Time Stop / Funding Exit"
                  >
                    Exits (SL/TP/T/F)
                  </th>
                  <th className="py-2 px-2.5 font-medium text-right">Avg Hold</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle/50 font-mono text-[11px] tabular-nums">
                {allYearKeys.map((year) => {
                  const totalRet = metrics.yearlyRetPct?.[year];
                  const btcRet = metrics.yearlyBenchmarkRetPct?.[year];
                  const alphaPct =
                    typeof totalRet === 'number' && typeof btcRet === 'number'
                      ? totalRet - btcRet
                      : null;
                  const yrStat = yearlyStatsByYear.get(year);
                  const partial = detectPartialUtcYear(year, simStartTs, simEndTs);

                  return (
                    <tr key={year} className="hover:bg-surface-hover/40 whitespace-nowrap">
                      <td
                        className="py-2 px-2.5 font-semibold text-text-primary"
                        title={partial.reason ?? `Full UTC calendar year ${year}`}
                      >
                        {year}
                        {partial.isPartial && (
                          <span className="text-semantic-amber ml-0.5" aria-label={partial.reason ?? 'Partial year'}>
                            *
                          </span>
                        )}
                      </td>
                      <td
                        className={`py-2 px-2 text-right font-semibold ${
                          totalRet === undefined
                            ? 'text-text-muted'
                            : totalRet >= 0
                              ? 'text-semantic-green'
                              : 'text-semantic-red'
                        }`}
                      >
                        {totalRet !== undefined ? formatPct(totalRet) : '—'}
                      </td>
                      {hasBenchmarkYearly && (
                        <>
                          <td
                            className={`py-2 px-2 text-right ${
                              btcRet === undefined
                                ? 'text-text-muted'
                                : btcRet >= 0
                                  ? 'text-semantic-green/90'
                                  : 'text-semantic-red/90'
                            }`}
                          >
                            {btcRet !== undefined ? formatPct(btcRet) : '—'}
                          </td>
                          <td
                            className={`py-2 px-2 text-right font-medium ${
                              alphaPct === null
                                ? 'text-text-muted'
                                : alphaPct >= 0
                                  ? 'text-semantic-green'
                                  : 'text-semantic-red'
                            }`}
                          >
                            {alphaPct !== null ? formatPct(alphaPct) : '—'}
                          </td>
                        </>
                      )}
                      <td className="py-2 px-2 text-right text-text-secondary">
                        {yrStat ? yrStat.trades.toLocaleString() : '0'}
                      </td>
                      <td className="py-2 px-2 text-right text-text-muted">
                        {yrStat ? `${yrStat.winCount} / ${yrStat.lossCount}` : '—'}
                      </td>
                      <td className="py-2 px-2 text-right text-text-secondary">
                        {yrStat ? `${yrStat.winRatePct.toFixed(1)}%` : '—'}
                      </td>
                      <td className="py-2 px-2 text-right text-text-primary">
                        {yrStat ? formatPf(yrStat.profitFactor) : '—'}
                      </td>
                      <td
                        className={`py-2 px-2 text-right ${
                          !yrStat
                            ? 'text-text-muted'
                            : yrStat.avgPctEquity >= 0
                              ? 'text-semantic-green'
                              : 'text-semantic-red'
                        }`}
                      >
                        {yrStat ? formatSignedPctFixed(yrStat.avgPctEquity, 2) : '—'}
                      </td>
                      <td
                        className={`py-2 px-2 text-right font-semibold ${
                          !yrStat
                            ? 'text-text-muted'
                            : yrStat.netPnlUsdt >= 0
                              ? 'text-semantic-green'
                              : 'text-semantic-red'
                        }`}
                      >
                        {yrStat ? formatUsdtCompact(yrStat.netPnlUsdt, true) : '—'}
                      </td>
                      <td className="py-2 px-2 text-right text-text-muted">
                        {yrStat ? `-${formatUsdtCompact(Math.abs(yrStat.feesUsdt))}` : '—'}
                      </td>
                      <td
                        className={`py-2 px-2 text-right ${
                          !yrStat
                            ? 'text-text-muted'
                            : yrStat.fundingUsdt >= 0
                              ? 'text-semantic-green'
                              : 'text-semantic-red'
                        }`}
                      >
                        {yrStat ? formatUsdtCompact(yrStat.fundingUsdt, true) : '—'}
                      </td>
                      <td
                        className="py-2 px-2 text-right text-text-muted"
                        title={yrStat ? formatExitCountsTooltip(yrStat.exitCounts) : undefined}
                      >
                        {yrStat
                          ? `${yrStat.exitCounts.sl}/${yrStat.exitCounts.tp}/${yrStat.exitCounts.time}/${yrStat.exitCounts.fund}`
                          : '—'}
                      </td>
                      <td className="py-2 px-2.5 text-right text-text-secondary">
                        {yrStat ? formatHoldHours(yrStat.avgHoldHours) : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot className="bg-surface/80 border-t border-border-strong font-mono text-[11px] tabular-nums font-semibold">
                <tr className="whitespace-nowrap">
                  <td className="py-2 px-2.5 font-sans text-text-primary">Total</td>
                  <td
                    className={`py-2 px-2 text-right ${
                      metrics.retPct >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                    }`}
                  >
                    {formatPct(metrics.retPct)}
                  </td>
                  {hasBenchmarkYearly && (
                    <>
                      <td
                        className={`py-2 px-2 text-right ${
                          metrics.benchmarkRetPct === undefined
                            ? 'text-text-muted'
                            : metrics.benchmarkRetPct >= 0
                              ? 'text-semantic-green'
                              : 'text-semantic-red'
                        }`}
                      >
                        {metrics.benchmarkRetPct !== undefined
                          ? formatPct(metrics.benchmarkRetPct)
                          : '—'}
                      </td>
                      <td
                        className={`py-2 px-2 text-right ${
                          overallAlphaPct === null
                            ? 'text-text-muted'
                            : overallAlphaPct >= 0
                              ? 'text-semantic-green'
                              : 'text-semantic-red'
                        }`}
                      >
                        {overallAlphaPct !== null ? formatPct(overallAlphaPct) : '—'}
                      </td>
                    </>
                  )}
                  <td className="py-2 px-2 text-right text-text-primary">
                    {(summary?.totalTrades ?? metrics.trades).toLocaleString()}
                  </td>
                  <td className="py-2 px-2 text-right text-text-secondary">
                    {summary ? `${summary.winCount} / ${summary.lossCount}` : '—'}
                  </td>
                  <td className="py-2 px-2 text-right text-text-primary">
                    {metrics.winRate.toFixed(1)}%
                  </td>
                  <td className="py-2 px-2 text-right text-text-primary">
                    {formatPf(metrics.profitFactor)}
                  </td>
                  <td
                    className={`py-2 px-2 text-right ${
                      summary?.avgPctEquity === undefined
                        ? 'text-text-muted'
                        : summary.avgPctEquity >= 0
                          ? 'text-semantic-green'
                          : 'text-semantic-red'
                    }`}
                  >
                    {summary?.avgPctEquity !== undefined
                      ? formatSignedPctFixed(summary.avgPctEquity, 2)
                      : '—'}
                  </td>
                  <td
                    className={`py-2 px-2 text-right ${
                      (summary?.netPnlUsdt ?? totalNetPnlUsdt) >= 0
                        ? 'text-semantic-green'
                        : 'text-semantic-red'
                    }`}
                  >
                    {formatUsdtCompact(summary?.netPnlUsdt ?? totalNetPnlUsdt, true)}
                  </td>
                  <td className="py-2 px-2 text-right text-text-secondary">
                    {summary ? `-${formatUsdtCompact(Math.abs(summary.feesUsdt))}` : '—'}
                  </td>
                  <td
                    className={`py-2 px-2 text-right ${
                      (summary?.fundingUsdt ?? 0) >= 0
                        ? 'text-semantic-green'
                        : 'text-semantic-red'
                    }`}
                  >
                    {summary ? formatUsdtCompact(summary.fundingUsdt, true) : '—'}
                  </td>
                  <td
                    className="py-2 px-2 text-right text-text-secondary"
                    title={formatExitCountsTooltip(totalExitCounts)}
                  >
                    {summary && summary.yearlyStats && summary.yearlyStats.length > 0
                      ? `${totalExitCounts.sl}/${totalExitCounts.tp}/${totalExitCounts.time}/${totalExitCounts.fund}`
                      : '—'}
                  </td>
                  <td className="py-2 px-2.5 text-right text-text-primary">
                    {summary ? formatHoldHours(summary.avgHoldHours) : '—'}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
      )}

      {/* ================================================================== */}
      {/* 5. MONTHLY RETURNS HEATMAP (YEAR x JAN-DEC + YTD)                  */}
      {/* ================================================================== */}
      {monthlyHeatmap.rows.length > 0 && (
        <div
          className="space-y-2 pt-2 border-t border-border-subtle"
          data-testid="lab-monthly-heatmap"
        >
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h4 className="text-xs font-semibold text-text-primary">
              Monthly Returns Heatmap (UTC)
            </h4>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[11px] text-text-muted tabular-nums">
              <span>
                Positive{' '}
                <span className="text-text-primary font-medium">
                  {monthlyHeatmap.positiveMonths}/{monthlyHeatmap.totalMonths} (
                  {monthlyHeatmap.positivePct.toFixed(0)}%)
                </span>
              </span>
              <span>
                Mean{' '}
                <span
                  className={
                    monthlyHeatmap.meanPct >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                  }
                >
                  {formatPct(monthlyHeatmap.meanPct)}
                </span>
              </span>
              <span>
                Median{' '}
                <span
                  className={
                    (monthlyHeatmap.medianPct ?? 0) >= 0
                      ? 'text-semantic-green'
                      : 'text-semantic-red'
                  }
                >
                  {monthlyHeatmap.medianPct !== null ? formatPct(monthlyHeatmap.medianPct) : '—'}
                </span>
              </span>
              {monthlyHeatmap.bestMonth && (
                <span>
                  Best{' '}
                  <span className="text-semantic-green">
                    {monthlyHeatmap.bestMonth.year}-{MONTH_LABELS[monthlyHeatmap.bestMonth.month]}{' '}
                    ({formatPct(monthlyHeatmap.bestMonth.retPct)})
                  </span>
                </span>
              )}
              {monthlyHeatmap.worstMonth && (
                <span>
                  Worst{' '}
                  <span className="text-semantic-red">
                    {monthlyHeatmap.worstMonth.year}-{MONTH_LABELS[monthlyHeatmap.worstMonth.month]}{' '}
                    ({formatPct(monthlyHeatmap.worstMonth.retPct)})
                  </span>
                </span>
              )}
            </div>
          </div>

          <div className="overflow-x-auto rounded-md border border-border-subtle">
            <table className="w-full text-left border-collapse text-xs">
              <thead className="bg-surface sticky top-0 z-10">
                <tr className="border-b border-border-subtle text-[11px] text-text-muted whitespace-nowrap">
                  <th className="py-1.5 px-2.5 font-medium">Year</th>
                  {MONTH_LABELS.map((m) => (
                    <th key={m} className="py-1.5 px-1.5 font-medium text-right">
                      {m}
                    </th>
                  ))}
                  <th className="py-1.5 px-2.5 font-medium text-right border-l border-border-subtle">
                    YTD
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle/50 font-mono text-[11px] tabular-nums">
                {monthlyHeatmap.rows.map((row) => (
                  <tr key={row.year} className="whitespace-nowrap">
                    <td className="py-1.5 px-2.5 font-semibold text-text-primary bg-surface/30">
                      {row.year}
                    </td>
                    {row.months.map((val, mIdx) => (
                      <td
                        key={mIdx}
                        className={`py-1.5 px-1.5 text-right ${getHeatmapCellClasses(val)}`}
                        title={
                          val !== null
                            ? `${row.year} ${MONTH_LABELS[mIdx]}: ${formatPct(val)}`
                            : `${row.year} ${MONTH_LABELS[mIdx]}: No data`
                        }
                      >
                        {val !== null ? formatSignedPctFixed(val, 1) : '—'}
                      </td>
                    ))}
                    <td
                      className={`py-1.5 px-2.5 text-right font-semibold border-l border-border-subtle ${
                        row.ytdPct === null
                          ? 'text-text-muted'
                          : row.ytdPct >= 0
                            ? 'text-semantic-green bg-semantic-green/10'
                            : 'text-semantic-red bg-semantic-red/10'
                      }`}
                    >
                      {row.ytdPct !== null ? formatSignedPctFixed(row.ytdPct, 1) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ================================================================== */}
      {/* 6. TOP 5 WORST & TOP 5 BEST TRADES (INCLUDING FUNDING BLEED)       */}
      {/* ================================================================== */}
      {(topWorstTrades.length > 0 || topBestTrades.length > 0) && (
        <div
          className="grid grid-cols-1 2xl:grid-cols-2 gap-6 pt-2 border-t border-border-subtle"
          data-testid="lab-extreme-trades"
        >
          {topWorstTrades.length > 0 && (
            <HighlightTradesTable
              title="Top 5 Worst Trades"
              subtitle="Sorted by % Eq · Amber highlights severe funding bleed"
              trades={topWorstTrades}
              variant="worst"
              activeSymbolFilter={tradeFilters.symbol}
              onSelectSymbol={(symbol) => onChangeTradeFilters({ symbol })}
            />
          )}
          {topBestTrades.length > 0 && (
            <HighlightTradesTable
              title="Top 5 Best Trades"
              subtitle="Sorted by % Eq · Click symbol to inspect trades"
              trades={topBestTrades}
              variant="best"
              activeSymbolFilter={tradeFilters.symbol}
              onSelectSymbol={(symbol) => onChangeTradeFilters({ symbol })}
            />
          )}
        </div>
      )}

      {/* ================================================================== */}
      {/* 7. ENHANCED EXIT REASON BREAKDOWN                                  */}
      {/* ================================================================== */}
      {summary && summary.exitReasons.length > 0 && (
        <div className="space-y-2.5 pt-2 border-t border-border-subtle" data-testid="lab-exit-reasons">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h4 className="text-xs font-semibold text-text-primary">Exit Reason Breakdown</h4>
            <span className="text-[11px] text-text-muted">
              Click a reason card to filter Simulated Trades · Avg % Eq = mean trade PnL % of entry equity
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
            {summary.exitReasons.map((item) => {
              const sharePct =
                summary.totalTrades > 0 ? (item.count / summary.totalTrades) * 100 : 0;
              const winRate = item.count > 0 ? (item.winCount / item.count) * 100 : 0;
              const isSelected = tradeFilters.exitReason === item.reason;
              return (
                <button
                  key={item.reason}
                  type="button"
                  onClick={() =>
                    onChangeTradeFilters({
                      exitReason: isSelected ? '' : item.reason,
                    })
                  }
                  className={`text-left rounded-md border p-3 transition-colors ${
                    isSelected
                      ? 'border-accent-primary bg-accent-primary/10'
                      : 'border-border-subtle bg-surface/40 hover:bg-surface-hover/50'
                  }`}
                >
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-xs font-semibold text-text-primary">
                      {formatExitReasonLabel(item.reason)}
                    </span>
                    <span className="font-mono text-[11px] text-text-muted tabular-nums">
                      {item.count.toLocaleString()} ({sharePct.toFixed(1)}%)
                    </span>
                  </div>

                  <div className="mt-1.5 flex items-baseline justify-between gap-2 font-mono tabular-nums">
                    <span
                      className={`text-sm font-semibold ${
                        item.netPnlUsdt >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                      }`}
                    >
                      {formatUsdtCompact(item.netPnlUsdt, true)}
                    </span>
                    <span className="text-[11px] text-text-secondary">
                      Win {winRate.toFixed(0)}%
                    </span>
                  </div>

                  <div className="mt-2 pt-2 border-t border-border-subtle/60 grid grid-cols-3 gap-1.5 font-mono text-[11px] tabular-nums">
                    <div>
                      <div className="font-sans text-[10px] text-text-muted">Avg % Eq</div>
                      <div
                        className={
                          item.avgPctEquity === undefined
                            ? 'text-text-muted'
                            : item.avgPctEquity >= 0
                              ? 'text-semantic-green'
                              : 'text-semantic-red'
                        }
                      >
                        {item.avgPctEquity !== undefined
                          ? formatSignedPctFixed(item.avgPctEquity, 2)
                          : '—'}
                      </div>
                    </div>
                    <div>
                      <div className="font-sans text-[10px] text-text-muted">Avg R</div>
                      <div
                        className={
                          item.avgR === undefined
                            ? 'text-text-muted'
                            : item.avgR >= 0
                              ? 'text-semantic-green'
                              : 'text-semantic-red'
                        }
                      >
                        {item.avgR !== undefined
                          ? `${item.avgR >= 0 ? '+' : ''}${item.avgR.toFixed(2)}R`
                          : '—'}
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="font-sans text-[10px] text-text-muted">Avg Hold</div>
                      <div className="text-text-secondary">
                        {item.avgHoldHours !== undefined
                          ? formatHoldHours(item.avgHoldHours)
                          : '—'}
                      </div>
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* ================================================================== */}
      {/* 8. QUANTITATIVE METRICS LEDGER (3 HAIRLINE COLUMNS)                */}
      {/* ================================================================== */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 pt-2 border-t border-border-subtle">
        {/* Col 1: Risk & Cost Structure */}
        <div>
          <h4 className="text-xs font-semibold text-text-primary pb-2 border-b border-border-subtle">
            Returns, Risk &amp; Costs
          </h4>
          <div className="divide-y divide-border-subtle/60">
            <MetricRow
              label="Gross PnL"
              value={
                summary ? (
                  <span
                    className={
                      summary.grossPnlUsdt >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                    }
                  >
                    {formatUsdt(summary.grossPnlUsdt, true)}
                  </span>
                ) : (
                  '—'
                )
              }
            />
            <MetricRow
              label="Net PnL"
              value={
                <span
                  className={`font-semibold ${
                    totalNetPnlUsdt >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                  }`}
                >
                  {formatUsdt(totalNetPnlUsdt, true)}
                </span>
              }
            />
            {hasBenchmarkOverall && metrics.benchmarkRetPct !== undefined && (
              <MetricRow
                label={`Benchmark (${detail.config.benchmarkSymbol}) / Alpha`}
                value={
                  <>
                    <span
                      className={
                        metrics.benchmarkRetPct >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                      }
                    >
                      {formatPct(metrics.benchmarkRetPct)}
                    </span>
                    <span className="text-text-muted mx-1">/</span>
                    <span
                      className={
                        (overallAlphaPct ?? 0) >= 0
                          ? 'text-semantic-green font-semibold'
                          : 'text-semantic-red font-semibold'
                      }
                    >
                      {overallAlphaPct !== null ? formatPct(overallAlphaPct) : '—'}
                    </span>
                  </>
                }
              />
            )}
            <MetricRow
              label="Trading Fees"
              value={
                <span className="text-text-secondary">
                  {metrics.feesPaidPct.toFixed(2)}%
                  {summary ? ` (${formatUsdt(summary.feesUsdt)})` : ''}
                </span>
              }
            />
            <MetricRow
              label="Net Funding"
              title="Positive funding = received; negative funding = paid"
              value={
                <span
                  className={
                    (summary?.fundingUsdt ?? 0) >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                  }
                >
                  {metrics.fundingPaidPct.toFixed(2)}%
                  {summary ? ` (${formatUsdt(summary.fundingUsdt, true)})` : ''}
                </span>
              }
            />
            <MetricRow
              label="Best / Worst Trade"
              value={
                summary ? (
                  <>
                    <span className="text-semantic-green">
                      {formatUsdtCompact(summary.bestTradeUsdt, true)}
                    </span>
                    <span className="text-text-muted mx-1">/</span>
                    <span className="text-semantic-red">
                      {formatUsdtCompact(summary.worstTradeUsdt, true)}
                    </span>
                  </>
                ) : (
                  <span className="text-semantic-red">{metrics.worstTradePct.toFixed(2)}%</span>
                )
              }
            />
            <MetricRow
              label="Tail Risk (>1% Loss · IsoLiq)"
              value={
                <span>
                  {metrics.tradesOver1PctLoss} ·{' '}
                  <span className={metrics.isoLiqCount > 0 ? 'text-semantic-red font-semibold' : ''}>
                    {metrics.isoLiqCount}
                  </span>
                </span>
              }
            />
          </div>
        </div>

        {/* Col 2: Trade Quality & Streaks */}
        <div>
          <h4 className="text-xs font-semibold text-text-primary pb-2 border-b border-border-subtle">
            Trade Quality &amp; Expectancy
          </h4>
          <div className="divide-y divide-border-subtle/60">
            <MetricRow
              label="Expectancy / Trade"
              value={
                summary ? (
                  <span
                    className={`font-semibold ${
                      summary.expectancyUsdt >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                    }`}
                  >
                    {formatUsdt(summary.expectancyUsdt, true)}
                  </span>
                ) : (
                  '—'
                )
              }
            />
            <MetricRow
              label="Avg % Eq / Trade"
              title="Mean trade net PnL as % of entry equity"
              value={
                summary?.avgPctEquity !== undefined ? (
                  <span
                    className={
                      summary.avgPctEquity >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                    }
                  >
                    {formatSignedPctFixed(summary.avgPctEquity, 2)}
                  </span>
                ) : (
                  '—'
                )
              }
            />
            <MetricRow
              label="Avg R / Median R"
              value={
                summary ? (
                  <>
                    <span
                      className={summary.avgR >= 0 ? 'text-semantic-green' : 'text-semantic-red'}
                    >
                      {summary.avgR >= 0 ? '+' : ''}
                      {summary.avgR.toFixed(2)}R
                    </span>
                    <span className="text-text-muted mx-1">/</span>
                    <span className="text-text-secondary">
                      {summary.medianR !== null && summary.medianR !== undefined
                        ? `${summary.medianR >= 0 ? '+' : ''}${summary.medianR.toFixed(2)}R`
                        : '—'}
                    </span>
                  </>
                ) : (
                  '—'
                )
              }
            />
            <MetricRow
              label="Avg Win / Avg Loss (%)"
              value={
                <>
                  <span className="text-semantic-green">{formatPct(metrics.avgWinPct)}</span>
                  <span className="text-text-muted mx-1">/</span>
                  <span className="text-semantic-red">{formatPct(metrics.avgLossPct)}</span>
                </>
              }
            />
            <MetricRow
              label="Avg Win / Avg Loss ($)"
              value={
                summary ? (
                  <>
                    <span className="text-semantic-green">
                      {formatUsdtCompact(summary.avgWinUsdt, true)}
                    </span>
                    <span className="text-text-muted mx-1">/</span>
                    <span className="text-semantic-red">
                      {formatUsdtCompact(summary.avgLossUsdt, true)}
                    </span>
                  </>
                ) : (
                  '—'
                )
              }
            />
            <MetricRow
              label="Average Hold Time"
              value={summary ? formatHoldHours(summary.avgHoldHours) : '—'}
            />
            <MetricRow
              label="Max Win / Loss Streak"
              value={
                summary ? (
                  <>
                    <span className="text-semantic-green">{summary.maxWinStreak}W</span>
                    <span className="text-text-muted mx-1">/</span>
                    <span className="text-semantic-red">{summary.maxLossStreak}L</span>
                  </>
                ) : (
                  '—'
                )
              }
            />
          </div>
        </div>

        {/* Col 3: Directional Split & UTA Collateral */}
        <div>
          <h4 className="text-xs font-semibold text-text-primary pb-2 border-b border-border-subtle">
            Direction Split{metrics.spotBtcQtyFinal !== undefined ? ' & UTA Collateral' : ' & Universe'}
          </h4>
          <div className="divide-y divide-border-subtle/60">
            {summary && (
              <>
                <MetricRow
                  label={`Long (${summary.longStats.count} · ${summary.longStats.winRatePct.toFixed(0)}% win)`}
                  value={
                    <span
                      className={
                        summary.longStats.netPnlUsdt >= 0
                          ? 'text-semantic-green font-semibold'
                          : 'text-semantic-red font-semibold'
                      }
                    >
                      {formatUsdtCompact(summary.longStats.netPnlUsdt, true)}{' '}
                      <span className="text-text-muted font-normal">
                        ({summary.longStats.avgR >= 0 ? '+' : ''}
                        {summary.longStats.avgR.toFixed(2)}R)
                      </span>
                    </span>
                  }
                />
                <MetricRow
                  label={`Short (${summary.shortStats.count} · ${summary.shortStats.winRatePct.toFixed(0)}% win)`}
                  value={
                    <span
                      className={
                        summary.shortStats.netPnlUsdt >= 0
                          ? 'text-semantic-green font-semibold'
                          : 'text-semantic-red font-semibold'
                      }
                    >
                      {formatUsdtCompact(summary.shortStats.netPnlUsdt, true)}{' '}
                      <span className="text-text-muted font-normal">
                        ({summary.shortStats.avgR >= 0 ? '+' : ''}
                        {summary.shortStats.avgR.toFixed(2)}R)
                      </span>
                    </span>
                  }
                />
              </>
            )}

            {metrics.spotBtcQtyFinal !== undefined ? (
              <>
                <MetricRow
                  label="Final Spot BTC · Rebalances"
                  value={`${metrics.spotBtcQtyFinal.toFixed(4)} BTC · ${metrics.spotCollateralRebalances ?? 0}x`}
                />
                <MetricRow
                  label="USDT Borrow Interest"
                  value={
                    <span className="text-semantic-amber">
                      {formatUsdt(metrics.usdtBorrowInterestUsdt ?? 0)}
                    </span>
                  }
                />
                <MetricRow
                  label="BTC Haircut · Min Eff. Collateral"
                  value={`${(metrics.effectiveBtcHaircutPct ?? 5).toFixed(1)}% · ${
                    metrics.minEffectiveCollateralRatio !== null &&
                    metrics.minEffectiveCollateralRatio !== undefined
                      ? `${(metrics.minEffectiveCollateralRatio * 100).toFixed(1)}%`
                      : '—'
                  }`}
                />
              </>
            ) : (
              <>
                <MetricRow
                  label="Symbols Traded / Evaluated"
                  value={`${summary?.uniqueSymbolsTraded ?? 0} / ${symbolCountUsed}`}
                />
                <MetricRow
                  label="Timeframe · Benchmark"
                  value={`${detail.timeframe} · ${detail.config.benchmarkSymbol}`}
                />
                <MetricRow
                  label="Order Mode"
                  value={detail.config.orderMode.replace(/_/g, ' ')}
                />
              </>
            )}
          </div>
        </div>
      </div>

      {/* ================================================================== */}
      {/* 9. PER-SYMBOL PNL ATTRIBUTION                                      */}
      {/* ================================================================== */}
      {summary &&
        ((summary.topSymbols && summary.topSymbols.length > 0) ||
          (summary.worstSymbols && summary.worstSymbols.length > 0)) && (
          <div
            className="grid grid-cols-1 lg:grid-cols-2 gap-6 pt-2 border-t border-border-subtle"
            data-testid="lab-symbol-attribution"
          >
            {summary.topSymbols && summary.topSymbols.length > 0 && (
              <div className="space-y-2">
                <div className="flex items-baseline justify-between gap-2">
                  <h4 className="text-xs font-semibold text-text-primary">
                    Top Symbol Contributors
                  </h4>
                  <span className="text-[11px] text-text-muted">
                    {summary.uniqueSymbolsTraded ?? summary.topSymbols.length} symbols traded · Click row to filter
                  </span>
                </div>
                <div className="overflow-x-auto rounded-md border border-border-subtle">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="bg-surface">
                      <tr className="border-b border-border-subtle text-[11px] text-text-muted">
                        <th className="py-1.5 px-2.5 font-medium">Symbol</th>
                        <th className="py-1.5 px-2 font-medium text-right">Trades</th>
                        <th className="py-1.5 px-2 font-medium text-right">Win %</th>
                        <th className="py-1.5 px-2 font-medium text-right">Avg R</th>
                        <th className="py-1.5 px-2.5 font-medium text-right">Net PnL</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border-subtle/50 font-mono text-[11px] tabular-nums">
                      {summary.topSymbols.map((sym) => {
                        const isFiltered =
                          tradeFilters.symbol.trim().toUpperCase() === sym.symbol;
                        return (
                          <tr
                            key={sym.symbol}
                            className={`transition-colors ${
                              isFiltered ? 'bg-accent-primary/15' : 'hover:bg-surface-hover/50'
                            }`}
                          >
                            <td className="py-1.5 px-2.5">
                              <button
                                type="button"
                                onClick={() =>
                                  onChangeTradeFilters({
                                    symbol: isFiltered ? '' : sym.symbol,
                                  })
                                }
                                className="font-semibold text-text-primary hover:text-accent-primary transition-colors text-left"
                              >
                                {sym.symbol}
                              </button>
                            </td>
                            <td className="py-1.5 px-2 text-right text-text-secondary">
                              {sym.count}
                            </td>
                            <td className="py-1.5 px-2 text-right text-text-muted">
                              {sym.winRatePct.toFixed(0)}%
                            </td>
                            <td
                              className={`py-1.5 px-2 text-right ${
                                sym.avgR >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                              }`}
                            >
                              {sym.avgR >= 0 ? '+' : ''}
                              {sym.avgR.toFixed(2)}R
                            </td>
                            <td
                              className={`py-1.5 px-2.5 text-right font-semibold ${
                                sym.netPnlUsdt >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                              }`}
                            >
                              {formatUsdtCompact(sym.netPnlUsdt, true)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {summary.worstSymbols && summary.worstSymbols.length > 0 && (
              <div className="space-y-2">
                <div className="flex items-baseline justify-between gap-2">
                  <h4 className="text-xs font-semibold text-text-primary">Largest Symbol Drags</h4>
                  <span className="text-[11px] text-text-muted">Click row to inspect losses</span>
                </div>
                <div className="overflow-x-auto rounded-md border border-border-subtle">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="bg-surface">
                      <tr className="border-b border-border-subtle text-[11px] text-text-muted">
                        <th className="py-1.5 px-2.5 font-medium">Symbol</th>
                        <th className="py-1.5 px-2 font-medium text-right">Trades</th>
                        <th className="py-1.5 px-2 font-medium text-right">Win %</th>
                        <th className="py-1.5 px-2 font-medium text-right">Avg R</th>
                        <th className="py-1.5 px-2.5 font-medium text-right">Net PnL</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border-subtle/50 font-mono text-[11px] tabular-nums">
                      {summary.worstSymbols.slice(0, 6).map((sym) => {
                        const isFiltered =
                          tradeFilters.symbol.trim().toUpperCase() === sym.symbol;
                        return (
                          <tr
                            key={sym.symbol}
                            className={`transition-colors ${
                              isFiltered ? 'bg-accent-primary/15' : 'hover:bg-surface-hover/50'
                            }`}
                          >
                            <td className="py-1.5 px-2.5">
                              <button
                                type="button"
                                onClick={() =>
                                  onChangeTradeFilters({
                                    symbol: isFiltered ? '' : sym.symbol,
                                  })
                                }
                                className="font-semibold text-text-primary hover:text-accent-primary transition-colors text-left"
                              >
                                {sym.symbol}
                              </button>
                            </td>
                            <td className="py-1.5 px-2 text-right text-text-secondary">
                              {sym.count}
                            </td>
                            <td className="py-1.5 px-2 text-right text-text-muted">
                              {sym.winRatePct.toFixed(0)}%
                            </td>
                            <td className="py-1.5 px-2 text-right text-semantic-red">
                              {sym.avgR.toFixed(2)}R
                            </td>
                            <td className="py-1.5 px-2.5 text-right font-semibold text-semantic-red">
                              {formatUsdtCompact(sym.netPnlUsdt, true)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}

      {/* Execution Parity Notes */}
      {metrics.parityNotes && metrics.parityNotes.length > 0 && (
        <div className="border-t border-border-subtle pt-3 space-y-1.5">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-text-secondary">
            <AlertTriangle className="h-3.5 w-3.5 text-semantic-amber shrink-0" aria-hidden="true" />
            <span>Execution Parity Notes</span>
          </div>
          <ul className="list-disc pl-5 space-y-0.5 text-xs text-text-muted">
            {metrics.parityNotes.map((note, idx) => (
              <li key={idx}>{note}</li>
            ))}
          </ul>
        </div>
      )}

      {/* Side-by-Side Run Comparison */}
      {compareDetails.length >= 2 && (
        <div className="border-t border-border-subtle pt-4 space-y-2">
          <h4 className="text-xs font-semibold text-text-primary">
            Side-by-Side Run Comparison ({compareDetails.length})
          </h4>
          <div className="overflow-x-auto rounded-md border border-border-subtle">
            <table className="w-full text-left border-collapse text-xs font-mono tabular-nums">
              <thead className="bg-surface">
                <tr className="border-b border-border-subtle text-[11px] font-sans text-text-muted">
                  <th className="py-1.5 px-2.5 font-medium">Run</th>
                  <th className="py-1.5 px-2 font-medium text-right">Return</th>
                  <th className="py-1.5 px-2 font-medium text-right">CAGR</th>
                  <th className="py-1.5 px-2 font-medium text-right">Sharpe</th>
                  <th className="py-1.5 px-2 font-medium text-right">Sortino</th>
                  <th className="py-1.5 px-2 font-medium text-right">Calmar</th>
                  <th className="py-1.5 px-2 font-medium text-right">PF</th>
                  <th className="py-1.5 px-2 font-medium text-right">Max DD</th>
                  <th className="py-1.5 px-2 font-medium text-right">Win %</th>
                  <th className="py-1.5 px-2.5 font-medium text-right">Trades</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle/50">
                {compareDetails.map((c) => (
                  <tr key={c.id} className="hover:bg-surface-hover/40">
                    <td className="py-1.5 px-2.5 font-sans font-medium text-text-primary">{c.name}</td>
                    <td
                      className={`py-1.5 px-2 text-right font-semibold ${
                        (c.metrics?.retPct ?? 0) >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                      }`}
                    >
                      {c.metrics ? formatPct(c.metrics.retPct) : '—'}
                    </td>
                    <td className="py-1.5 px-2 text-right">
                      {c.metrics ? formatPct(c.metrics.cagrPct) : '—'}
                    </td>
                    <td className="py-1.5 px-2 text-right">
                      {c.metrics ? c.metrics.sharpe.toFixed(2) : '—'}
                    </td>
                    <td className="py-1.5 px-2 text-right">
                      {c.metrics ? c.metrics.sortino.toFixed(2) : '—'}
                    </td>
                    <td className="py-1.5 px-2 text-right">
                      {c.metrics ? c.metrics.calmar.toFixed(2) : '—'}
                    </td>
                    <td className="py-1.5 px-2 text-right">
                      {c.metrics ? formatPf(c.metrics.profitFactor) : '—'}
                    </td>
                    <td className="py-1.5 px-2 text-right text-semantic-red">
                      {c.metrics ? `-${c.metrics.maxDdPct.toFixed(2)}%` : '—'}
                    </td>
                    <td className="py-1.5 px-2 text-right">
                      {c.metrics ? `${c.metrics.winRate.toFixed(1)}%` : '—'}
                    </td>
                    <td className="py-1.5 px-2.5 text-right">{c.metrics?.trades ?? 0}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ================================================================== */}
      {/* 10. FULL-WIDTH FILTERABLE & PAGINATED SIMULATED TRADES LEDGER      */}
      {/* ================================================================== */}
      <div className="border-t border-border-subtle pt-4 space-y-3" data-testid="lab-simulated-trades">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-baseline gap-2">
            <h4 className="text-xs font-semibold text-text-primary">
              Simulated Trades ({detail.totalTradesCount.toLocaleString()}
              {hasActiveFilters && summary && detail.totalTradesCount !== summary.totalTrades
                ? ` of ${summary.totalTrades.toLocaleString()}`
                : ''}
              )
            </h4>
            {detail.totalTradesCount > 0 && (
              <span className="font-mono text-[11px] text-text-muted tabular-nums">
                Showing {startRowIdx.toLocaleString()}–{endRowIdx.toLocaleString()}
                {loadingTradesPage ? ' · Updating...' : ''}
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
                className="rounded border border-border-strong bg-surface px-1.5 py-1 text-[11px] text-text-primary focus:outline-none focus:border-accent-primary"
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
              className="inline-flex items-center gap-0.5 rounded border border-border-strong px-2 py-1 hover:bg-surface-hover disabled:opacity-40 transition-colors"
            >
              <ChevronLeft className="h-3 w-3" aria-hidden="true" />
              <span>Prev</span>
            </button>

            <span
              className="text-text-muted px-1.5 tabular-nums whitespace-nowrap"
              data-testid="lab-trades-page-indicator"
            >
              Page {tradesPage} / {totalPages}
            </span>

            <button
              type="button"
              disabled={tradesPage >= totalPages || loadingTradesPage}
              onClick={() => onChangeTradesPage(Math.min(totalPages, tradesPage + 1))}
              className="inline-flex items-center gap-0.5 rounded border border-border-strong px-2 py-1 hover:bg-surface-hover disabled:opacity-40 transition-colors"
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

        {/* Server-Backed Filter & Sort Toolbar */}
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <div className="relative flex-1 min-w-[160px] max-w-[220px]">
            <Search
              className="h-3.5 w-3.5 text-text-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <input
              type="text"
              aria-label="Filter simulated trades by symbol"
              value={tradeFilters.symbol}
              onChange={(e) => onChangeTradeFilters({ symbol: e.target.value })}
              placeholder="Filter symbol..."
              className="w-full rounded-md border border-border-strong bg-surface pl-8 pr-2.5 py-1 text-xs font-mono text-text-primary placeholder:text-text-muted min-h-[32px] focus:outline-none focus:border-accent-primary"
            />
          </div>

          <select
            aria-label="Filter simulated trades by side"
            value={tradeFilters.side}
            onChange={(e) =>
              onChangeTradeFilters({ side: e.target.value as '' | PositionSide })
            }
            className="rounded-md border border-border-strong bg-surface px-2.5 py-1 text-xs text-text-primary min-h-[32px] focus:outline-none focus:border-accent-primary"
          >
            <option value="">All Sides</option>
            <option value="LONG">Long Only</option>
            <option value="SHORT">Short Only</option>
          </select>

          <select
            aria-label="Filter simulated trades by outcome"
            value={tradeFilters.outcome}
            onChange={(e) =>
              onChangeTradeFilters({ outcome: e.target.value as '' | 'WIN' | 'LOSS' })
            }
            className="rounded-md border border-border-strong bg-surface px-2.5 py-1 text-xs text-text-primary min-h-[32px] focus:outline-none focus:border-accent-primary"
          >
            <option value="">All Outcomes</option>
            <option value="WIN">Winners Only</option>
            <option value="LOSS">Losers Only</option>
          </select>

          <select
            aria-label="Filter simulated trades by exit reason"
            value={tradeFilters.exitReason}
            onChange={(e) =>
              onChangeTradeFilters({ exitReason: e.target.value as '' | LabExitReason })
            }
            className="rounded-md border border-border-strong bg-surface px-2.5 py-1 text-xs text-text-primary min-h-[32px] focus:outline-none focus:border-accent-primary"
          >
            <option value="">All Exit Reasons</option>
            {EXIT_REASON_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>

          <select
            aria-label="Sort simulated trades"
            value={tradeFilters.sortBy}
            onChange={(e) =>
              onChangeTradeFilters({ sortBy: e.target.value as LabTradeSortBy })
            }
            className="rounded-md border border-border-strong bg-surface px-2.5 py-1 text-xs text-text-primary min-h-[32px] focus:outline-none focus:border-accent-primary"
          >
            <option value="EXIT_DESC">Sort: Newest Exit</option>
            <option value="EXIT_ASC">Sort: Oldest Exit</option>
            <option value="PNL_DESC">Sort: Best Net PnL</option>
            <option value="PNL_ASC">Sort: Worst Net PnL</option>
            <option value="R_DESC">Sort: Best R-Multiple</option>
            <option value="R_ASC">Sort: Worst R-Multiple</option>
          </select>

          {hasActiveFilters && (
            <button
              type="button"
              onClick={onResetTradeFilters}
              className="inline-flex items-center gap-1 rounded-md border border-border-strong px-2.5 py-1 text-xs text-text-secondary hover:text-text-primary hover:bg-surface-hover min-h-[32px] whitespace-nowrap transition-colors"
            >
              <X className="h-3 w-3" aria-hidden="true" />
              <span>Reset</span>
            </button>
          )}
        </div>

        {detail.trades.length === 0 ? (
          <div className="py-8 text-center text-xs text-text-muted border border-border-subtle rounded-md">
            {hasActiveFilters
              ? 'No simulated trades match the current filters.'
              : 'No closed trades in this simulation window.'}
          </div>
        ) : (
          <div className="overflow-x-auto rounded-md border border-border-subtle">
            <table className="w-full text-left border-collapse text-xs">
              <thead className="bg-surface sticky top-0 z-10">
                <tr className="border-b border-border-subtle text-[11px] text-text-muted whitespace-nowrap">
                  <th className="py-2 px-2 text-right font-medium">#</th>
                  <th className="py-2 px-2 font-medium">Symbol</th>
                  <th className="py-2 px-2 font-medium">Side</th>
                  <th className="py-2 px-2 font-medium">Entry → Exit (UTC)</th>
                  <th className="py-2 px-2 font-medium text-right">Hold</th>
                  <th className="py-2 px-2 font-medium text-right">Entry → Exit Px</th>
                  <th className="py-2 px-2 font-medium text-right">Notional</th>
                  <th className="py-2 px-2 font-medium">Reason</th>
                  <th
                    className="py-2 px-2 font-medium text-right"
                    title="Fees paid / Net funding (+ = received, - = paid)"
                  >
                    Fees / Fund
                  </th>
                  <th className="py-2 px-2 font-medium text-right">R / Eq%</th>
                  <th className="py-2 px-2 font-medium text-right">Net PnL</th>
                </tr>
              </thead>
              <tbody
                className={`divide-y divide-border-subtle/50 font-mono text-[11px] tabular-nums transition-opacity ${
                  loadingTradesPage ? 'opacity-60' : 'opacity-100'
                }`}
              >
                {detail.trades.map((t, idx) => {
                  const rowNum = startRowIdx + idx;
                  const notional = t.qty * t.entryPrice;
                  const holdStr = formatDurationMs(t.exitTime - t.entryTime);
                  return (
                    <tr key={t.id} className="hover:bg-surface-hover/40 whitespace-nowrap">
                      <td className="py-2 px-2 text-right text-text-muted">{rowNum}</td>
                      <td className="py-2 px-2 font-semibold text-text-primary">{t.symbol}</td>
                      <td
                        className={`py-2 px-2 font-semibold ${
                          t.side === 'LONG' ? 'text-semantic-green' : 'text-semantic-red'
                        }`}
                      >
                        {t.side}
                      </td>
                      <td
                        className="py-2 px-2 text-text-muted"
                        title={`${formatDateTimeFull(t.entryTime)} → ${formatDateTimeFull(t.exitTime)}`}
                      >
                        {formatDateTimeShort(t.entryTime)} → {formatDateTimeShort(t.exitTime)}
                      </td>
                      <td className="py-2 px-2 text-right text-text-secondary">{holdStr}</td>
                      <td className="py-2 px-2 text-right text-text-secondary">
                        {formatPriceSmart(t.entryPrice)} → {formatPriceSmart(t.exitPrice)}
                      </td>
                      <td className="py-2 px-2 text-right text-text-secondary">
                        {formatUsdtCompact(notional)}
                      </td>
                      <td className="py-2 px-2 font-sans text-text-secondary">
                        {formatExitReasonLabel(t.exitReason)}
                      </td>
                      <td className="py-2 px-2 text-right text-text-muted">
                        -{t.feesUsdt.toFixed(1)} /{' '}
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
                        className={`py-2 px-2 text-right ${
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
                        className={`py-2 px-2 text-right font-semibold ${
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
    </div>
  );
};
