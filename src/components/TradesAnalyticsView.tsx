import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Download } from 'lucide-react';
import {
  AreaSeries,
  ColorType,
  createChart,
  type UTCTimestamp,
} from 'lightweight-charts';
import {
  DEFAULT_TRADING_SYMBOLS,
  type DashboardState,
  type OrderMode,
  type PositionSide,
  type TradingSymbol,
} from '../../shared/schemas/trading';
import { collectStrategyDrivenSymbols } from '../utils/strategySetup';
import { downloadCsv } from '../utils/csvExport';
import {
  formatDateTime,
  formatPct,
  formatPrice,
  formatUsdt,
  getChartPalette,
} from '../utils/format';
import {
  buildDailyCalendarMonth,
  listAvailableMonths,
  shiftCalendarMonth,
} from '../utils/returnCalendar';
import { computePerformanceAttribution } from '../utils/tradeAttribution';
import { LiveParityPanel } from './LiveParityPanel';
import { EmptyPanelState } from './StateViews';

const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const FULL_MONTH_LABELS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function formatOrderAlgo(
  mode: OrderMode,
  chaseAttempts?: number,
  sliceIndex?: number | null,
  sliceTotal?: number | null
): string {
  if (mode === 'POST_ONLY_CHASE') {
    return chaseAttempts && chaseAttempts > 0 ? `Chase (${chaseAttempts}x)` : 'Chase BBO';
  }
  if (mode === 'TWAP_SLICE') {
    return sliceIndex && sliceTotal ? `TWAP ${sliceIndex}/${sliceTotal}` : 'TWAP Slice';
  }
  if (mode === 'POST_ONLY_LIMIT') {
    return 'Post-Only';
  }
  return 'Market';
}

interface TradesAnalyticsViewProps {
  state: DashboardState;
  onCancelOrder: (orderId: string, accountId?: string) => Promise<{ ok: boolean; error?: string }>;
}

type LedgerTab = 'trades' | 'orders' | 'execution' | 'funding';

