import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AreaSeries,
  ColorType,
  createChart,
  type IChartApi,
  type UTCTimestamp,
} from 'lightweight-charts';
import { CheckCircle2, Plus, RefreshCw, XCircle } from 'lucide-react';
import type {
  AuthStatus,
  DashboardState,
  ManualOrderInput,
  NetExposureStatus,
  PortfolioRefreshResponse,
  Position,
  StrategyActionRecord,
  UpdatePositionStopsInput,
} from '../../shared/schemas/trading';
import type { MutationResult } from '../hooks/useTradingSocket';
import {
  formatCountdown,
  formatPct,
  formatPrice,
  formatUsdt,
  getChartPalette,
} from '../utils/format';
import { getModeTextClass } from '../utils/modeStyles';
import { EditStopsModal } from './EditStopsModal';
import { ManualOrderModal } from './ManualOrderModal';
import { OverviewStrategyActivityPanel } from './OverviewStrategyActivityPanel';
import { PartialCloseModal } from './PartialCloseModal';
import { RebalancePreviewPanel } from './RebalancePreviewPanel';
import { EmptyPanelState } from './StateViews';
import type { UtaPortfolioStateResponse } from '../../shared/schemas/utaPortfolioSpec';
import type { NavTabId } from './LayoutShell';

interface OverviewViewProps {
  state: DashboardState;
  onClosePosition: (sleeveId: string, accountId?: string) => Promise<void>;
  onPartialClosePosition: (
    sleeveId: string,
    closePct: number,
    accountId?: string
  ) => Promise<{ ok: boolean; error?: string }>;
  onPlaceManualOrder: (
    input: ManualOrderInput,
    accountId?: string
  ) => Promise<{ ok: boolean; error?: string }>;
  onUpdatePositionStops: (
    sleeveId: string,
    input: UpdatePositionStopsInput,
    accountId?: string
  ) => Promise<{ ok: boolean; error?: string }>;
  onSync: (accountId?: string) => Promise<{ ok: boolean; error?: string }>;
  onRefreshPortfolio?: (
    accountId?: string
  ) => Promise<MutationResult<PortfolioRefreshResponse>>;
  refreshingPortfolio?: boolean;
  onSelectAccount: (accountId: string) => void;
  onNavigateTab: (tab: NavTabId) => void;
  latestStrategyAction?: StrategyActionRecord | null;
  onTriggerScanSnapshot?: (
    accountId?: string
  ) => Promise<{
    ok: boolean;
    error?: string;
    data?: {
      ok: boolean;
      count?: number;
      actions?: StrategyActionRecord[];
      action: StrategyActionRecord | null;
    };
  }>;
  onOpenFullHistory?: (engine: 'single' | 'portfolio') => void;
  authStatus?: AuthStatus;
  onAuthorizedGet?: <T = unknown>(
    url: string
  ) => Promise<{ ok: boolean; error?: string; needsAuth?: boolean; data?: T }>;
}

function formatExposureStatusLabel(status: NetExposureStatus): { label: string; className: string } {
  switch (status) {
    case 'SYNCED':
      return { label: 'Synced', className: 'text-semantic-green' };
    case 'PAPER_VIRTUAL':
      return { label: 'Paper Virtual', className: 'text-accent-primary' };
    case 'DRIFT_DETECTED':
      return { label: 'Drift Detected', className: 'text-semantic-red' };
    case 'MISSING_STOP':
      return { label: 'Missing Stop', className: 'text-semantic-amber' };
  }
}

function computeSlTpProgress(pos: Position): { pct: number; targetLabel: string } {
  const upperTarget = pos.takeProfit ?? pos.trailingStopPrice ?? pos.entryPrice;
  const low = Math.min(pos.stopLoss, upperTarget);
  const high = Math.max(pos.stopLoss, upperTarget);
  const span = high - low;
  if (span <= 0) return { pct: 50, targetLabel: pos.takeProfit ? 'TP' : 'Trail' };
  const raw =
    pos.side === 'LONG'
      ? ((pos.markPrice - pos.stopLoss) / span) * 100
      : ((pos.stopLoss - pos.markPrice) / span) * 100;
  return {
    pct: Math.max(2, Math.min(98, raw)),
    targetLabel: pos.takeProfit ? 'TP' : 'Trail',
  };
}

export const OverviewView: React.FC<OverviewViewProps> = ({
  state,
  onClosePosition,
  onPartialClosePosition,
  onPlaceManualOrder,
  onUpdatePositionStops,
  onSync,
  onRefreshPortfolio,
  refreshingPortfolio = false,
  onSelectAccount,
  onNavigateTab,
  latestStrategyAction = null,
  onTriggerScanSnapshot,
  onOpenFullHistory,
  authStatus,
  onAuthorizedGet,
}) => {
  const {
    kpis,
    wallet,
    positions,
    sleeves,
    netExposures,
    equityHistory,
    config,
    accounts,
    isConsolidated,
    selectedAccountId,
    selectedAccountName,
  } = state;
  const chartContainerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [closingId, setClosingId] = useState<string | null>(null);
  const [editingPosition, setEditingPosition] = useState<Position | null>(null);
  const [partialPosition, setPartialPosition] = useState<Position | null>(null);
  const [manualOrderOpen, setManualOrderOpen] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [refreshStatus, setRefreshStatus] = useState<{ ok: boolean; message: string } | null>(null);
  const [utaState, setUtaState] = useState<UtaPortfolioStateResponse | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      if (onAuthorizedGet) {
        const res = await onAuthorizedGet<UtaPortfolioStateResponse>('/api/uta-portfolio/state');
        if (!cancelled && res.ok && res.data) {
          setUtaState(res.data);
        }
        return;
      }
      try {
        const res = await fetch('/api/uta-portfolio/state');
        if (!res.ok) return;
        const data = (await res.json()) as UtaPortfolioStateResponse;
        if (!cancelled) setUtaState(data);
      } catch {
        // Ignore when UTA state endpoint is unavailable or auth-gated
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [onAuthorizedGet]);

  const getUtaBindingForAccount = (accountId: string) => {
    if (!utaState) return null;
    const normalized = accountId.trim().toLowerCase();
    const sub = utaState.spec.subaccount;
    const matchesLinked =
      sub.linkedApexAccountId && sub.linkedApexAccountId.trim().toLowerCase() === normalized;
    const matchesDedicated =
      sub.dedicatedSubaccountId && sub.dedicatedSubaccountId.trim().toLowerCase() === normalized;
    if (!matchesLinked && !matchesDedicated) return null;
    const enabledCount = Object.values(utaState.spec.sleeves).filter((s) => s.enabled).length;
    return {
      slug: utaState.spec.strategySlug,
      mode: utaState.spec.mode,
      active: utaState.runtime.active,
      enabledCount,
      grossTarget: utaState.computedGrossTarget,
    };
  };

  const boundUtaSummary = useMemo(
    () => (isConsolidated ? null : getUtaBindingForAccount(selectedAccountId)),
    [utaState, isConsolidated, selectedAccountId]
  );

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const equityData = useMemo(() => {
    const dedup = new Map<number, number>();
    for (const pt of equityHistory) {
      const sec = Math.floor(pt.timestamp / 1000);
      dedup.set(sec, pt.totalEquity);
    }
    return Array.from(dedup.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([time, value]) => ({ time: time as UTCTimestamp, value }));
  }, [equityHistory]);

  useEffect(() => {
    const el = chartContainerRef.current;
    if (!el) return;

    const { surfaceElevated, borderSubtle, textMuted, accentPrimary } = getChartPalette();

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
      rightPriceScale: {
        borderColor: borderSubtle,
      },
      timeScale: {
        borderColor: borderSubtle,
        timeVisible: true,
        secondsVisible: false,
      },
      crosshair: {
        vertLine: { color: accentPrimary, width: 1, style: 2 },
        horzLine: { color: accentPrimary, width: 1, style: 2 },
      },
      autoSize: true,
    });

    const area = chart.addSeries(AreaSeries, {
      lineColor: accentPrimary,
      topColor: 'rgba(59, 130, 246, 0.28)',
      bottomColor: 'rgba(59, 130, 246, 0.02)',
      lineWidth: 2,
      priceFormat: { type: 'price', precision: 2, minMove: 0.01 },
    });

    if (equityData.length > 0) {
      area.setData(equityData);
      chart.timeScale().fitContent();
    }

    const observer = new ResizeObserver(() => {
      chart.timeScale().fitContent();
    });
    observer.observe(el);

    chartRef.current = chart;
    return () => {
      observer.disconnect();
      chart.remove();
      chartRef.current = null;
    };
  }, [equityData]);

  const handleClose = async (sleeveId: string, accountId?: string) => {
    const key = `${accountId ?? ''}:${sleeveId}`;
    setClosingId(key);
    try {
      await onClosePosition(sleeveId, accountId);
    } finally {
      setClosingId(null);
    }
  };

  const handleSyncClick = async () => {
    setSyncing(true);
    try {
      await onSync();
    } finally {
      setSyncing(false);
    }
  };

  const handleRefreshPortfolioClick = async () => {
    if (!onRefreshPortfolio) return;
    setRefreshStatus(null);
    const res = await onRefreshPortfolio(selectedAccountId);
    if (res.ok && res.data) {
      setRefreshStatus({
        ok: res.data.ok,
        message: res.data.message,
      });
    } else if (!res.needsAuth) {
      setRefreshStatus({
        ok: false,
        message: res.error ?? 'Failed to pull latest portfolio from Bybit',
      });
    }
  };

  const walletUpdatedLabel = wallet.updatedAt
    ? new Date(wallet.updatedAt).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      })
    : '—';

  const enabledSleevesCount = sleeves.filter((s) => s.enabled).length;
  const hasDriftOrMissingStop = netExposures.some(
    (e) => e.status === 'DRIFT_DETECTED' || e.status === 'MISSING_STOP'
  );

  return (
    <div className="space-y-5">
      {/* Portfolio Sync Header Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs">
            <span className="font-semibold text-text-primary truncate">{selectedAccountName}</span>
            <span className="font-mono text-[11px] text-text-muted">
              {wallet.source === 'BYBIT_UNIFIED' ? 'Bybit Unified Trading Account' : 'Paper Ledger'}
            </span>
            <span className="font-mono text-[11px] text-text-muted tabular-nums">
              · Updated {walletUpdatedLabel}
            </span>
          </div>
          {refreshStatus && (
            <div
              role="status"
              data-testid="overview-refresh-status"
              className={`mt-1 inline-flex items-center gap-1.5 text-[11px] ${
                refreshStatus.ok ? 'text-semantic-green' : 'text-semantic-red'
              }`}
            >
              {refreshStatus.ok ? (
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              ) : (
                <XCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              )}
              <span>{refreshStatus.message}</span>
            </div>
          )}
        </div>

        {onRefreshPortfolio && (
          <button
            type="button"
            disabled={refreshingPortfolio}
            onClick={() => void handleRefreshPortfolioClick()}
            data-testid="overview-refresh-portfolio-btn"
            className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface-elevated px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-surface-hover disabled:opacity-50 transition-colors whitespace-nowrap min-h-[38px] sm:shrink-0"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${refreshingPortfolio ? 'animate-spin text-accent-primary' : ''}`}
              aria-hidden="true"
            />
            <span>
              {refreshingPortfolio
                ? 'Pulling Bybit Portfolio...'
                : isConsolidated
                  ? 'Refresh All Portfolios'
                  : 'Refresh Portfolio'}
            </span>
          </button>
        )}
      </div>

      {/* KPI Strip */}
      <section aria-label="Portfolio performance summary">
        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
          <div className="rounded-lg border border-border-subtle bg-surface-elevated p-3.5">
            <p className="text-xs text-text-muted">Total Equity</p>
            <p className="mt-1.5 font-mono text-lg font-semibold text-text-primary tabular-nums truncate">
              {formatUsdt(kpis.totalEquity)}
            </p>
            <p className="mt-0.5 text-[11px] text-text-muted font-mono tabular-nums truncate">
              {wallet.source === 'BYBIT_UNIFIED'
                ? `UTA Avail ${formatUsdt(wallet.availableBalanceUsdt)}`
                : `Base ${formatUsdt(kpis.startingEquity)}`}
            </p>
          </div>

          <div className="rounded-lg border border-border-subtle bg-surface-elevated p-3.5">
            <p className="text-xs text-text-muted">Daily PnL</p>
            <p
              className={`mt-1.5 font-mono text-lg font-semibold tabular-nums truncate ${
                kpis.dailyPnl >= 0 ? 'text-semantic-green' : 'text-semantic-red'
              }`}
            >
              {formatUsdt(kpis.dailyPnl, true)}
            </p>
            <p
              className={`mt-0.5 text-[11px] font-mono tabular-nums ${
                kpis.dailyPnlPct >= 0 ? 'text-semantic-green' : 'text-semantic-red'
              }`}
            >
              {formatPct(kpis.dailyPnlPct)} today
            </p>
          </div>

          <div className="rounded-lg border border-border-subtle bg-surface-elevated p-3.5">
            <p className="text-xs text-text-muted">Unrealized PnL</p>
            <p
              className={`mt-1.5 font-mono text-lg font-semibold tabular-nums truncate ${
                kpis.unrealizedPnl >= 0 ? 'text-semantic-green' : 'text-semantic-red'
              }`}
            >
              {formatUsdt(kpis.unrealizedPnl, true)}
            </p>
            <p className="mt-0.5 text-[11px] text-text-muted font-mono tabular-nums truncate">
              {positions.length} open · Fund {formatUsdt(kpis.cumulativeFundingUsdt, true)}
            </p>
          </div>

          <div className="rounded-lg border border-border-subtle bg-surface-elevated p-3.5">
            <p className="text-xs text-text-muted">Gross Leverage</p>
            <p
              className={`mt-1.5 font-mono text-lg font-semibold tabular-nums ${
                kpis.activeGrossLeverage >= config.maxGrossLeverageCap * 0.85
                  ? 'text-semantic-amber'
                  : 'text-text-primary'
              }`}
            >
              {kpis.activeGrossLeverage.toFixed(2)}x
            </p>
            <p className="mt-0.5 text-[11px] text-text-muted font-mono tabular-nums">
              Cap {config.maxGrossLeverageCap}x · Isolated
            </p>
          </div>

          <div className="rounded-lg border border-border-subtle bg-surface-elevated p-3.5">
            <p className="text-xs text-text-muted">Win Rate</p>
            <p className="mt-1.5 font-mono text-lg font-semibold text-text-primary tabular-nums">
              {kpis.winRatePct.toFixed(1)}%
            </p>
            <p className="mt-0.5 text-[11px] text-text-muted font-mono tabular-nums">
              PF {kpis.profitFactor.toFixed(2)} · {kpis.totalTrades} trades
            </p>
          </div>

          <div className="rounded-lg border border-border-subtle bg-surface-elevated p-3.5">
            <p className="text-xs text-text-muted">Next 4H Candle</p>
            <p className="mt-1.5 font-mono text-lg font-semibold text-accent-primary tabular-nums">
              {formatCountdown(kpis.nextCandleCloseMs, nowMs)}
            </p>
            <p className="mt-0.5 text-[11px] text-text-muted">
              {enabledSleevesCount}/{sleeves.length} sleeves active
            </p>
          </div>
        </div>
      </section>

      {/* Spot BTC Collateral & Unified Margin Health Strip (shown when collateral telemetry is present) */}
      {(wallet.btcSpotQty !== undefined ||
        wallet.usdtBorrowBalance !== undefined ||
        wallet.collateralValueRatio !== undefined) && (
        <section
          aria-label="Spot BTC collateral and USDT borrow telemetry"
          data-testid="spot-collateral-strip"
          className="rounded-lg border border-border-subtle bg-surface-elevated p-3.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
            <h2 className="text-xs font-semibold uppercase tracking-wide text-text-secondary">
              Spot BTC Collateral &amp; Unified Margin
            </h2>
            <span className="font-mono text-[11px] text-text-muted">
              {wallet.source === 'BYBIT_UNIFIED' ? 'Bybit Unified Account' : 'Paper Collateral Ledger'}
            </span>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3 text-xs">
            <div className="rounded-md border border-border-subtle bg-surface p-2.5">
              <span className="block text-[11px] text-text-muted">Spot BTC Collateral</span>
              <span className="mt-0.5 block font-mono font-semibold text-text-primary tabular-nums">
                {wallet.btcSpotQty !== undefined ? `${wallet.btcSpotQty.toFixed(5)} BTC` : '—'}
              </span>
              <span className="block text-[11px] font-mono text-text-muted tabular-nums">
                {wallet.btcSpotValueUsdt !== undefined ? formatUsdt(wallet.btcSpotValueUsdt) : '—'}
              </span>
            </div>

            <div className="rounded-md border border-border-subtle bg-surface p-2.5">
              <span className="block text-[11px] text-text-muted">Collateral Value Ratio</span>
              <span className="mt-0.5 block font-mono font-semibold text-text-primary tabular-nums">
                {wallet.collateralValueRatio != null
                  ? `${(wallet.collateralValueRatio * 100).toFixed(1)}%`
                  : '—'}
              </span>
              <span className="block text-[11px] text-text-muted">UTA haircut factor</span>
            </div>

            <div className="rounded-md border border-border-subtle bg-surface p-2.5">
              <span className="block text-[11px] text-text-muted">UTA Margin (MMR / IMR)</span>
              <span
                className={`mt-0.5 block font-mono font-semibold tabular-nums ${
                  (wallet.accountMmRatePct ?? 0) >= config.utaMaxMmRatePct
                    ? 'text-semantic-red'
                    : (wallet.accountMmRatePct ?? 0) >= config.utaMaxMmRatePct * 0.75
                      ? 'text-semantic-amber'
                      : 'text-semantic-green'
                }`}
              >
                {wallet.accountMmRatePct != null ? `${wallet.accountMmRatePct.toFixed(1)}%` : '0.0%'}
                <span className="text-text-muted font-normal">
                  {' '}
                  / {wallet.accountImRatePct != null ? `${wallet.accountImRatePct.toFixed(1)}%` : '0.0%'}
                </span>
              </span>
              <span className="block text-[11px] font-mono text-text-muted tabular-nums">
                Guardrail cap {config.utaMaxMmRatePct}% MMR
              </span>
            </div>

            <div className="rounded-md border border-border-subtle bg-surface p-2.5">
              <span className="block text-[11px] text-text-muted">USDT Wallet / Borrow</span>
              <span
                className={`mt-0.5 block font-mono font-semibold tabular-nums ${
                  (wallet.usdtBorrowBalance ?? 0) > 0 ? 'text-semantic-amber' : 'text-semantic-green'
                }`}
              >
                {(wallet.usdtBorrowBalance ?? 0) > 0
                  ? `-${formatUsdt(wallet.usdtBorrowBalance ?? 0)}`
                  : formatUsdt(wallet.usdtWalletBalance ?? 0)}
              </span>
              <span className="block text-[11px] text-text-muted">
                {(wallet.usdtBorrowBalance ?? 0) > 0 ? 'Negative USDT debt' : 'Positive USDT cash'}
              </span>
            </div>

            <div className="col-span-2 md:col-span-1 rounded-md border border-border-subtle bg-surface p-2.5">
              <span className="block text-[11px] text-text-muted">Estimated Borrow APR</span>
              <span
                className={`mt-0.5 block font-mono font-semibold tabular-nums ${
                  (wallet.estimatedBorrowAprPct ?? 0) > 0 ? 'text-semantic-amber' : 'text-text-primary'
                }`}
              >
                {wallet.estimatedBorrowAprPct != null
                  ? `${wallet.estimatedBorrowAprPct.toFixed(2)}%`
                  : '0.00%'}
              </span>
              <span className="block text-[11px] text-text-muted">Auto-cleared on rebalance</span>
            </div>
          </div>
        </section>
      )}

      {/* Bybit Unified Wallet Coin Holdings (pulled live from Bybit V5) */}
      {wallet.coins && wallet.coins.length > 0 && (
        <section
          aria-label="Bybit wallet asset holdings"
          data-testid="bybit-wallet-holdings"
          className="rounded-lg border border-border-subtle bg-surface-elevated p-3.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
            <h2 className="text-xs font-semibold uppercase tracking-wide text-text-secondary">
              Bybit Wallet Holdings
            </h2>
            <span className="font-mono text-[11px] text-text-muted tabular-nums">
              {wallet.coins.length} asset{wallet.coins.length === 1 ? '' : 's'} · Avail{' '}
              {formatUsdt(wallet.availableBalanceUsdt)}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[460px] sm:min-w-0 text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-border-subtle text-[11px] font-medium text-text-muted">
                  <th className="py-1.5 pr-3">Asset</th>
                  <th className="py-1.5 px-2 text-right">Wallet Balance</th>
                  <th className="py-1.5 px-2 text-right">Equity</th>
                  <th className="py-1.5 px-2 text-right">USD Value</th>
                  <th className="py-1.5 px-2 text-right hidden sm:table-cell">Available</th>
                  <th className="py-1.5 pl-2 text-right hidden md:table-cell">Borrow</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle/70 font-mono tabular-nums">
                {wallet.coins.map((holding) => (
                  <tr key={holding.coin} className="hover:bg-surface-hover/50 transition-colors">
                    <td className="py-2 pr-3 font-semibold text-text-primary">
                      <span>{holding.coin}</span>
                      {holding.collateralSwitch && (
                        <span className="ml-1.5 text-[10px] font-normal text-text-muted">
                          Collateral
                        </span>
                      )}
                    </td>
                    <td className="py-2 px-2 text-right text-text-secondary">
                      {holding.walletBalance.toLocaleString('en-US', { maximumFractionDigits: 6 })}
                    </td>
                    <td className="py-2 px-2 text-right text-text-primary">
                      {holding.equity.toLocaleString('en-US', { maximumFractionDigits: 6 })}
                    </td>
                    <td className="py-2 px-2 text-right font-semibold text-text-primary">
                      {formatUsdt(holding.usdValue)}
                    </td>
                    <td className="py-2 px-2 text-right text-text-secondary hidden sm:table-cell">
                      {holding.availableToWithdraw.toLocaleString('en-US', {
                        maximumFractionDigits: 6,
                      })}
                    </td>
                    <td
                      className={`py-2 pl-2 text-right hidden md:table-cell ${
                        holding.borrowAmount > 0 ? 'text-semantic-amber' : 'text-text-muted'
                      }`}
                    >
                      {holding.borrowAmount > 0
                        ? holding.borrowAmount.toLocaleString('en-US', {
                            maximumFractionDigits: 6,
                          })
                        : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Pre-Close 00:00 UTC Rebalance Dry-Run Preview (Single-Strategy / Custom Spec accounts only) */}
      {!boundUtaSummary && (
        <RebalancePreviewPanel
          accountId={state.selectedAccountId}
          isConsolidated={isConsolidated}
          nowMs={nowMs}
        />
      )}

      {/* Equity Curve */}
      <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <div>
            <h2 className="text-sm font-semibold text-text-primary">
              {isConsolidated ? 'Consolidated Equity Curve (USDT)' : `${selectedAccountName} — Equity Curve (USDT)`}
            </h2>
            <p className="text-xs text-text-muted">
              {isConsolidated ? (
                <>
                  Consolidated across {accounts.length} accounts · Max DD:{' '}
                  <span className="font-mono tabular-nums text-text-secondary">-{kpis.maxDrawdownPct.toFixed(2)}%</span>
                </>
              ) : boundUtaSummary ? (
                <>
                  Strategy: <span className="font-mono text-text-primary">{boundUtaSummary.slug}</span> (portfolio.v1 · {boundUtaSummary.mode} · {boundUtaSummary.enabledCount}/7 · {boundUtaSummary.grossTarget.toFixed(2)}x ·{' '}
                  <span className={boundUtaSummary.active ? 'text-semantic-green' : 'text-text-muted'}>
                    {boundUtaSummary.active ? 'ACTIVE' : 'BOUND'}
                  </span>
                  ) · Max DD:{' '}
                  <span className="font-mono tabular-nums text-text-secondary">-{kpis.maxDrawdownPct.toFixed(2)}%</span>
                </>
              ) : (
                <>
                  Preset: {config.preset} · Risk: {config.riskPerTradePct}% / {config.maxLeverage}x max · Max DD:{' '}
                  <span className="font-mono tabular-nums text-text-secondary">-{kpis.maxDrawdownPct.toFixed(2)}%</span>
                </>
              )}
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigateTab('charts')}
            className="text-xs font-medium text-accent-primary hover:underline whitespace-nowrap"
          >
            Inspect Price Charts
          </button>
        </div>

        <div
          ref={chartContainerRef}
          data-testid="overview-equity-chart"
          className="w-full aspect-[16/9] sm:aspect-auto sm:h-[250px]"
        />
      </section>

      {/* Portfolio Breakdown by Account (shown in All Accounts consolidated view) */}
      {isConsolidated && accounts.length > 0 && (
        <section
          aria-label="Portfolio breakdown by account"
          className="rounded-lg border border-border-subtle bg-surface-elevated p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <div>
              <h2 className="text-sm font-semibold text-text-primary">Portfolio by Account</h2>
              <p className="text-xs text-text-muted">
                Independent Bybit accounts running dedicated strategies — select any account to isolate its full portfolio
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigateTab('accounts')}
              className="text-xs font-medium text-accent-primary hover:underline whitespace-nowrap"
            >
              Manage Accounts
            </button>
          </div>

          {/* Desktop Table */}
          <div className="hidden md:block">
            <table className="w-full table-fixed text-left border-collapse">
              <thead>
                <tr className="border-b border-border-subtle text-[11px] font-medium text-text-muted">
                  <th className="py-2 pr-2 w-[21%]">Account</th>
                  <th className="py-2 px-2 w-[20%]">Running Strategy</th>
                  <th className="py-2 px-2 w-[15%] text-right">Equity (Share)</th>
                  <th className="py-2 px-2 w-[13%] text-right">Daily PnL</th>
                  <th className="py-2 px-2 w-[13%] text-right">Unreal. PnL</th>
                  <th className="py-2 px-2 w-[8%] text-right">Open</th>
                  <th className="py-2 pl-2 w-[10%] text-right">Portfolio</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle/70 text-xs">
                {accounts.map((acct) => (
                  <tr key={acct.id} className="hover:bg-surface-hover/50 transition-colors">
                    <td className="py-2.5 pr-2 truncate">
                      <div className="font-semibold text-text-primary truncate">{acct.name}</div>
                      <div className="text-[11px] font-mono text-text-muted truncate">
                        <span className={getModeTextClass(acct.mode)}>
                          {acct.mode}
                        </span>
                        {' · '}
                        {acct.botPaused ? (
                          <span className="text-semantic-amber">Paused</span>
                        ) : (
                          <span>Active</span>
                        )}
                      </div>
                    </td>
                    <td className="py-2.5 px-2 truncate">
                      {(() => {
                        const uta = getUtaBindingForAccount(acct.id);
                        if (uta) {
                          return (
                            <>
                              <div className="flex items-center gap-1.5 truncate">
                                <span className="font-mono text-text-primary truncate">{uta.slug}</span>
                                <span
                                  className={`rounded px-1 py-0.5 font-mono text-[9px] font-semibold shrink-0 ${
                                    uta.active
                                      ? 'bg-semantic-green-muted/40 text-semantic-green'
                                      : 'bg-surface text-text-muted'
                                  }`}
                                >
                                  {uta.active ? 'ACTIVE' : 'BOUND'}
                                </span>
                              </div>
                              <div className="text-[11px] text-text-muted font-mono truncate">
                                portfolio.v1 · {uta.mode} · {uta.enabledCount}/7
                                {!acct.botPaused ? (
                                  <span className="text-semantic-amber"> · + {acct.preset}</span>
                                ) : null}
                              </div>
                            </>
                          );
                        }
                        return (
                          <>
                            <div className="font-mono text-text-primary truncate">{acct.preset}</div>
                            <div className="text-[11px] text-text-muted truncate">
                              {acct.riskProfile} · {acct.orderMode.replace(/_/g, ' ')}
                            </div>
                          </>
                        );
                      })()}
                    </td>
                    <td className="py-2.5 px-2 text-right font-mono tabular-nums truncate">
                      <div className="font-semibold text-text-primary">{formatUsdt(acct.totalEquity)}</div>
                      <div className="text-[11px] text-text-muted">{acct.equitySharePct.toFixed(1)}%</div>
                    </td>
                    <td className="py-2.5 px-2 text-right font-mono tabular-nums truncate">
                      <div
                        className={
                          acct.dailyPnl >= 0 ? 'text-semantic-green font-medium' : 'text-semantic-red font-medium'
                        }
                      >
                        {formatUsdt(acct.dailyPnl, true)}
                      </div>
                      <div className="text-[11px] text-text-muted">{formatPct(acct.dailyPnlPct)}</div>
                    </td>
                    <td
                      className={`py-2.5 px-2 text-right font-mono tabular-nums truncate ${
                        acct.unrealizedPnl >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                      }`}
                    >
                      {formatUsdt(acct.unrealizedPnl, true)}
                    </td>
                    <td className="py-2.5 px-2 text-right font-mono tabular-nums text-text-secondary">
                      {acct.openPositionCount}
                    </td>
                    <td className="py-2.5 pl-2 text-right">
                      <button
                        type="button"
                        onClick={() => onSelectAccount(acct.id)}
                        className="rounded border border-border-strong px-2.5 py-1 text-[11px] font-medium text-text-secondary hover:border-accent-primary hover:text-text-primary transition-colors whitespace-nowrap"
                      >
                        Inspect
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Mobile Stacked Cards */}
          <div className="md:hidden space-y-2.5">
            {accounts.map((acct) => (
              <div
                key={acct.id}
                className="rounded-lg border border-border-subtle bg-surface p-3 space-y-2 text-xs"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-semibold text-text-primary truncate">{acct.name}</div>
                    <div className="text-[11px] font-mono text-text-muted">
                      <span className={getModeTextClass(acct.mode)}>{acct.mode}</span> ·{' '}
                      {(() => {
                        const uta = getUtaBindingForAccount(acct.id);
                        if (uta) {
                          return `${uta.slug} (${uta.active ? 'ACTIVE' : 'BOUND'})${!acct.botPaused ? ` + ${acct.preset}` : ''}`;
                        }
                        return `${acct.preset} · ${acct.botPaused ? 'Paused' : 'Active'}`;
                      })()}
                    </div>
                  </div>
                  <div className="text-right font-mono tabular-nums shrink-0">
                    <div className="font-semibold text-text-primary">{formatUsdt(acct.totalEquity)}</div>
                    <div className="text-[11px] text-text-muted">{acct.equitySharePct.toFixed(1)}%</div>
                  </div>
                </div>
                <div className="flex items-center justify-between pt-1.5 border-t border-border-subtle/70">
                  <div className="font-mono tabular-nums text-[11px]">
                    <span className="text-text-muted">Daily </span>
                    <span className={acct.dailyPnl >= 0 ? 'text-semantic-green' : 'text-semantic-red'}>
                      {formatUsdt(acct.dailyPnl, true)}
                    </span>
                    <span className="text-text-muted"> · {acct.openPositionCount} open</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => onSelectAccount(acct.id)}
                    className="rounded border border-border-strong px-3 py-1.5 text-xs font-medium text-text-primary hover:border-accent-primary min-h-[40px]"
                  >
                    View Portfolio
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Recent Strategy Activity (Account · Strategy · Action Performed) */}
      <OverviewStrategyActivityPanel
        selectedAccountId={selectedAccountId}
        targetAccountId={isConsolidated ? (accounts[0]?.id ?? 'default') : selectedAccountId}
        isConsolidated={isConsolidated}
        latestStrategyAction={latestStrategyAction}
        authStatus={authStatus}
        onAuthorizedGet={onAuthorizedGet}
        onTriggerScanSnapshot={onTriggerScanSnapshot}
        onOpenFullHistory={(engine) => {
          if (onOpenFullHistory) {
            onOpenFullHistory(engine);
          } else {
            onNavigateTab('sleeves');
          }
        }}
      />

      {/* Live Positions — Desktop Compact Table + Mobile Stacked Cards */}
      <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <div>
            <h2 className="text-sm font-semibold text-text-primary">Live Positions</h2>
            <p className="text-xs text-text-muted">
              Isolated margin virtual sleeves with exchange-native SL/TP protection
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <span className="text-xs font-mono tabular-nums text-text-muted whitespace-nowrap">
              {positions.length} active
            </span>
            <button
              type="button"
              onClick={() => setManualOrderOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-medium text-text-primary hover:border-accent-primary hover:bg-surface-hover transition-colors min-h-[34px]"
            >
              <Plus className="h-3.5 w-3.5 text-accent-primary" />
              Quick Trade
            </button>
          </div>
        </div>

        {positions.length === 0 ? (
          <EmptyPanelState
            title="No open positions"
            description={
              config.botPaused
                ? 'All sleeves are paused. Resume sleeves in Risk & Logs or Sleeves & Strategy to trade the next confirmed candle close.'
                : 'Sleeves are monitoring confirmed 4H/12H closes for Keltner breakouts and Supertrend + EMA200 entries.'
            }
            actionLabel="Manage Sleeves"
            onAction={() => onNavigateTab('sleeves')}
          />
        ) : (
          <>
            {/* Desktop table (scrolls cleanly on tablet widths, zero scroll at 1280px+) */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full min-w-[920px] xl:min-w-0 table-fixed text-left border-collapse">
                <thead>
                  <tr className="border-b border-border-subtle text-[11px] font-medium text-text-muted">
                    <th className="py-2 pr-2 w-[14%]">Sleeve</th>
                    <th className="py-2 px-2 w-[7%]">Side</th>
                    <th className="py-2 px-2 w-[8%] text-right">Size</th>
                    <th className="py-2 px-2 w-[10%] text-right">Entry</th>
                    <th className="py-2 px-2 w-[10%] text-right">Mark</th>
                    <th className="py-2 px-2 w-[17%] text-right">SL / TP</th>
                    <th className="py-2 px-2 w-[6%] text-right">Lev</th>
                    <th className="py-2 px-2 w-[11%] text-right">Unreal. PnL</th>
                    <th className="py-2 pl-2 w-[17%] text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-subtle/70 text-xs">
                  {positions.map((pos) => {
                    const closeKey = `${pos.accountId ?? ''}:${pos.sleeveId}`;
                    return (
                    <tr key={`${pos.accountId ?? 'def'}:${pos.id}`} className="hover:bg-surface-hover/50 transition-colors">
                      <td className="py-2.5 pr-2 truncate">
                        <div className="font-semibold text-text-primary truncate">{pos.symbol}</div>
                        <div className="text-[11px] text-text-muted truncate">
                          {pos.engine === 'KELTNER_BREAKOUT'
                            ? 'Keltner L/S'
                            : pos.engine === 'CUSTOM_SPEC'
                              ? 'Custom Spec'
                              : pos.engine === 'DONCHIAN_SUPERTREND'
                                ? 'D34/ST3.4'
                                : pos.engine === 'EXCHANGE_SYNC'
                                  ? 'Bybit Sync'
                                  : 'Supertrend'}
                          {isConsolidated && pos.accountName ? ` · ${pos.accountName}` : ''}
                        </div>
                      </td>
                      <td className="py-2.5 px-2 whitespace-nowrap">
                        <span
                          className={`inline-block rounded px-1.5 py-0.5 text-[11px] font-semibold font-mono ${
                            pos.side === 'LONG'
                              ? 'bg-semantic-green-muted text-semantic-green'
                              : 'bg-semantic-red-muted text-semantic-red'
                          }`}
                        >
                          {pos.side}
                        </span>
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums text-text-secondary truncate">
                        {pos.qty}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums text-text-secondary truncate">
                        {formatPrice(pos.symbol, pos.entryPrice)}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums text-text-primary truncate">
                        {formatPrice(pos.symbol, pos.markPrice)}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums truncate">
                        <span className="text-semantic-red">
                          {pos.stopLoss > 0 ? formatPrice(pos.symbol, pos.stopLoss) : '—'}
                        </span>
                        <span className="text-text-muted mx-1">/</span>
                        <span className="text-semantic-green">
                          {pos.takeProfit
                            ? formatPrice(pos.symbol, pos.takeProfit)
                            : `T ${formatPrice(pos.symbol, pos.trailingStopPrice)}`}
                        </span>
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums text-text-secondary">
                        {pos.leverage.toFixed(1)}x
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums truncate">
                        <div
                          className={
                            pos.unrealizedPnl >= 0 ? 'text-semantic-green font-medium' : 'text-semantic-red font-medium'
                          }
                        >
                          {formatUsdt(pos.unrealizedPnl, true)}
                        </div>
                        <div className="text-[11px] text-text-muted">
                          {formatPct(pos.unrealizedPnlPct)}
                        </div>
                      </td>
                      <td className="py-2.5 pl-2 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => setEditingPosition(pos)}
                            aria-label={`Edit stops for ${pos.symbol} ${pos.engine}`}
                            className="rounded border border-border-strong px-2 py-1 text-[11px] font-medium text-text-secondary hover:border-accent-primary hover:text-text-primary transition-colors"
                          >
                            SL/TP
                          </button>
                          <button
                            type="button"
                            onClick={() => setPartialPosition(pos)}
                            aria-label={`Partial close ${pos.symbol} ${pos.engine}`}
                            className="rounded border border-border-strong px-2 py-1 text-[11px] font-medium text-text-secondary hover:border-semantic-amber hover:text-semantic-amber transition-colors"
                          >
                            Trim
                          </button>
                          <button
                            type="button"
                            disabled={closingId === closeKey}
                            onClick={() => handleClose(pos.sleeveId, pos.accountId)}
                            aria-label={`Close ${pos.symbol} ${pos.engine} position`}
                            className="rounded border border-border-strong px-2 py-1 text-[11px] font-medium text-text-secondary hover:border-semantic-red hover:text-semantic-red transition-colors disabled:opacity-40"
                          >
                            {closingId === closeKey ? '...' : 'Close'}
                          </button>
                        </div>
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Mobile stacked cards (< md) */}
            <div className="md:hidden space-y-3">
              {positions.map((pos) => {
                const { pct, targetLabel } = computeSlTpProgress(pos);
                const closeKey = `${pos.accountId ?? ''}:${pos.sleeveId}`;
                return (
                  <div
                    key={`${pos.accountId ?? 'def'}:${pos.id}`}
                    className="rounded-lg border border-border-subtle bg-surface p-3.5 space-y-3"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-sm font-semibold text-text-primary">{pos.symbol}</span>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[11px] font-semibold font-mono ${
                            pos.side === 'LONG'
                              ? 'bg-semantic-green-muted text-semantic-green'
                              : 'bg-semantic-red-muted text-semantic-red'
                          }`}
                        >
                          {pos.side}
                        </span>
                        <span className="text-xs font-mono tabular-nums text-text-muted">
                          {pos.leverage.toFixed(1)}x
                        </span>
                      </div>
                      <div className="text-right font-mono tabular-nums">
                        <div
                          className={`text-sm font-semibold ${
                            pos.unrealizedPnl >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                          }`}
                        >
                          {formatUsdt(pos.unrealizedPnl, true)}
                        </div>
                        <div className="text-[11px] text-text-muted">
                          {formatPct(pos.unrealizedPnlPct)}
                        </div>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-2 text-xs">
                      <div>
                        <span className="text-text-muted">Entry </span>
                        <span className="font-mono tabular-nums text-text-secondary">
                          {formatPrice(pos.symbol, pos.entryPrice)}
                        </span>
                      </div>
                      <div className="text-right">
                        <span className="text-text-muted">Mark </span>
                        <span className="font-mono tabular-nums text-text-primary">
                          {formatPrice(pos.symbol, pos.markPrice)}
                        </span>
                      </div>
                    </div>

                    {/* SL -> TP progress bar */}
                    <div className="space-y-1">
                      <div className="flex items-center justify-between text-[11px] font-mono tabular-nums">
                        <span className="text-semantic-red">
                          SL {formatPrice(pos.symbol, pos.stopLoss)}
                        </span>
                        <span className="text-semantic-green">
                          {targetLabel}{' '}
                          {formatPrice(pos.symbol, pos.takeProfit ?? pos.trailingStopPrice)}
                        </span>
                      </div>
                      <div className="h-1.5 w-full rounded-full bg-surface-hover overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all ${
                            pos.unrealizedPnl >= 0 ? 'bg-semantic-green' : 'bg-semantic-red'
                          }`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </div>

                    <div className="space-y-2 pt-2 border-t border-border-subtle/70">
                      <span className="block text-[11px] text-text-muted truncate">
                        {isConsolidated && pos.accountName ? `${pos.accountName} · ` : ''}
                        {pos.engine === 'KELTNER_BREAKOUT'
                          ? 'Keltner L/S'
                          : pos.engine === 'CUSTOM_SPEC'
                            ? 'Custom Spec'
                            : pos.engine === 'DONCHIAN_SUPERTREND'
                              ? 'D34/ST3.4'
                              : pos.engine === 'EXCHANGE_SYNC'
                                ? 'Bybit Sync'
                                : 'Supertrend'}{' '}
                        · Qty {pos.qty}
                      </span>
                      <div className="grid grid-cols-3 gap-2">
                        <button
                          type="button"
                          onClick={() => setEditingPosition(pos)}
                          aria-label={`Edit stops for ${pos.symbol} ${pos.engine}`}
                          className="rounded-md border border-border-strong bg-surface-elevated px-2.5 py-2 text-xs font-medium text-text-secondary hover:border-accent-primary hover:text-text-primary min-h-[44px]"
                        >
                          SL/TP
                        </button>
                        <button
                          type="button"
                          onClick={() => setPartialPosition(pos)}
                          aria-label={`Partial close ${pos.symbol} ${pos.engine}`}
                          className="rounded-md border border-border-strong bg-surface-elevated px-2.5 py-2 text-xs font-medium text-text-secondary hover:border-semantic-amber hover:text-semantic-amber min-h-[44px]"
                        >
                          Trim
                        </button>
                        <button
                          type="button"
                          disabled={closingId === closeKey}
                          onClick={() => handleClose(pos.sleeveId, pos.accountId)}
                          className="rounded-md border border-border-strong bg-surface-elevated px-3 py-2 text-xs font-medium text-text-secondary hover:border-semantic-red hover:text-semantic-red disabled:opacity-40 min-h-[44px]"
                        >
                          {closingId === closeKey ? 'Closing...' : 'Close'}
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </section>

      {/* Net Symbol Exposure vs Virtual Sleeves (Partial TP/SL Reconciliation) */}
      <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <div>
            <h2 className="text-sm font-semibold text-text-primary">
              Net Exchange Exposure vs. Virtual Sleeves
            </h2>
            <p className="text-xs text-text-muted">
              Shared-symbol Partial TP/SL protection and live Bybit One-Way net reconciliation
            </p>
          </div>
          <button
            type="button"
            disabled={syncing}
            onClick={handleSyncClick}
            className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 min-h-[36px] ${
              hasDriftOrMissingStop
                ? 'border-semantic-amber/60 bg-semantic-amber-muted text-semantic-amber hover:opacity-90'
                : 'border-border-strong bg-surface text-text-secondary hover:text-text-primary hover:bg-surface-hover'
            }`}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>{syncing ? 'Reconciling...' : 'Reconcile Now'}</span>
          </button>
        </div>

        {/* Desktop Compact Table */}
        <div className="hidden md:block">
          <table className="w-full table-fixed text-left border-collapse">
            <thead>
              <tr className="border-b border-border-subtle text-[11px] font-medium text-text-muted">
                <th className="py-2 pr-2 w-[14%]">Symbol</th>
                <th className="py-2 px-2 w-[24%]">Virtual Sleeves (L / S)</th>
                <th className="py-2 px-2 w-[16%] text-right">Virtual Net</th>
                <th className="py-2 px-2 w-[16%] text-right">Exchange Pos</th>
                <th className="py-2 px-2 w-[14%] text-right">Partial Stops</th>
                <th className="py-2 pl-2 w-[16%] text-right">Reconciliation</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle/70 text-xs">
              {netExposures.map((exp) => {
                const statusMeta = formatExposureStatusLabel(exp.status);
                return (
                  <tr key={exp.symbol} className="hover:bg-surface-hover/50 transition-colors">
                    <td className="py-2.5 pr-2 font-semibold text-text-primary">{exp.symbol}</td>
                    <td className="py-2.5 px-2 font-mono tabular-nums text-text-secondary truncate">
                      <span className="text-semantic-green">L {exp.virtualLongQty}</span>
                      <span className="text-text-muted mx-1.5">/</span>
                      <span className="text-semantic-red">S {exp.virtualShortQty}</span>
                    </td>
                    <td className="py-2.5 px-2 text-right font-mono tabular-nums text-text-primary">
                      {exp.virtualNetSide === 'FLAT'
                        ? 'FLAT'
                        : `${exp.virtualNetSide} ${exp.virtualNetQty}`}
                    </td>
                    <td className="py-2.5 px-2 text-right font-mono tabular-nums text-text-secondary">
                      {exp.exchangeSide === 'FLAT'
                        ? 'FLAT'
                        : `${exp.exchangeSide} ${exp.exchangeQty}`}
                    </td>
                    <td className="py-2.5 px-2 text-right font-mono tabular-nums text-text-secondary">
                      {exp.exchangeStopCount} active
                    </td>
                    <td className={`py-2.5 pl-2 text-right font-mono text-[11px] font-semibold ${statusMeta.className}`}>
                      {statusMeta.label}
                      {exp.driftQty > 0 && ` (Δ${exp.driftQty})`}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* Mobile Stacked Cards */}
        <div className="md:hidden space-y-2.5">
          {netExposures.map((exp) => {
            const statusMeta = formatExposureStatusLabel(exp.status);
            return (
              <div
                key={exp.symbol}
                className="rounded-md border border-border-subtle bg-surface p-3 space-y-1.5 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-text-primary">{exp.symbol}</span>
                  <span className={`font-mono text-[11px] font-semibold ${statusMeta.className}`}>
                    {statusMeta.label}
                  </span>
                </div>
                <div className="flex items-center justify-between font-mono tabular-nums text-text-secondary">
                  <span>
                    Net: {exp.virtualNetSide === 'FLAT' ? 'FLAT' : `${exp.virtualNetSide} ${exp.virtualNetQty}`}
                  </span>
                  <span>
                    Exch: {exp.exchangeSide === 'FLAT' ? 'FLAT' : `${exp.exchangeSide} ${exp.exchangeQty}`}
                  </span>
                </div>
                <div className="flex items-center justify-between text-[11px] text-text-muted font-mono tabular-nums">
                  <span>
                    Sleeves L {exp.virtualLongQty} / S {exp.virtualShortQty}
                  </span>
                  <span>{exp.exchangeStopCount} Partial SL/TP</span>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Active Sleeve Status Compact Strip */}
      <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4">
        <div className="flex items-center justify-between gap-2 mb-3">
          <h2 className="text-sm font-semibold text-text-primary">Active Sleeve Status</h2>
          <button
            type="button"
            onClick={() => onNavigateTab('sleeves')}
            className="text-xs font-medium text-accent-primary hover:underline"
          >
            Configure Sleeves
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
          {sleeves.map((s) => (
            <div
              key={`${s.accountId ?? 'def'}:${s.id}`}
              className="rounded-md border border-border-subtle bg-surface px-3 py-2.5 flex items-center justify-between gap-2"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="text-xs font-semibold text-text-primary truncate">{s.symbol}</span>
                  <span className="text-[11px] text-text-muted">· {s.timeframe}</span>
                </div>
                <p className="text-[11px] text-text-muted truncate mt-0.5">
                  {s.engine === 'KELTNER_BREAKOUT'
                    ? 'Keltner L/S'
                    : s.engine === 'CUSTOM_SPEC'
                      ? 'Custom Spec'
                      : s.engine === 'DONCHIAN_SUPERTREND'
                        ? 'D34/ST3.4'
                        : 'Supertrend + EMA200'}
                  {isConsolidated && s.accountName ? ` · ${s.accountName}` : ''}
                </p>
              </div>
              <div className="text-right shrink-0">
                <p
                  className={`text-[11px] font-mono font-semibold ${
                    !s.enabled
                      ? 'text-text-muted'
                      : s.currentSide === 'LONG'
                        ? 'text-semantic-green'
                        : s.currentSide === 'SHORT'
                          ? 'text-semantic-red'
                          : s.lockoutDirection
                            ? 'text-semantic-amber'
                            : 'text-text-secondary'
                  }`}
                >
                  {!s.enabled
                    ? 'PAUSED'
                    : s.currentSide ?? (s.lockoutDirection ? `LOCK ${s.lockoutDirection}` : 'FLAT')}
                </p>
                <p className="text-[11px] font-mono tabular-nums text-text-muted mt-0.5">
                  {formatUsdt(s.allocatedEquity)}
                </p>
              </div>
            </div>
          ))}
        </div>
      </section>
      <EditStopsModal
        position={editingPosition}
        onClose={() => setEditingPosition(null)}
        onSave={onUpdatePositionStops}
      />
      {partialPosition && (
        <PartialCloseModal
          position={partialPosition}
          onClose={() => setPartialPosition(null)}
          onConfirm={(closePct) =>
            onPartialClosePosition(partialPosition.sleeveId, closePct, partialPosition.accountId)
          }
        />
      )}
      {manualOrderOpen && (
        <ManualOrderModal
          state={state}
          onClose={() => setManualOrderOpen(false)}
          onSubmit={onPlaceManualOrder}
        />
      )}
    </div>
  );
};