export const TradesAnalyticsView: React.FC<TradesAnalyticsViewProps> = ({
  state,
  onCancelOrder,
}) => {
  const {
    recentTrades,
    recentOrders,
    recentFills,
    executionStats,
    orderbooks,
    fundingEvents,
    equityHistory,
    monthlyReturns,
    dailyReturns,
    kpis,
    accounts,
    isConsolidated,
  } = state;
  const [heatmapView, setHeatmapView] = useState<'monthly' | 'daily'>('monthly');
  const [attributionMode, setAttributionMode] = useState<'symbol' | 'engine'>('symbol');
  const [selectedMonth, setSelectedMonth] = useState<{ year: number; month: number } | null>(null);
  const [selectedDayDate, setSelectedDayDate] = useState<string | null>(null);
  const [ledgerTab, setLedgerTab] = useState<LedgerTab>('trades');
  const [accountFilter, setAccountFilter] = useState<string>('ALL');
  const [symbolFilter, setSymbolFilter] = useState<'ALL' | TradingSymbol>('ALL');
  const [sideFilter, setSideFilter] = useState<'ALL' | PositionSide>('ALL');
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [orderNotice, setOrderNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const ddContainerRef = useRef<HTMLDivElement | null>(null);

  const activeSymbols = useMemo<TradingSymbol[]>(() => {
    const collected = collectStrategyDrivenSymbols(
      state.config.tradingSymbols,
      state.sleeves.map((s) => s.symbol),
      state.positions.map((p) => p.symbol),
      recentTrades.map((t) => t.symbol),
      recentOrders.map((o) => o.symbol),
      recentFills.map((f) => f.symbol),
      fundingEvents.map((f) => f.symbol)
    );
    return collected.length > 0 ? collected : [...DEFAULT_TRADING_SYMBOLS];
  }, [
    state.config.tradingSymbols,
    state.sleeves,
    state.positions,
    recentTrades,
    recentOrders,
    recentFills,
    fundingEvents,
  ]);

  useEffect(() => {
    if (!isConsolidated) {
      setAccountFilter('ALL');
    }
  }, [isConsolidated]);

  const filteredTrades = useMemo(() => {
    return recentTrades.filter((t) => {
      if (isConsolidated && accountFilter !== 'ALL' && t.accountId !== accountFilter) return false;
      if (symbolFilter !== 'ALL' && t.symbol !== symbolFilter) return false;
      if (sideFilter !== 'ALL' && t.side !== sideFilter) return false;
      return true;
    });
  }, [recentTrades, isConsolidated, accountFilter, symbolFilter, sideFilter]);

  const filteredOrders = useMemo(() => {
    return recentOrders.filter((o) => {
      if (isConsolidated && accountFilter !== 'ALL' && o.accountId !== accountFilter) return false;
      if (symbolFilter !== 'ALL' && o.symbol !== symbolFilter) return false;
      if (sideFilter !== 'ALL' && o.side !== sideFilter) return false;
      return true;
    });
  }, [recentOrders, isConsolidated, accountFilter, symbolFilter, sideFilter]);

  const filteredFills = useMemo(() => {
    return recentFills.filter((f) => {
      if (isConsolidated && accountFilter !== 'ALL' && f.accountId !== accountFilter) return false;
      if (symbolFilter !== 'ALL' && f.symbol !== symbolFilter) return false;
      if (sideFilter !== 'ALL' && f.side !== sideFilter) return false;
      return true;
    });
  }, [recentFills, isConsolidated, accountFilter, symbolFilter, sideFilter]);

  const filteredFunding = useMemo(() => {
    return fundingEvents.filter((f) => {
      if (isConsolidated && accountFilter !== 'ALL' && f.accountId !== accountFilter) return false;
      if (symbolFilter !== 'ALL' && f.symbol !== symbolFilter) return false;
      if (sideFilter !== 'ALL' && f.side !== sideFilter) return false;
      return true;
    });
  }, [fundingEvents, isConsolidated, accountFilter, symbolFilter, sideFilter]);

  const attribution = useMemo(
    () => computePerformanceAttribution(filteredTrades),
    [filteredTrades]
  );

  const handleExportActiveLedgerCsv = () => {
    const scopeSlug = state.selectedAccountName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const dateSlug = new Date().toISOString().slice(0, 10);

    if (ledgerTab === 'trades') {
      downloadCsv(
        `apexsleeve-trades-${scopeSlug}-${dateSlug}.csv`,
        [
          'Closed UTC',
          'Account',
          'Symbol',
          'Engine',
          'Side',
          'Qty',
          'Entry',
          'Exit',
          'Stop Loss',
          'Take Profit',
          'R-Multiple',
          'Gross PnL (USDT)',
          'Fees (USDT)',
          'Net PnL (USDT)',
          'Exit Reason',
          'Order Algo',
        ],
        filteredTrades.map((t) => [
          new Date(t.closedAt).toISOString(),
          t.accountName ?? state.selectedAccountName,
          t.symbol,
          t.engine,
          t.side,
          t.qty,
          t.entryPrice,
          t.exitPrice,
          t.stopLoss,
          t.takeProfit ?? '',
          t.rMultiple,
          t.grossPnl,
          t.fees,
          t.netPnl,
          t.exitReason,
          t.orderType,
        ])
      );
      return;
    }

    if (ledgerTab === 'orders') {
      downloadCsv(
        `apexsleeve-orders-${scopeSlug}-${dateSlug}.csv`,
        [
          'Created UTC',
          'Account',
          'Symbol',
          'Side',
          'Order Type',
          'Qty',
          'Filled Qty',
          'Limit Price',
          'Avg Fill',
          'Status',
          'Exchange Order ID',
        ],
        filteredOrders.map((o) => [
          new Date(o.createdAt).toISOString(),
          o.accountName ?? state.selectedAccountName,
          o.symbol,
          o.side,
          o.orderType,
          o.qty,
          o.filledQty,
          o.price ?? '',
          o.avgFillPrice ?? '',
          o.status,
          o.exchangeOrderId,
        ])
      );
      return;
    }

    if (ledgerTab === 'execution') {
      downloadCsv(
        `apexsleeve-fills-${scopeSlug}-${dateSlug}.csv`,
        [
          'Filled UTC',
          'Account',
          'Symbol',
          'Side',
          'Algo',
          'Qty',
          'Fill Price',
          'Benchmark',
          'Slippage (bps)',
          'Slippage (USDT)',
          'Fee (USDT)',
          'Maker',
        ],
        filteredFills.map((f) => [
          new Date(f.filledAt).toISOString(),
          f.accountName ?? state.selectedAccountName,
          f.symbol,
          f.side,
          f.algoType,
          f.qty,
          f.fillPrice,
          f.benchmarkPrice ?? '',
          f.slippageBps ?? '',
          f.slippageUsdt ?? '',
          f.feeUsdt,
          f.isMaker ? 'Maker' : 'Taker',
        ])
      );
      return;
    }

    downloadCsv(
      `apexsleeve-funding-${scopeSlug}-${dateSlug}.csv`,
      ['Timestamp UTC', 'Account', 'Symbol', 'Side', 'Position Qty', 'Funding Rate', 'Fee (USDT)'],
      filteredFunding.map((f) => [
        new Date(f.timestamp).toISOString(),
        f.accountName ?? state.selectedAccountName,
        f.symbol,
        f.side,
        f.positionQty,
        f.fundingRate,
        f.feeUsdt,
      ])
    );
  };

  const handleExportAccountingLedgerCsv = () => {
    const scopeSlug = state.selectedAccountName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const dateSlug = new Date().toISOString().slice(0, 10);

    type AccountingRow = {
      timestamp: number;
      cells: (string | number)[];
    };

    const rows: AccountingRow[] = [];

    for (const t of filteredTrades) {
      rows.push({
        timestamp: t.closedAt,
        cells: [
          new Date(t.closedAt).toISOString(),
          t.accountName ?? state.selectedAccountName,
          'PERP_TRADE',
          t.symbol,
          t.side,
          t.qty,
          t.entryPrice,
          t.exitPrice,
          t.grossPnl,
          -Math.abs(t.fees),
          0,
          t.netPnl,
          t.exitReason,
        ],
      });
    }

    for (const f of filteredFunding) {
      rows.push({
        timestamp: f.timestamp,
        cells: [
          new Date(f.timestamp).toISOString(),
          f.accountName ?? state.selectedAccountName,
          'FUNDING',
          f.symbol,
          f.side,
          f.positionQty,
          '',
          '',
          0,
          0,
          f.feeUsdt,
          f.feeUsdt,
          `Rate ${(f.fundingRate * 100).toFixed(4)}%`,
        ],
      });
    }

    if (
      state.wallet.btcSpotQty !== undefined &&
      (state.wallet.btcSpotQty > 0 || (state.wallet.usdtBorrowBalance ?? 0) > 0)
    ) {
      rows.push({
        timestamp: state.wallet.updatedAt,
        cells: [
          new Date(state.wallet.updatedAt).toISOString(),
          state.selectedAccountName,
          'SPOT_COLLATERAL_SNAPSHOT',
          'BTCUSDT',
          'LONG',
          state.wallet.btcSpotQty,
          '',
          state.wallet.btcSpotQty > 0 && state.wallet.btcSpotValueUsdt
            ? state.wallet.btcSpotValueUsdt / state.wallet.btcSpotQty
            : '',
          0,
          0,
          0,
          state.wallet.btcSpotValueUsdt ?? 0,
          `UTA Borrow: ${(state.wallet.usdtBorrowBalance ?? 0).toFixed(2)} USDT · MMR ${(state.wallet.accountMmRatePct ?? 0).toFixed(2)}%`,
        ],
      });
    }

    rows.sort((a, b) => a.timestamp - b.timestamp);

    downloadCsv(
      `apexsleeve-accounting-ledger-${scopeSlug}-${dateSlug}.csv`,
      [
        'Timestamp UTC',
        'Account',
        'Category',
        'Symbol',
        'Side',
        'Qty',
        'Entry Price',
        'Exit / Mark Price',
        'Gross PnL (USDT)',
        'Fees (USDT)',
        'Funding (USDT)',
        'Net Cashflow / Value (USDT)',
        'Reference / Notes',
      ],
      rows.map((r) => r.cells)
    );
  };

  const handleCancelOrderClick = async (orderId: string, accountId?: string) => {
    setCancellingId(orderId);
    setOrderNotice(null);
    const res = await onCancelOrder(orderId, accountId);
    setCancellingId(null);
    if (res.ok) {
      setOrderNotice({ type: 'ok', text: 'Pending order cancelled.' });
    } else if (res.error) {
      setOrderNotice({ type: 'err', text: res.error });
    }
  };

  const drawdownSeries = useMemo(() => {
    const dedup = new Map<number, number>();
    for (const pt of equityHistory) {
      dedup.set(Math.floor(pt.timestamp / 1000), -Math.abs(pt.drawdownPct));
    }
    return Array.from(dedup.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([time, value]) => ({ time: time as UTCTimestamp, value }));
  }, [equityHistory]);

  useEffect(() => {
    const el = ddContainerRef.current;
    if (!el) return;

    const { surfaceElevated, borderSubtle, textMuted, semanticRed } = getChartPalette();

    const chart = createChart(el, {
      layout: {
        background: { type: ColorType.Solid, color: surfaceElevated },
        textColor: textMuted,
        fontFamily: 'IBM Plex Mono, monospace',
        fontSize: 11,
      },
      grid: {
        vertLines: { color: borderSubtle },
        horzLines: { color: borderSubtle },
      },
      rightPriceScale: { borderColor: borderSubtle },
      timeScale: { borderColor: borderSubtle, timeVisible: true, secondsVisible: false },
      autoSize: true,
    });

    const area = chart.addSeries(AreaSeries, {
      lineColor: semanticRed,
      topColor: 'rgba(239, 68, 68, 0.04)',
      bottomColor: 'rgba(239, 68, 68, 0.30)',
      lineWidth: 2,
      priceFormat: { type: 'percent' },
    });

    if (drawdownSeries.length > 0) {
      area.setData(drawdownSeries);
      chart.timeScale().fitContent();
    }

    const observer = new ResizeObserver(() => {
      chart.timeScale().fitContent();
    });
    observer.observe(el);

    return () => {
      observer.disconnect();
      chart.remove();
    };
  }, [drawdownSeries]);

  const years = useMemo(() => {
    const yrs = Array.from(new Set(monthlyReturns.map((m) => m.year))).sort((a, b) => b - a);
    return yrs.length > 0 ? yrs : [new Date().getUTCFullYear()];
  }, [monthlyReturns]);

  const monthLookup = useMemo(() => {
    const map = new Map<string, { returnPct: number; netPnl: number; tradeCount: number }>();
    for (const m of monthlyReturns) {
      map.set(`${m.year}-${m.month}`, m);
    }
    return map;
  }, [monthlyReturns]);

  const availableMonths = useMemo(
    () => listAvailableMonths(dailyReturns, monthlyReturns),
    [dailyReturns, monthlyReturns]
  );

  const activeCalendarMonth = selectedMonth ?? availableMonths[0];

  const dailyCalendar = useMemo(
    () => buildDailyCalendarMonth(activeCalendarMonth.year, activeCalendarMonth.month, dailyReturns),
    [activeCalendarMonth.year, activeCalendarMonth.month, dailyReturns]
  );

  const selectedDayRecord = useMemo(() => {
    if (!selectedDayDate) return null;
    return dailyReturns.find((d) => d.date === selectedDayDate) ?? null;
  }, [dailyReturns, selectedDayDate]);

  useEffect(() => {
    // Reset focused day when switching calendar month or account scope
    setSelectedDayDate(null);
  }, [activeCalendarMonth.year, activeCalendarMonth.month, state.selectedAccountId]);

  return (
    <div className="space-y-5">
      {/* Analytics Top Row: Drawdown Curve + Return Heatmap (Monthly / Daily) */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4">
          <div className="flex items-center justify-between mb-3">
            <div>
              <h2 className="text-sm font-semibold text-text-primary">Drawdown Curve</h2>
              <p className="text-xs text-text-muted">Peak-to-trough portfolio equity decline (%)</p>
            </div>
            <span className="text-xs font-mono tabular-nums text-semantic-red">
              Max -{kpis.maxDrawdownPct.toFixed(2)}%
            </span>
          </div>
          <div
            ref={ddContainerRef}
            data-testid="drawdown-chart"
            className="w-full aspect-[16/9] sm:aspect-auto sm:h-[210px]"
          />
        </section>

        <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4">
          <div className="flex flex-wrap items-start justify-between gap-2 mb-3">
            <div>
              <h2 className="text-sm font-semibold text-text-primary">Return Heatmap</h2>
              <p className="text-xs text-text-muted">
                {heatmapView === 'monthly'
                  ? 'Closed trade net return (%) by calendar month — click a month for daily view'
                  : 'Closed trade net return (%) by UTC calendar day'}
              </p>
            </div>
            <div className="flex items-center gap-2.5 shrink-0">
              <span className="hidden sm:inline text-xs font-mono tabular-nums text-text-muted">
                PF {kpis.profitFactor.toFixed(2)} · Fund {formatUsdt(kpis.cumulativeFundingUsdt, true)}
              </span>
              <div
                role="group"
                aria-label="Return heatmap granularity"
                className="inline-flex items-center rounded-md border border-border-strong bg-surface p-0.5"
              >
                <button
                  type="button"
                  aria-pressed={heatmapView === 'monthly'}
                  onClick={() => setHeatmapView('monthly')}
                  className={`rounded px-2.5 py-1 text-[11px] font-medium transition-colors min-h-[30px] ${
                    heatmapView === 'monthly'
                      ? 'bg-accent-primary text-text-primary'
                      : 'text-text-muted hover:text-text-primary'
                  }`}
                >
                  Monthly
                </button>
                <button
                  type="button"
                  aria-pressed={heatmapView === 'daily'}
                  onClick={() => setHeatmapView('daily')}
                  className={`rounded px-2.5 py-1 text-[11px] font-medium transition-colors min-h-[30px] ${
                    heatmapView === 'daily'
                      ? 'bg-accent-primary text-text-primary'
                      : 'text-text-muted hover:text-text-primary'
                  }`}
                >
                  Daily
                </button>
              </div>
            </div>
          </div>

          {heatmapView === 'monthly' ? (
            <div className="space-y-3">
              {years.map((yr) => (
                <div key={yr} className="space-y-1.5">
                  <p className="text-xs font-mono font-semibold text-text-secondary">{yr}</p>
                  <div className="grid grid-cols-4 sm:grid-cols-6 gap-1.5">
                    {MONTH_LABELS.map((label, idx) => {
                      const monthNum = idx + 1;
                      const rec = monthLookup.get(`${yr}-${monthNum}`);
                      const cellTone = !rec
                        ? 'bg-surface border-border-subtle text-text-muted hover:border-border-strong'
                        : rec.returnPct > 0
                          ? 'bg-semantic-green-muted border-semantic-green/40 text-semantic-green hover:border-semantic-green'
                          : rec.returnPct < 0
                            ? 'bg-semantic-red-muted border-semantic-red/40 text-semantic-red hover:border-semantic-red'
                            : 'bg-surface-hover border-border-strong text-text-secondary';

                      return (
                        <button
                          key={label}
                          type="button"
                          onClick={() => {
                            setSelectedMonth({ year: yr, month: monthNum });
                            setHeatmapView('daily');
                          }}
                          title={
                            rec
                              ? `${FULL_MONTH_LABELS[idx]} ${yr}: ${formatPct(rec.returnPct)} (${formatUsdt(rec.netPnl, true)} · ${rec.tradeCount} trade${rec.tradeCount === 1 ? '' : 's'})`
                              : `View ${FULL_MONTH_LABELS[idx]} ${yr} daily calendar`
                          }
                          className={`rounded-md border px-2 py-2 text-center transition-colors ${cellTone}`}
                        >
                          <div className="text-[10px] text-text-muted">{label}</div>
                          <div className="mt-0.5 text-xs font-mono font-semibold tabular-nums">
                            {rec ? formatPct(rec.returnPct) : '—'}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="space-y-2.5" data-testid="daily-return-heatmap">
              {/* Month Navigation + Summary */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    aria-label="Previous month"
                    onClick={() =>
                      setSelectedMonth(
                        shiftCalendarMonth(activeCalendarMonth.year, activeCalendarMonth.month, -1)
                      )
                    }
                    className="inline-flex h-7 w-7 items-center justify-center rounded border border-border-strong bg-surface text-text-secondary hover:bg-surface-hover hover:text-text-primary transition-colors"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                  <span className="min-w-[116px] text-center text-xs font-mono font-semibold text-text-primary">
                    {FULL_MONTH_LABELS[activeCalendarMonth.month - 1]} {activeCalendarMonth.year}
                  </span>
                  <button
                    type="button"
                    aria-label="Next month"
                    onClick={() =>
                      setSelectedMonth(
                        shiftCalendarMonth(activeCalendarMonth.year, activeCalendarMonth.month, 1)
                      )
                    }
                    className="inline-flex h-7 w-7 items-center justify-center rounded border border-border-strong bg-surface text-text-secondary hover:bg-surface-hover hover:text-text-primary transition-colors"
                  >
                    <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>

                <div className="flex items-center gap-2 text-[11px] font-mono tabular-nums text-text-muted">
                  <span
                    className={
                      dailyCalendar.totalNetPnl > 0
                        ? 'text-semantic-green font-semibold'
                        : dailyCalendar.totalNetPnl < 0
                          ? 'text-semantic-red font-semibold'
                          : 'text-text-secondary'
                    }
                  >
                    {dailyCalendar.totalTrades > 0
                      ? `${formatPct(dailyCalendar.compoundedReturnPct)} (${formatUsdt(dailyCalendar.totalNetPnl, true)})`
                      : 'No closed trades'}
                  </span>
                  {dailyCalendar.totalTrades > 0 && (
                    <span>
                      · {dailyCalendar.winDays}W / {dailyCalendar.lossDays}L days
                    </span>
                  )}
                </div>
              </div>

              {/* Weekday Headers */}
              <div className="grid grid-cols-7 gap-1 text-center text-[10px] font-medium text-text-muted">
                {WEEKDAY_LABELS.map((wd) => (
                  <div key={wd} className="py-0.5">
                    {wd}
                  </div>
                ))}
              </div>

              {/* Calendar Day Cells */}
              <div className="grid grid-cols-7 gap-1">
                {dailyCalendar.cells.map((cell) => {
                  if (cell.day === null) {
                    return <div key={cell.key} className="h-11 rounded border border-transparent" />;
                  }

                  const rec = cell.record;
                  const isSelectedDay = cell.date !== null && selectedDayDate === cell.date;
                  const isPositive = rec !== null && rec.returnPct > 0;
                  const isNegative = rec !== null && rec.returnPct < 0;

                  const toneClass = !rec
                    ? 'bg-surface border-border-subtle/80 text-text-muted'
                    : isPositive
                      ? cell.intensity === 3
                        ? 'bg-semantic-green/25 border-semantic-green/70 text-semantic-green'
                        : cell.intensity === 2
                          ? 'bg-semantic-green/15 border-semantic-green/50 text-semantic-green'
                          : 'bg-semantic-green-muted border-semantic-green/35 text-semantic-green'
                      : isNegative
                        ? cell.intensity === 3
                          ? 'bg-semantic-red/25 border-semantic-red/70 text-semantic-red'
                          : cell.intensity === 2
                            ? 'bg-semantic-red/15 border-semantic-red/50 text-semantic-red'
                            : 'bg-semantic-red-muted border-semantic-red/35 text-semantic-red'
                        : 'bg-surface-hover border-border-strong text-text-secondary';

                  return (
                    <button
                      key={cell.key}
                      type="button"
                      onClick={() =>
                        setSelectedDayDate(
                          cell.date && cell.date !== selectedDayDate ? cell.date : null
                        )
                      }
                      title={
                        rec
                          ? `${cell.date}: ${formatPct(rec.returnPct)} (${formatUsdt(rec.netPnl, true)} · ${rec.tradeCount} trade${rec.tradeCount === 1 ? '' : 's'})`
                          : `${cell.date}: No closed trades`
                      }
                      aria-label={
                        rec
                          ? `${cell.date}, return ${formatPct(rec.returnPct)}, ${rec.tradeCount} closed trades`
                          : `${cell.date}, no closed trades`
                      }
                      className={`h-11 rounded border px-0.5 sm:px-1 py-1 flex flex-col justify-between text-left transition-colors ${toneClass} ${
                        isSelectedDay ? 'ring-1 ring-accent-primary' : ''
                      }`}
                    >
                      <span className="text-[10px] leading-none text-text-muted font-mono tabular-nums">
                        {cell.day}
                      </span>
                      <span className="text-[9px] sm:text-[11px] leading-none font-mono font-semibold tabular-nums tracking-tight sm:tracking-normal truncate w-full text-right">
                        {rec ? (
                          Math.abs(rec.returnPct) >= 10 ? (
                            <>
                              <span className="sm:hidden">
                                {`${rec.returnPct >= 0 ? '+' : ''}${Math.round(rec.returnPct)}%`}
                              </span>
                              <span className="hidden sm:inline">
                                {`${rec.returnPct >= 0 ? '+' : ''}${rec.returnPct.toFixed(1)}%`}
                              </span>
                            </>
                          ) : (
                            `${rec.returnPct >= 0 ? '+' : ''}${rec.returnPct.toFixed(1)}%`
                          )
                        ) : (
                          '—'
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>

              {/* Selected Day Detail Readout */}
              {selectedDayDate && (
                <div className="rounded-md border border-border-subtle bg-surface px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs font-mono tabular-nums">
                  <span className="text-text-secondary font-semibold">{selectedDayDate}</span>
                  {selectedDayRecord ? (
                    <div className="flex items-center gap-3">
                      <span
                        className={
                          selectedDayRecord.returnPct >= 0
                            ? 'text-semantic-green font-semibold'
                            : 'text-semantic-red font-semibold'
                        }
                      >
                        {formatPct(selectedDayRecord.returnPct)} ({formatUsdt(selectedDayRecord.netPnl, true)})
                      </span>
                      <span className="text-text-muted">
                        {selectedDayRecord.tradeCount} closed trade
                        {selectedDayRecord.tradeCount === 1 ? '' : 's'}
                      </span>
                    </div>
                  ) : (
                    <span className="text-text-muted font-sans">No closed trades settled on this UTC day</span>
                  )}
                </div>
              )}
            </div>
          )}
        </section>
      </div>

      {/* Performance Attribution (By Symbol & By Engine) */}
      <section
        aria-label="Performance attribution"
        className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-text-primary">Performance Attribution</h2>
            <p className="text-xs text-text-muted">
              Closed-trade PnL, win rate, profit factor, and expectancy broken down by coin or strategy engine
            </p>
          </div>
          <div
            role="group"
            aria-label="Attribution grouping"
            className="inline-flex items-center rounded-md border border-border-strong bg-surface p-0.5"
          >
            {(
              [
                { id: 'symbol', label: 'By Symbol' },
                { id: 'engine', label: 'By Engine' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                aria-pressed={attributionMode === opt.id}
                onClick={() => setAttributionMode(opt.id)}
                className={`rounded px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap min-h-[32px] ${
                  attributionMode === opt.id
                    ? 'bg-accent-primary text-text-primary'
                    : 'text-text-muted hover:text-text-primary'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {(attributionMode === 'symbol' ? attribution.bySymbol : attribution.byEngine).length === 0 ? (
          <p className="text-xs text-text-muted py-4 text-center">
            No closed trades match the active filters yet.
          </p>
        ) : (
          <>
            {/* Mobile compact cards */}
            <div className="sm:hidden space-y-2">
              {(attributionMode === 'symbol' ? attribution.bySymbol : attribution.byEngine).map(
                (row) => (
                  <div
                    key={row.key}
                    className="rounded-md border border-border-subtle bg-surface p-3 space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-sans text-xs font-semibold text-text-primary truncate">
                        {row.label}
                      </span>
                      <span
                        className={`font-mono text-xs font-semibold tabular-nums shrink-0 ${
                          row.netPnl >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                        }`}
                      >
                        {formatUsdt(row.netPnl, true)}
                      </span>
                    </div>
                    <div className="grid grid-cols-4 gap-2 text-[11px] font-mono tabular-nums border-t border-border-subtle/60 pt-2">
                      <div>
                        <span className="block font-sans text-[10px] text-text-muted">Trades</span>
                        <span className="text-text-secondary">
                          {row.trades} ({row.wins}W/{row.losses}L)
                        </span>
                      </div>
                      <div>
                        <span className="block font-sans text-[10px] text-text-muted">Win Rate</span>
                        <span className="text-text-secondary">{row.winRatePct.toFixed(1)}%</span>
                      </div>
                      <div>
                        <span className="block font-sans text-[10px] text-text-muted">Avg R</span>
                        <span
                          className={
                            row.avgRMultiple >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                          }
                        >
                          {row.avgRMultiple >= 0 ? '+' : ''}
                          {row.avgRMultiple.toFixed(2)}R
                        </span>
                      </div>
                      <div className="text-right">
                        <span className="block font-sans text-[10px] text-text-muted">PF / Fees</span>
                        <span className="text-text-secondary">
                          {row.profitFactor.toFixed(2)} · {formatUsdt(row.totalFees)}
                        </span>
                      </div>
                    </div>
                  </div>
                )
              )}
            </div>

            {/* Desktop table */}
            <div className="hidden sm:block overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-border-subtle text-[11px] font-medium text-text-muted">
                    <th className="py-2 pr-2">
                      {attributionMode === 'symbol' ? 'Symbol' : 'Strategy Engine'}
                    </th>
                    <th className="py-2 px-2 text-right">Trades (W/L)</th>
                    <th className="py-2 px-2 text-right">Win Rate</th>
                    <th className="py-2 px-2 text-right">Avg R</th>
                    <th className="py-2 px-2 text-right">Profit Factor</th>
                    <th className="py-2 px-2 text-right">Fees</th>
                    <th className="py-2 pl-2 text-right">Net PnL</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-subtle/60 font-mono tabular-nums">
                  {(attributionMode === 'symbol' ? attribution.bySymbol : attribution.byEngine).map(
                    (row) => (
                      <tr key={row.key} className="hover:bg-surface-hover/40">
                        <td className="py-2.5 pr-2 font-sans font-semibold text-text-primary">
                          {row.label}
                        </td>
                        <td className="py-2.5 px-2 text-right text-text-secondary">
                          {row.trades}{' '}
                          <span className="text-text-muted">
                            ({row.wins}W/{row.losses}L)
                          </span>
                        </td>
                        <td className="py-2.5 px-2 text-right text-text-secondary">
                          {row.winRatePct.toFixed(1)}%
                        </td>
                        <td
                          className={`py-2.5 px-2 text-right ${
                            row.avgRMultiple >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                          }`}
                        >
                          {row.avgRMultiple >= 0 ? '+' : ''}
                          {row.avgRMultiple.toFixed(2)}R
                        </td>
                        <td className="py-2.5 px-2 text-right text-text-secondary">
                          {row.profitFactor.toFixed(2)}
                        </td>
                        <td className="py-2.5 px-2 text-right text-text-muted">
                          {formatUsdt(row.totalFees)}
                        </td>
                        <td
                          className={`py-2.5 pl-2 text-right font-semibold ${
                            row.netPnl >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                          }`}
                        >
                          {formatUsdt(row.netPnl, true)}
                        </td>
                      </tr>
                    )
                  )}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>

      {/* Live vs. Strategy Lab Parity Monitor */}
      <LiveParityPanel
        accountId={state.selectedAccountId}
        isConsolidated={isConsolidated}
      />

      {/* Live L1 Orderbook Strip (Best Bid / Ask, Spread bps, Book Imbalance) */}
      <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1.5">
          <div>
            <h2 className="text-sm font-semibold text-text-primary">Live L1 Orderbook Spreads</h2>
            <p className="text-xs text-text-muted">
              Real-time Bybit V5 top-of-book liquidity used by Post-Only Chase & slippage benchmarks
            </p>
          </div>
          <span className="text-xs font-mono tabular-nums text-text-muted">
            Maker {executionStats.makerFillRatePct.toFixed(1)}% · Avg Slip{' '}
            {executionStats.avgSlippageBps >= 0 ? '+' : ''}
            {executionStats.avgSlippageBps.toFixed(2)} bps
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          {activeSymbols.map((sym) => {
            const book = orderbooks[sym];
            const imbalancePct = book ? book.imbalance * 100 : 0;
            return (
              <div
                key={sym}
                className="border-t border-border-subtle pt-2.5 space-y-1.5"
              >
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-text-primary">{sym}</span>
                  <span className="font-mono text-[11px] tabular-nums text-text-muted">
                    {book ? `${book.spreadBps.toFixed(2)} bps` : '—'}
                  </span>
                </div>
                <div className="flex items-center justify-between text-xs font-mono tabular-nums">
                  <span className="text-semantic-green">
                    {book ? formatPrice(sym, book.bidPrice) : '—'}
                  </span>
                  <span className="text-text-muted text-[10px]">/</span>
                  <span className="text-semantic-red">
                    {book ? formatPrice(sym, book.askPrice) : '—'}
                  </span>
                </div>
                <div className="flex items-center justify-between text-[11px] text-text-muted font-mono tabular-nums">
                  <span>Imbalance</span>
                  <span
                    className={
                      imbalancePct > 10
                        ? 'text-semantic-green'
                        : imbalancePct < -10
                          ? 'text-semantic-red'
                          : 'text-text-secondary'
                    }
                  >
                    {imbalancePct >= 0 ? '+' : ''}
                    {imbalancePct.toFixed(0)}%
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Unified Execution Ledger: Closed Trades · Orders Blotter · Execution Quality · Funding Fees */}
      <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-3.5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="min-w-0">
            <div
              role="tablist"
              aria-label="Execution ledger views"
              className="flex flex-nowrap items-center overflow-x-auto no-scrollbar rounded-md border border-border-strong bg-surface p-0.5 w-full lg:w-auto"
            >
              {(
                [
                  { id: 'trades', label: `Closed Trades (${recentTrades.length})` },
                  { id: 'orders', label: `Orders Blotter (${recentOrders.length})` },
                  { id: 'execution', label: `Execution Quality (${recentFills.length})` },
                  { id: 'funding', label: `Funding Fees (${fundingEvents.length})` },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  role="tab"
                  aria-selected={ledgerTab === tab.id}
                  type="button"
                  onClick={() => setLedgerTab(tab.id)}
                  className={`rounded px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 min-h-[44px] sm:min-h-[36px] ${
                    ledgerTab === tab.id
                      ? 'bg-accent-primary text-text-primary'
                      : 'text-text-muted hover:text-text-primary'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {isConsolidated && accounts.length > 1 && (
              <select
                aria-label="Filter ledger by account"
                value={accountFilter}
                onChange={(e) => setAccountFilter(e.target.value)}
                className="rounded-md border border-border-strong bg-surface px-3 py-1.5 text-xs text-text-primary min-h-[44px] sm:min-h-[40px]"
              >
                <option value="ALL">All Accounts ({accounts.length})</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            )}

            <select
              aria-label="Filter ledger by symbol"
              value={symbolFilter}
              onChange={(e) => setSymbolFilter(e.target.value as 'ALL' | TradingSymbol)}
              className="rounded-md border border-border-strong bg-surface px-3 py-1.5 text-xs font-mono text-text-primary min-h-[44px] sm:min-h-[40px]"
            >
              <option value="ALL">All Symbols</option>
              {activeSymbols.map((sym) => (
                <option key={sym} value={sym}>
                  {sym}
                </option>
              ))}
            </select>

            <div className="flex items-center rounded-md border border-border-strong bg-surface p-0.5">
              {(['ALL', 'LONG', 'SHORT'] as const).map((side) => (
                <button
                  key={side}
                  type="button"
                  onClick={() => setSideFilter(side)}
                  className={`rounded px-2.5 py-1 text-xs font-medium transition-colors min-h-[42px] sm:min-h-[36px] ${
                    sideFilter === side
                      ? 'bg-accent-primary text-text-primary'
                      : 'text-text-muted hover:text-text-primary'
                  }`}
                >
                  {side === 'ALL' ? 'All' : side}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={handleExportActiveLedgerCsv}
              className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-1.5 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover transition-colors whitespace-nowrap min-h-[44px] sm:min-h-[40px]"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Export CSV</span>
            </button>

            <button
              type="button"
              onClick={handleExportAccountingLedgerCsv}
              data-testid="export-accounting-csv-btn"
              className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-1.5 text-xs font-medium text-accent-primary hover:bg-surface-hover transition-colors whitespace-nowrap min-h-[44px] sm:min-h-[40px]"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Tax Ledger CSV</span>
            </button>
          </div>
        </div>

        {orderNotice && (
          <div
            role="status"
            className={`rounded-md border px-3 py-2 text-xs ${
              orderNotice.type === 'ok'
                ? 'border-semantic-green/40 bg-semantic-green-muted/40 text-semantic-green'
                : 'border-semantic-red/40 bg-semantic-red-muted/40 text-semantic-red'
            }`}
          >
            {orderNotice.text}
          </div>
        )}

        {/* TAB 1: CLOSED TRADES */}
        {ledgerTab === 'trades' && (
          filteredTrades.length === 0 ? (
            <EmptyPanelState
              title="No trades match these filters"
              description="Adjust the account, symbol, or side filter above to inspect closed sleeve executions."
              actionLabel="Reset Filters"
              onAction={() => {
                setAccountFilter('ALL');
                setSymbolFilter('ALL');
                setSideFilter('ALL');
              }}
            />
          ) : (
            <>
              <div className="hidden md:block">
                <table className="w-full table-fixed text-left border-collapse">
                  <thead>
                    <tr className="border-b border-border-subtle text-[11px] font-medium text-text-muted">
                      <th className="py-2 pr-2 w-[14%]">Closed</th>
                      <th className="py-2 px-2 w-[16%]">Sleeve</th>
                      <th className="py-2 px-2 w-[8%]">Side</th>
                      <th className="py-2 px-2 w-[12%] text-right">Entry</th>
                      <th className="py-2 px-2 w-[12%] text-right">Exit</th>
                      <th className="py-2 px-2 w-[9%] text-right">R-Mult</th>
                      <th className="py-2 px-2 w-[8%] text-right">Fees</th>
                      <th className="py-2 px-2 w-[11%] text-right">Net PnL</th>
                      <th className="py-2 pl-2 w-[10%] text-right">Reason</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border-subtle/70 text-xs">
                    {filteredTrades.slice(0, 50).map((t) => (
                      <tr key={t.id} className="hover:bg-surface-hover/50 transition-colors">
                        <td className="py-2.5 pr-2 font-mono text-[11px] text-text-muted truncate">
                          {formatDateTime(t.closedAt)}
                        </td>
                        <td className="py-2.5 px-2 truncate">
                          <div>
                            <span className="font-semibold text-text-primary">{t.symbol}</span>
                            <span className="text-text-muted ml-1.5 text-[11px]">
                              {t.engine === 'KELTNER_BREAKOUT' ? 'KLT' : 'ST'}
                            </span>
                          </div>
                          {isConsolidated && t.accountName && (
                            <div className="text-[10px] text-text-muted truncate">{t.accountName}</div>
                          )}
                        </td>
                        <td className="py-2.5 px-2 whitespace-nowrap">
                          <span
                            className={`inline-block rounded px-1.5 py-0.5 text-[11px] font-semibold font-mono ${
                              t.side === 'LONG'
                                ? 'bg-semantic-green-muted text-semantic-green'
                                : 'bg-semantic-red-muted text-semantic-red'
                            }`}
                          >
                            {t.side}
                          </span>
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono tabular-nums text-text-secondary truncate">
                          {formatPrice(t.symbol, t.entryPrice)}
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono tabular-nums text-text-primary truncate">
                          {formatPrice(t.symbol, t.exitPrice)}
                        </td>
                        <td
                          className={`py-2.5 px-2 text-right font-mono tabular-nums ${
                            t.rMultiple >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                          }`}
                        >
                          {t.rMultiple >= 0 ? '+' : ''}
                          {t.rMultiple.toFixed(2)}R
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono tabular-nums text-text-muted">
                          ${t.fees.toFixed(2)}
                        </td>
                        <td
                          className={`py-2.5 px-2 text-right font-mono font-semibold tabular-nums ${
                            t.netPnl >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                          }`}
                        >
                          {formatUsdt(t.netPnl, true)}
                        </td>
                        <td className="py-2.5 pl-2 text-right text-[11px] text-text-muted truncate">
                          {t.exitReason.replace('_', ' ')}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="md:hidden space-y-2.5">
                {filteredTrades.slice(0, 30).map((t) => (
                  <div
                    key={t.id}
                    className="rounded-lg border border-border-subtle bg-surface p-3 space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-sm font-semibold text-text-primary">{t.symbol}</span>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-semibold font-mono ${
                            t.side === 'LONG'
                              ? 'bg-semantic-green-muted text-semantic-green'
                              : 'bg-semantic-red-muted text-semantic-red'
                          }`}
                        >
                          {t.side}
                        </span>
                        <span className="text-[11px] text-text-muted">
                          {t.engine === 'KELTNER_BREAKOUT' ? 'Keltner' : 'Supertrend'}
                        </span>
                      </div>
                      <span
                        className={`text-sm font-mono font-semibold tabular-nums ${
                          t.netPnl >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                        }`}
                      >
                        {formatUsdt(t.netPnl, true)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-xs font-mono tabular-nums text-text-secondary">
                      <span>
                        {formatPrice(t.symbol, t.entryPrice)} → {formatPrice(t.symbol, t.exitPrice)}
                      </span>
                      <span className={t.rMultiple >= 0 ? 'text-semantic-green' : 'text-semantic-red'}>
                        {t.rMultiple >= 0 ? '+' : ''}
                        {t.rMultiple.toFixed(2)}R
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-[11px] text-text-muted">
                      <span className="truncate">
                        {isConsolidated && t.accountName ? `${t.accountName} · ` : ''}
                        {formatDateTime(t.closedAt)}
                      </span>
                      <span className="shrink-0">
                        {t.exitReason.replace('_', ' ')} · Fee ${t.fees.toFixed(2)}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )
        )}

        {/* TAB 2: ORDERS BLOTTER */}
        {ledgerTab === 'orders' && (
          filteredOrders.length === 0 ? (
            <EmptyPanelState
              title="No execution orders recorded"
              description="Live and paper orders (Post-Only Limit, Market fallback, reduceOnly exits) will appear here."
            />
          ) : (
            <>
              <div className="hidden md:block">
                <table className="w-full table-fixed text-left border-collapse">
                  <thead>
                    <tr className="border-b border-border-subtle text-[11px] font-medium text-text-muted">
                      <th className="py-2 pr-2 w-[14%]">Time</th>
                      <th className="py-2 px-2 w-[17%]">Sleeve</th>
                      <th className="py-2 px-2 w-[11%]">Mode</th>
                      <th className="py-2 px-2 w-[12%] text-right">Filled / Qty</th>
                      <th className="py-2 px-2 w-[12%] text-right">Avg / Limit</th>
                      <th className="py-2 px-2 w-[11%] text-right">TP/SL Mode</th>
                      <th className="py-2 px-2 w-[14%] text-right">Status</th>
                      <th className="py-2 pl-2 w-[9%] text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border-subtle/70 text-xs">
                    {filteredOrders.slice(0, 50).map((ord) => {
                      const canCancel = ord.status === 'PENDING' || ord.status === 'PARTIALLY_FILLED';
                      const statusColor =
                        ord.status === 'FILLED'
                          ? 'text-semantic-green'
                          : ord.status === 'PENDING' || ord.status === 'PARTIALLY_FILLED'
                            ? 'text-accent-primary'
                            : ord.status === 'FALLBACK_MARKET'
                              ? 'text-semantic-amber'
                              : 'text-semantic-red';
                      return (
                        <tr key={ord.id} className="hover:bg-surface-hover/50 transition-colors">
                          <td className="py-2.5 pr-2 font-mono text-[11px] text-text-muted truncate">
                            {formatDateTime(ord.createdAt)}
                          </td>
                          <td className="py-2.5 px-2 truncate">
                            <div>
                              <span className="font-semibold text-text-primary">{ord.symbol}</span>
                              <span className="text-text-muted ml-1.5 text-[11px]">
                                {ord.side} · {ord.sleeveId.includes('KELTNER') ? 'KLT' : 'ST'}
                              </span>
                            </div>
                            {isConsolidated && ord.accountName && (
                              <div className="text-[10px] text-text-muted truncate">{ord.accountName}</div>
                            )}
                          </td>
                          <td className="py-2.5 px-2 text-[11px] font-mono text-text-secondary truncate">
                            {formatOrderAlgo(
                              ord.orderType,
                              ord.chaseAttempts,
                              ord.sliceIndex,
                              ord.sliceTotal
                            )}
                            {ord.reduceOnly ? ' · RO' : ''}
                          </td>
                          <td className="py-2.5 px-2 text-right font-mono tabular-nums text-text-secondary">
                            {ord.filledQty}/{ord.qty}
                          </td>
                          <td className="py-2.5 px-2 text-right font-mono tabular-nums text-text-primary truncate">
                            {formatPrice(ord.symbol, ord.avgFillPrice ?? ord.price)}
                          </td>
                          <td className="py-2.5 px-2 text-right font-mono text-[11px] tabular-nums text-text-muted">
                            {ord.slippageBps !== null
                              ? `${ord.slippageBps >= 0 ? '+' : ''}${ord.slippageBps.toFixed(1)} bps`
                              : ord.stopOrderType ?? ord.tpslMode}
                          </td>
                          <td className={`py-2.5 px-2 text-right font-mono text-[11px] font-semibold ${statusColor}`}>
                            {ord.status.replace('_', ' ')}
                          </td>
                          <td className="py-2.5 pl-2 text-right">
                            {canCancel ? (
                              <button
                                type="button"
                                disabled={cancellingId === ord.id}
                                onClick={() => handleCancelOrderClick(ord.id, ord.accountId)}
                                className="rounded border border-border-strong px-2 py-1 text-[11px] font-medium text-text-secondary hover:border-semantic-red hover:text-semantic-red transition-colors disabled:opacity-40"
                              >
                                {cancellingId === ord.id ? '...' : 'Cancel'}
                              </button>
                            ) : (
                              <span className="font-mono text-[10px] text-text-muted">
                                {ord.exchangeOrderId.slice(0, 8)}
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div className="md:hidden space-y-2.5">
                {filteredOrders.slice(0, 25).map((ord) => {
                  const canCancel = ord.status === 'PENDING' || ord.status === 'PARTIALLY_FILLED';
                  return (
                    <div
                      key={ord.id}
                      className="rounded-lg border border-border-subtle bg-surface p-3 space-y-2 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-text-primary">
                          {ord.symbol} · {ord.side}
                        </span>
                        <span className="font-mono text-[11px] font-semibold text-accent-primary">
                          {ord.status.replace('_', ' ')}
                        </span>
                      </div>
                      <div className="flex items-center justify-between font-mono tabular-nums text-text-secondary">
                        <span>
                          Filled {ord.filledQty}/{ord.qty}
                        </span>
                        <span>{formatPrice(ord.symbol, ord.avgFillPrice ?? ord.price)}</span>
                      </div>
                      <div className="flex items-center justify-between text-[11px] text-text-muted">
                        <span>
                          {formatOrderAlgo(
                            ord.orderType,
                            ord.chaseAttempts,
                            ord.sliceIndex,
                            ord.sliceTotal
                          )}{' '}
                          · {ord.tpslMode}
                        </span>
                        {canCancel ? (
                          <button
                            type="button"
                            disabled={cancellingId === ord.id}
                            onClick={() => handleCancelOrderClick(ord.id, ord.accountId)}
                            className="rounded border border-border-strong px-3 py-1.5 text-xs font-medium text-semantic-red min-h-[40px]"
                          >
                            Cancel
                          </button>
                        ) : (
                          <span>{formatDateTime(ord.createdAt)}</span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )
        )}

        {/* TAB 3: EXECUTION QUALITY & SLIPPAGE ATTRIBUTION */}
        {ledgerTab === 'execution' && (
          <div className="space-y-4">
            {/* Execution Quality KPI Strip */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 border-y border-border-subtle py-3">
              <div>
                <span className="block text-[11px] text-text-muted">Avg Realized Slippage</span>
                <span
                  className={`block text-base font-mono font-semibold tabular-nums mt-0.5 ${
                    executionStats.avgSlippageBps <= 2
                      ? 'text-semantic-green'
                      : executionStats.avgSlippageBps <= 8
                        ? 'text-semantic-amber'
                        : 'text-semantic-red'
                  }`}
                >
                  {executionStats.avgSlippageBps >= 0 ? '+' : ''}
                  {executionStats.avgSlippageBps.toFixed(2)} bps
                </span>
                <span className="text-[11px] font-mono text-text-muted tabular-nums">
                  Total {formatUsdt(-executionStats.totalSlippageUsdt, true)} impact
                </span>
              </div>

              <div>
                <span className="block text-[11px] text-text-muted">Maker Fill Rate</span>
                <span className="block text-base font-mono font-semibold tabular-nums text-text-primary mt-0.5">
                  {executionStats.makerFillRatePct.toFixed(1)}%
                </span>
                <span className="text-[11px] font-mono text-text-muted tabular-nums">
                  {executionStats.makerFills} maker · {executionStats.takerFills} taker
                </span>
              </div>

              <div>
                <span className="block text-[11px] text-text-muted">Est. Maker Fee Savings</span>
                <span className="block text-base font-mono font-semibold tabular-nums text-semantic-green mt-0.5">
                  {formatUsdt(executionStats.estimatedFeeSavingsUsdt)}
                </span>
                <span className="text-[11px] text-text-muted">vs 0.055% Bybit Taker</span>
              </div>

              <div>
                <span className="block text-[11px] text-text-muted">Chase & Active Algos</span>
                <span className="block text-base font-mono font-semibold tabular-nums text-text-primary mt-0.5">
                  {executionStats.avgChaseAttempts.toFixed(2)} avg
                </span>
                <span className="text-[11px] font-mono text-text-muted tabular-nums">
                  {executionStats.activeAlgoOrders} live chase / TWAP active
                </span>
              </div>
            </div>

            {/* Per-Symbol Execution Breakdown */}
            {executionStats.bySymbol.length > 0 && (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-border-subtle text-[11px] font-medium text-text-muted">
                      <th className="py-2 pr-2">Symbol</th>
                      <th className="py-2 px-2 text-right">Fills</th>
                      <th className="py-2 px-2 text-right">Maker Rate</th>
                      <th className="py-2 px-2 text-right">Avg Slippage</th>
                      <th className="py-2 px-2 text-right">Slippage Cost</th>
                      <th className="py-2 pl-2 text-right">Avg Chases</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border-subtle/70 text-xs font-mono tabular-nums">
                    {executionStats.bySymbol.map((row) => (
                      <tr key={row.symbol} className="hover:bg-surface-hover/50 transition-colors">
                        <td className="py-2 pr-2 font-sans font-semibold text-text-primary">
                          {row.symbol}
                        </td>
                        <td className="py-2 px-2 text-right text-text-secondary">{row.fills}</td>
                        <td className="py-2 px-2 text-right text-text-secondary">
                          {row.makerFillRatePct.toFixed(1)}%
                        </td>
                        <td
                          className={`py-2 px-2 text-right ${
                            row.avgSlippageBps <= 2
                              ? 'text-semantic-green'
                              : row.avgSlippageBps <= 8
                                ? 'text-semantic-amber'
                                : 'text-semantic-red'
                          }`}
                        >
                          {row.avgSlippageBps >= 0 ? '+' : ''}
                          {row.avgSlippageBps.toFixed(2)} bps
                        </td>
                        <td className="py-2 px-2 text-right text-text-muted">
                          {formatUsdt(-row.totalSlippageUsdt, true)}
                        </td>
                        <td className="py-2 pl-2 text-right text-text-muted">
                          {row.avgChaseAttempts.toFixed(2)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {/* Fill-Level Slippage Attribution Table */}
            {filteredFills.length === 0 ? (
              <EmptyPanelState
                title="No fills recorded for these filters"
                description="Executed fills with decision-time mid-price benchmarks and slippage attribution will appear here."
              />
            ) : (
              <>
                <div className="hidden md:block">
                  <table className="w-full table-fixed text-left border-collapse">
                    <thead>
                      <tr className="border-b border-border-subtle text-[11px] font-medium text-text-muted">
                        <th className="py-2 pr-2 w-[14%]">Filled</th>
                        <th className="py-2 px-2 w-[16%]">Sleeve</th>
                        <th className="py-2 px-2 w-[13%]">Algo</th>
                        <th className="py-2 px-2 w-[13%] text-right">Benchmark</th>
                        <th className="py-2 px-2 w-[13%] text-right">Fill Price</th>
                        <th className="py-2 px-2 w-[13%] text-right">Slippage</th>
                        <th className="py-2 px-2 w-[10%] text-right">Role</th>
                        <th className="py-2 pl-2 w-[8%] text-right">Fee</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border-subtle/70 text-xs">
                      {filteredFills.slice(0, 40).map((fill) => {
                        const slipBps = fill.slippageBps ?? 0;
                        return (
                          <tr key={fill.id} className="hover:bg-surface-hover/50 transition-colors">
                            <td className="py-2.5 pr-2 font-mono text-[11px] text-text-muted truncate">
                              {formatDateTime(fill.filledAt)}
                            </td>
                            <td className="py-2.5 px-2 truncate">
                              <div>
                                <span className="font-semibold text-text-primary">{fill.symbol}</span>
                                <span className="text-text-muted ml-1.5 text-[11px]">
                                  {fill.side} · {fill.sleeveId.includes('KELTNER') ? 'KLT' : 'ST'}
                                </span>
                              </div>
                              {isConsolidated && fill.accountName && (
                                <div className="text-[10px] text-text-muted truncate">{fill.accountName}</div>
                              )}
                            </td>
                            <td className="py-2.5 px-2 font-mono text-[11px] text-text-secondary truncate">
                              {formatOrderAlgo(fill.algoType, fill.chaseAttempts)}
                            </td>
                            <td className="py-2.5 px-2 text-right font-mono tabular-nums text-text-muted truncate">
                              {formatPrice(fill.symbol, fill.benchmarkPrice)}
                            </td>
                            <td className="py-2.5 px-2 text-right font-mono tabular-nums text-text-primary truncate">
                              {formatPrice(fill.symbol, fill.fillPrice)}
                            </td>
                            <td
                              className={`py-2.5 px-2 text-right font-mono tabular-nums ${
                                slipBps <= 1
                                  ? 'text-semantic-green'
                                  : slipBps <= 8
                                    ? 'text-semantic-amber'
                                    : 'text-semantic-red'
                              }`}
                            >
                              {fill.slippageBps !== null
                                ? `${slipBps >= 0 ? '+' : ''}${slipBps.toFixed(1)} bps`
                                : '—'}
                            </td>
                            <td className="py-2.5 px-2 text-right font-mono text-[11px]">
                              <span
                                className={
                                  fill.isMaker ? 'text-semantic-green' : 'text-text-muted'
                                }
                              >
                                {fill.isMaker ? 'Maker' : 'Taker'}
                              </span>
                            </td>
                            <td className="py-2.5 pl-2 text-right font-mono tabular-nums text-text-muted">
                              ${fill.feeUsdt.toFixed(2)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                <div className="md:hidden space-y-2.5">
                  {filteredFills.slice(0, 20).map((fill) => {
                    const slipBps = fill.slippageBps ?? 0;
                    return (
                      <div
                        key={fill.id}
                        className="rounded-lg border border-border-subtle bg-surface p-3 space-y-1.5 text-xs"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-text-primary">
                            {fill.symbol} · {fill.side}
                          </span>
                          <span
                            className={`font-mono font-semibold tabular-nums ${
                              slipBps <= 1 ? 'text-semantic-green' : 'text-semantic-amber'
                            }`}
                          >
                            {fill.slippageBps !== null
                              ? `${slipBps >= 0 ? '+' : ''}${slipBps.toFixed(1)} bps`
                              : '—'}
                          </span>
                        </div>
                        <div className="flex items-center justify-between font-mono tabular-nums text-text-secondary">
                          <span>
                            {formatPrice(fill.symbol, fill.benchmarkPrice)} →{' '}
                            {formatPrice(fill.symbol, fill.fillPrice)}
                          </span>
                          <span>{fill.isMaker ? 'Maker' : 'Taker'}</span>
                        </div>
                        <div className="flex items-center justify-between text-[11px] text-text-muted">
                          <span>{formatOrderAlgo(fill.algoType, fill.chaseAttempts)}</span>
                          <span>
                            Fee ${fill.feeUsdt.toFixed(2)} · {formatDateTime(fill.filledAt)}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        )}

        {/* TAB 3: FUNDING FEES */}
        {ledgerTab === 'funding' && (
          filteredFunding.length === 0 ? (
            <EmptyPanelState
              title="No perpetual funding settlements yet"
              description="8-hour Bybit funding payments and credits (execType: Funding) will be tracked and split proportionally across open sleeves here."
            />
          ) : (
            <>
              <div className="hidden md:block">
                <table className="w-full table-fixed text-left border-collapse">
                  <thead>
                    <tr className="border-b border-border-subtle text-[11px] font-medium text-text-muted">
                      <th className="py-2 pr-2 w-[16%]">Settled</th>
                      <th className="py-2 px-2 w-[14%]">Symbol</th>
                      <th className="py-2 px-2 w-[14%] text-right">Net Qty</th>
                      <th className="py-2 px-2 w-[12%] text-right">Rate (8h)</th>
                      <th className="py-2 px-2 w-[16%] text-right">Funding USDT</th>
                      <th className="py-2 pl-2 w-[28%] text-right">Sleeve Allocation</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border-subtle/70 text-xs">
                    {filteredFunding.slice(0, 50).map((f) => (
                      <tr key={f.id} className="hover:bg-surface-hover/50 transition-colors">
                        <td className="py-2.5 pr-2 font-mono text-[11px] text-text-muted truncate">
                          {formatDateTime(f.timestamp)}
                        </td>
                        <td className="py-2.5 px-2 font-semibold text-text-primary truncate">
                          <div>
                            {f.symbol}{' '}
                            <span className="font-mono text-[11px] font-normal text-text-muted">
                              {f.side}
                            </span>
                          </div>
                          {isConsolidated && f.accountName && (
                            <div className="text-[10px] font-normal text-text-muted truncate">{f.accountName}</div>
                          )}
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono tabular-nums text-text-secondary">
                          {f.positionQty}
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono tabular-nums text-text-muted">
                          {(f.fundingRate * 100).toFixed(4)}%
                        </td>
                        <td
                          className={`py-2.5 px-2 text-right font-mono font-semibold tabular-nums ${
                            f.feeUsdt >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                          }`}
                        >
                          {formatUsdt(f.feeUsdt, true)}
                        </td>
                        <td className="py-2.5 pl-2 text-right font-mono text-[11px] text-text-muted truncate">
                          {f.allocatedSleeves
                            .map((a) => `${a.sleeveId.split('_')[1]}: ${formatUsdt(a.feeUsdt, true)}`)
                            .join(' · ')}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="md:hidden space-y-2.5">
                {filteredFunding.slice(0, 25).map((f) => (
                  <div
                    key={f.id}
                    className="rounded-lg border border-border-subtle bg-surface p-3 space-y-1.5 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-text-primary">
                        {f.symbol} · {f.side} ({f.positionQty})
                      </span>
                      <span
                        className={`font-mono font-semibold tabular-nums ${
                          f.feeUsdt >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                        }`}
                      >
                        {formatUsdt(f.feeUsdt, true)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-[11px] text-text-muted font-mono">
                      <span>{formatDateTime(f.timestamp)}</span>
                      <span>Rate {(f.fundingRate * 100).toFixed(4)}%</span>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )
        )}
      </section>
    </div>
  );
};
