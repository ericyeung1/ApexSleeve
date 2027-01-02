import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Edit3,
  Layers,
  Pause,
  Play,
  Plus,
  PlugZap,
  RefreshCw,
  RotateCcw,
  Trash2,
  Wallet,
  XCircle,
} from 'lucide-react';
import type {
  AccountConnectionTestResult,
  AccountPortfolioRefreshResult,
  AccountSummary,
  CreateBybitAccountInput,
  DashboardState,
  OrderMode,
  PortfolioRefreshResponse,
  UpdateBybitAccountInput,
} from '../../shared/schemas/trading';
import type { UtaPortfolioStateResponse } from '../../shared/schemas/utaPortfolioSpec';
import type { MutationResult } from '../hooks/useTradingSocket';
import {
  formatOrderModeLabel as formatAlgoLabel,
  formatPct,
  formatUsdt,
} from '../utils/format';
import { getModeBadgeClass } from '../utils/modeStyles';
import { AccountModal } from './AccountModal';
import type { NavTabId } from './LayoutShell';

function formatSyncTime(ts?: number | null): string {
  if (!ts || !Number.isFinite(ts)) return 'Never synced';
  return `Synced ${new Date(ts).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })}`;
}


interface AccountsViewProps {
  state: DashboardState;
  onSelectAccount: (accountId: string) => void;
  onNavigateTab: (tab: NavTabId) => void;
  onCreateAccount: (input: CreateBybitAccountInput) => Promise<MutationResult>;
  onUpdateAccount: (accountId: string, input: UpdateBybitAccountInput) => Promise<MutationResult>;
  onDeleteAccount: (accountId: string) => Promise<MutationResult>;
  onTestConnection: (
    accountId: string
  ) => Promise<MutationResult<AccountConnectionTestResult>>;
  onRefreshPortfolio: (
    accountId?: string
  ) => Promise<MutationResult<PortfolioRefreshResponse>>;
  onTogglePause: (accountId: string, paused: boolean) => Promise<MutationResult>;
  onResetPaper: (accountId: string) => Promise<MutationResult>;
  onAuthorizedGet?: <T>(url: string) => Promise<MutationResult<T>>;
}

export const AccountsView: React.FC<AccountsViewProps> = ({
  state,
  onSelectAccount,
  onNavigateTab,
  onCreateAccount,
  onUpdateAccount,
  onDeleteAccount,
  onTestConnection,
  onRefreshPortfolio,
  onTogglePause,
  onResetPaper,
  onAuthorizedGet,
}) => {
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
    };
  };
  const [modalOpen, setModalOpen] = useState(false);
  const [editingAccount, setEditingAccount] = useState<AccountSummary | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmResetId, setConfirmResetId] = useState<string | null>(null);
  const [busyAccountId, setBusyAccountId] = useState<string | null>(null);
  const [refreshingAccountId, setRefreshingAccountId] = useState<string | null>(null);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [testResults, setTestResults] = useState<Record<string, AccountConnectionTestResult>>({});
  const [refreshResults, setRefreshResults] = useState<
    Record<string, AccountPortfolioRefreshResult>
  >({});
  const [fleetRefreshBanner, setFleetRefreshBanner] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const accounts = state.accounts;
  const totalFleetEquity = accounts.reduce((sum, a) => sum + a.totalEquity, 0);
  const totalDailyPnl = accounts.reduce((sum, a) => sum + a.dailyPnl, 0);
  const totalUnrealizedPnl = accounts.reduce((sum, a) => sum + a.unrealizedPnl, 0);
  const totalOpenPositions = accounts.reduce((sum, a) => sum + a.openPositionCount, 0);
  const runningCount = accounts.filter((a) => !a.botPaused).length;
  const fleetDayStart = totalFleetEquity - totalDailyPnl;
  const fleetDailyPct = fleetDayStart > 0 ? (totalDailyPnl / fleetDayStart) * 100 : 0;

  const openCreateModal = () => {
    setEditingAccount(null);
    setModalOpen(true);
  };

  const openEditModal = (acct: AccountSummary) => {
    setEditingAccount(acct);
    setModalOpen(true);
  };

  const handleViewPortfolio = (accountId: string) => {
    onSelectAccount(accountId);
    onNavigateTab('overview');
  };

  const handleConfigureStrategy = (accountId: string) => {
    onSelectAccount(accountId);
    onNavigateTab('sleeves');
  };

  const handleTogglePause = async (acct: AccountSummary) => {
    setActionError(null);
    setBusyAccountId(acct.id);
    try {
      const res = await onTogglePause(acct.id, !acct.botPaused);
      if (!res.ok && !res.needsAuth) {
        setActionError(res.error ?? 'Failed to update strategy pause state');
      }
    } finally {
      setBusyAccountId(null);
    }
  };

  const handleTest = async (acct: AccountSummary) => {
    setActionError(null);
    setBusyAccountId(acct.id);
    try {
      const res = await onTestConnection(acct.id);
      if (res.ok && res.data) {
        setTestResults((prev) => ({ ...prev, [acct.id]: res.data! }));
      } else if (!res.needsAuth) {
        setActionError(res.error ?? 'Connection test failed');
      }
    } finally {
      setBusyAccountId(null);
    }
  };

  const handleRefreshAccount = async (acct: AccountSummary) => {
    setActionError(null);
    setFleetRefreshBanner(null);
    setRefreshingAccountId(acct.id);
    try {
      const res = await onRefreshPortfolio(acct.id);
      if (res.ok && res.data) {
        const single = res.data.result ?? res.data.results?.[0];
        if (single) {
          setRefreshResults((prev) => ({ ...prev, [acct.id]: single }));
        }
      } else if (!res.needsAuth) {
        setActionError(res.error ?? `Failed to refresh portfolio for ${acct.name}`);
      }
    } finally {
      setRefreshingAccountId(null);
    }
  };

  const handleRefreshAll = async () => {
    setActionError(null);
    setFleetRefreshBanner(null);
    setRefreshingAll(true);
    try {
      const res = await onRefreshPortfolio('ALL');
      if (res.ok && res.data) {
        const nextMap: Record<string, AccountPortfolioRefreshResult> = {};
        for (const item of res.data.results ?? []) {
          nextMap[item.accountId] = item;
        }
        setRefreshResults((prev) => ({ ...prev, ...nextMap }));
        setFleetRefreshBanner({
          ok: res.data.ok,
          message: res.data.message,
        });
      } else if (!res.needsAuth) {
        setActionError(res.error ?? 'Failed to refresh Bybit portfolios');
      }
    } finally {
      setRefreshingAll(false);
    }
  };

  const handleDelete = async (accountId: string) => {
    setActionError(null);
    setBusyAccountId(accountId);
    try {
      const res = await onDeleteAccount(accountId);
      if (!res.ok && !res.needsAuth) {
        setActionError(res.error ?? 'Unable to delete account');
      }
      setConfirmDeleteId(null);
    } finally {
      setBusyAccountId(null);
    }
  };

  const handleResetPaper = async (accountId: string) => {
    setActionError(null);
    setBusyAccountId(accountId);
    try {
      const res = await onResetPaper(accountId);
      if (!res.ok && !res.needsAuth) {
        setActionError(res.error ?? 'Unable to reset PAPER account');
      }
      setConfirmResetId(null);
    } finally {
      setBusyAccountId(null);
    }
  };

  const modeTagClass = (mode: AccountSummary['mode']) => getModeBadgeClass(mode);

  return (
    <div className="space-y-5">
      {/* Consolidated Fleet Header + Primary CTA */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-text-primary">
            Bybit Accounts &amp; Independent Strategy Desks
          </h2>
          <p className="text-xs text-text-muted mt-0.5">
            Configure multiple Bybit Mainnet, Demo Trading, Testnet, or Paper accounts—each running its own strategy preset, risk cap, and execution algorithm.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
          <button
            type="button"
            disabled={refreshingAll || refreshingAccountId !== null}
            onClick={() => void handleRefreshAll()}
            data-testid="accounts-refresh-all-btn"
            className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface-elevated px-3 py-2 text-xs font-medium text-text-primary hover:bg-surface-hover disabled:opacity-50 transition-colors whitespace-nowrap min-h-[44px] sm:min-h-[38px]"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${refreshingAll ? 'animate-spin text-accent-primary' : ''}`}
              aria-hidden="true"
            />
            <span>{refreshingAll ? 'Refreshing...' : 'Refresh All'}</span>
          </button>
          <button
            type="button"
            onClick={() => handleViewPortfolio('ALL')}
            className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface-elevated px-3 py-2 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover transition-colors whitespace-nowrap min-h-[44px] sm:min-h-[38px]"
          >
            <Wallet className="h-3.5 w-3.5" aria-hidden="true" />
            <span>All-Accounts Portfolio</span>
          </button>
          <button
            type="button"
            onClick={openCreateModal}
            className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 rounded-md bg-accent-primary px-3.5 py-2 text-xs font-semibold text-surface hover:opacity-90 transition-opacity whitespace-nowrap min-h-[44px] sm:min-h-[38px]"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Add Bybit Account</span>
          </button>
        </div>
      </div>

      {/* Consolidated Fleet KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="rounded-lg border border-border-subtle bg-surface-elevated p-3.5">
          <span className="text-[11px] font-medium text-text-muted">Total Fleet Equity</span>
          <p className="mt-1 font-mono text-xl font-bold tabular-nums text-text-primary">
            {formatUsdt(totalFleetEquity)}
          </p>
          <span className="text-[11px] text-text-muted font-mono tabular-nums">
            Across {accounts.length} account{accounts.length === 1 ? '' : 's'}
          </span>
        </div>

        <div className="rounded-lg border border-border-subtle bg-surface-elevated p-3.5">
          <span className="text-[11px] font-medium text-text-muted">Combined Daily PnL</span>
          <p
            className={`mt-1 font-mono text-xl font-bold tabular-nums ${
              totalDailyPnl >= 0 ? 'text-semantic-green' : 'text-semantic-red'
            }`}
          >
            {formatUsdt(totalDailyPnl, true)}
          </p>
          <span
            className={`text-[11px] font-mono tabular-nums ${
              fleetDailyPct >= 0 ? 'text-semantic-green' : 'text-semantic-red'
            }`}
          >
            {formatPct(fleetDailyPct)} today
          </span>
        </div>

        <div className="rounded-lg border border-border-subtle bg-surface-elevated p-3.5">
          <span className="text-[11px] font-medium text-text-muted">Open Unrealized PnL</span>
          <p
            className={`mt-1 font-mono text-xl font-bold tabular-nums ${
              totalUnrealizedPnl >= 0 ? 'text-semantic-green' : 'text-semantic-red'
            }`}
          >
            {formatUsdt(totalUnrealizedPnl, true)}
          </p>
          <span className="text-[11px] text-text-muted font-mono tabular-nums">
            {totalOpenPositions} live position{totalOpenPositions === 1 ? '' : 's'}
          </span>
        </div>

        <div className="rounded-lg border border-border-subtle bg-surface-elevated p-3.5">
          <span className="text-[11px] font-medium text-text-muted">Active Strategy Runners</span>
          <p className="mt-1 font-mono text-xl font-bold tabular-nums text-text-primary">
            {runningCount} / {accounts.length}
          </p>
          <span className="text-[11px] text-text-muted">
            {accounts.length - runningCount === 0
              ? 'All accounts active'
              : `${accounts.length - runningCount} paused`}
          </span>
        </div>
      </div>

      {fleetRefreshBanner && (
        <div
          role="status"
          data-testid="accounts-refresh-status"
          className={`rounded-lg border px-3.5 py-2.5 text-xs flex items-center gap-2 ${
            fleetRefreshBanner.ok
              ? 'border-semantic-green/40 bg-semantic-green-muted/40 text-semantic-green'
              : 'border-semantic-amber/40 bg-semantic-amber-muted/40 text-semantic-amber'
          }`}
        >
          {fleetRefreshBanner.ok ? (
            <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          ) : (
            <XCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
          )}
          <span>{fleetRefreshBanner.message}</span>
        </div>
      )}

      {actionError && (
        <div
          role="alert"
          className="rounded-lg border border-semantic-red/40 bg-semantic-red-muted px-3.5 py-2.5 text-xs text-semantic-red"
        >
          {actionError}
        </div>
      )}

      {/* Desktop Accounts Table */}
      <section className="hidden lg:block rounded-lg border border-border-subtle bg-surface-elevated overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[880px] xl:min-w-0 text-left border-collapse">
            <thead>
              <tr className="border-b border-border-subtle text-[11px] uppercase tracking-wider text-text-muted">
                <th className="py-3 px-4 font-medium w-[22%]">Account &amp; Bybit Auth</th>
                <th className="py-3 px-3 font-medium w-[17%]">Running Strategy</th>
                <th className="py-3 px-3 font-medium text-right w-[13%]">Equity &amp; Share</th>
                <th className="py-3 px-3 font-medium text-right w-[14%]">Daily / Unrealized</th>
                <th className="py-3 px-3 font-medium text-right w-[11%]">Performance</th>
                <th className="py-3 px-4 font-medium text-right w-[23%]">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle text-xs">
              {accounts.map((acct) => {
                const isSelected = state.selectedAccountId === acct.id;
                const test = testResults[acct.id];
                const refreshRes = refreshResults[acct.id];
                const isRefreshing = refreshingAll || refreshingAccountId === acct.id;
                const isBusy = busyAccountId === acct.id || isRefreshing;
                const credLabel =
                  acct.credentialSource === 'STORED'
                    ? `Stored ${acct.apiKeyMasked || '••••'}`
                    : acct.credentialSource === 'ENV'
                      ? `Env ${acct.envPrefix}_*${acct.hasCredentials ? '' : ' (unset)'}`
                      : 'Paper Ledger';

                return (
                  <tr
                    key={acct.id}
                    className={`transition-colors ${
                      isSelected ? 'bg-accent-primary/5' : 'hover:bg-surface-hover/50'
                    }`}
                  >
                    <td className="py-3.5 px-4 align-top">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="font-semibold text-text-primary truncate">{acct.name}</span>
                        <span
                          className={`rounded border px-1.5 py-0.5 text-[10px] font-mono font-semibold whitespace-nowrap shrink-0 ${modeTagClass(acct.mode)}`}
                        >
                          {acct.mode}
                        </span>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-text-muted font-mono">
                        <span
                          className={
                            acct.botPaused ? 'text-semantic-amber' : 'text-semantic-green'
                          }
                        >
                          {acct.botPaused ? 'Paused' : 'Running'}
                        </span>
                        {acct.label && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>{acct.label}</span>
                          </>
                        )}
                        {acct.bybitUid && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>UID {acct.bybitUid}</span>
                          </>
                        )}
                      </div>
                      <div className="mt-0.5 text-[11px] text-text-muted font-mono tabular-nums">
                        {credLabel} · {formatSyncTime(acct.lastSyncedAt)}
                      </div>
                      {refreshRes && (
                        <div
                          role="status"
                          data-testid={`account-refresh-result-${acct.id}`}
                          className={`mt-1.5 inline-flex items-center gap-1 text-[11px] ${
                            refreshRes.ok ? 'text-semantic-green' : 'text-semantic-red'
                          }`}
                        >
                          {refreshRes.ok ? (
                            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                          ) : (
                            <XCircle className="h-3.5 w-3.5 shrink-0" />
                          )}
                          <span>{refreshRes.message}</span>
                        </div>
                      )}
                      {test && (
                        <div
                          role="status"
                          className={`mt-1 inline-flex items-center gap-1 text-[11px] ${
                            test.ok ? 'text-semantic-green' : 'text-semantic-red'
                          }`}
                        >
                          {test.ok ? (
                            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                          ) : (
                            <XCircle className="h-3.5 w-3.5 shrink-0" />
                          )}
                          <span>
                            {test.message} ({test.latencyMs}ms)
                          </span>
                        </div>
                      )}
                    </td>

                    <td className="py-3.5 px-3 align-top">
                      {(() => {
                        const uta = getUtaBindingForAccount(acct.id);
                        if (uta) {
                          return (
                            <div className="space-y-0.5">
                              <div className="flex items-center gap-1.5 whitespace-nowrap">
                                <span className="font-mono text-text-primary">{uta.slug}</span>
                                <span
                                  className={`rounded px-1 py-0.5 font-mono text-[9px] font-semibold ${
                                    uta.active
                                      ? 'bg-semantic-green-muted/40 text-semantic-green'
                                      : 'bg-surface text-text-muted'
                                  }`}
                                >
                                  {uta.active ? 'ACTIVE' : 'BOUND'}
                                </span>
                              </div>
                              <div className="text-[11px] text-text-muted font-mono whitespace-nowrap">
                                portfolio.v1 · {uta.mode} · {uta.enabledCount}/7
                              </div>
                              {!acct.botPaused && (
                                <div className="text-[10px] text-semantic-amber font-mono whitespace-nowrap">
                                  + {acct.preset} active
                                </div>
                              )}
                            </div>
                          );
                        }
                        return (
                          <>
                            <div className="font-mono text-text-primary whitespace-nowrap">
                              {acct.preset}
                            </div>
                            <div className="mt-1 text-[11px] text-text-muted font-mono whitespace-nowrap">
                              {acct.riskProfile} · {formatAlgoLabel(acct.orderMode)} ·{' '}
                              {acct.enabledSleeveCount}/{acct.totalSleeveCount}
                            </div>
                          </>
                        );
                      })()}
                    </td>

                    <td className="py-3.5 px-3 align-top text-right font-mono tabular-nums whitespace-nowrap">
                      <div className="font-semibold text-text-primary">
                        {formatUsdt(acct.totalEquity)}
                      </div>
                      <div className="mt-1 text-[11px] text-text-muted">
                        {acct.equitySharePct.toFixed(1)}% · {acct.activeGrossLeverage.toFixed(2)}x lev
                      </div>
                    </td>

                    <td className="py-3.5 px-3 align-top text-right font-mono tabular-nums whitespace-nowrap">
                      <div
                        className={
                          acct.dailyPnl >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                        }
                      >
                        {formatUsdt(acct.dailyPnl, true)} ({formatPct(acct.dailyPnlPct)})
                      </div>
                      <div className="mt-1 text-[11px] text-text-muted">
                        uPnL{' '}
                        <span
                          className={
                            acct.unrealizedPnl >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                          }
                        >
                          {formatUsdt(acct.unrealizedPnl, true)}
                        </span>{' '}
                        · {acct.openPositionCount} open
                      </div>
                    </td>

                    <td className="py-3.5 px-3 align-top text-right font-mono tabular-nums whitespace-nowrap">
                      <div className="text-text-primary">
                        {acct.winRatePct.toFixed(0)}% WR · PF {acct.profitFactor.toFixed(2)}
                      </div>
                      <div className="mt-1 text-[11px] text-text-muted">
                        {acct.totalTrades} closed
                      </div>
                    </td>

                    <td className="py-3.5 px-4 align-top text-right">
                      <div className="flex flex-col items-end gap-1.5">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleRefreshAccount(acct)}
                            aria-label={`Refresh portfolio for ${acct.name}`}
                            data-testid={`refresh-account-btn-${acct.id}`}
                            title="Pull latest wallet balance, holdings, and open positions from Bybit"
                            className="inline-flex items-center gap-1 rounded border border-accent-primary/40 bg-accent-primary/10 px-2.5 py-1.5 text-[11px] font-medium text-accent-primary hover:bg-accent-primary/20 disabled:opacity-50 transition-colors whitespace-nowrap"
                          >
                            <RefreshCw
                              className={`h-3 w-3 ${isRefreshing ? 'animate-spin' : ''}`}
                              aria-hidden="true"
                            />
                            <span>{isRefreshing ? 'Syncing' : 'Refresh'}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleViewPortfolio(acct.id)}
                            className="rounded border border-border-strong bg-surface px-2.5 py-1.5 text-[11px] font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover transition-colors whitespace-nowrap"
                          >
                            Portfolio
                          </button>
                          <button
                            type="button"
                            onClick={() => handleConfigureStrategy(acct.id)}
                            title="Configure strategy for this account"
                            className="inline-flex items-center gap-1 rounded border border-border-strong bg-surface px-2.5 py-1.5 text-[11px] font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover transition-colors whitespace-nowrap"
                          >
                            <Layers className="h-3 w-3" aria-hidden="true" />
                            <span>Strategy</span>
                          </button>
                        </div>
                        <div className="inline-flex items-center justify-end gap-1.5">
                          {(() => {
                            const utaBinding = getUtaBindingForAccount(acct.id);
                            const resumeBlockedByUta = Boolean(utaBinding && acct.botPaused);
                            return (
                              <button
                                type="button"
                                disabled={isBusy || resumeBlockedByUta}
                                title={
                                  resumeBlockedByUta
                                    ? 'Bound to UTA portfolio — unbind to resume preset bot'
                                    : undefined
                                }
                                onClick={() => handleTogglePause(acct)}
                                aria-label={acct.botPaused ? `Resume ${acct.name}` : `Pause ${acct.name}`}
                                className="inline-flex items-center gap-1 rounded border border-border-strong bg-surface px-2 py-1.5 text-[11px] font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover disabled:opacity-50 transition-colors whitespace-nowrap"
                              >
                                {acct.botPaused ? (
                                  <>
                                    <Play className="h-3 w-3 text-semantic-green" aria-hidden="true" />
                                    <span>Resume</span>
                                  </>
                                ) : (
                                  <>
                                    <Pause className="h-3 w-3 text-semantic-amber" aria-hidden="true" />
                                    <span>Pause</span>
                                  </>
                                )}
                              </button>
                            );
                          })()}
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => handleTest(acct)}
                            aria-label={`Test connection for ${acct.name}`}
                            className="inline-flex items-center gap-1 rounded border border-border-strong bg-surface px-2 py-1.5 text-[11px] font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover disabled:opacity-50 transition-colors whitespace-nowrap"
                          >
                            <PlugZap className="h-3 w-3" aria-hidden="true" />
                            <span>Test</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => openEditModal(acct)}
                            aria-label={`Edit ${acct.name}`}
                            className="inline-flex items-center justify-center rounded border border-border-strong bg-surface p-1.5 text-text-secondary hover:text-text-primary hover:bg-surface-hover transition-colors"
                          >
                            <Edit3 className="h-3.5 w-3.5" />
                          </button>
                          {acct.mode === 'PAPER' &&
                            (confirmResetId === acct.id ? (
                              <div className="inline-flex items-center gap-1">
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => void handleResetPaper(acct.id)}
                                  className="rounded bg-semantic-amber px-2 py-1.5 text-[11px] font-semibold text-surface whitespace-nowrap"
                                >
                                  Confirm Reset
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmResetId(null)}
                                  className="rounded border border-border-strong px-2 py-1.5 text-[11px] text-text-secondary whitespace-nowrap"
                                >
                                  Cancel
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => setConfirmResetId(acct.id)}
                                aria-label={`Reset paper ledger for ${acct.name}`}
                                title="Reset paper trades and equity back to starting capital"
                                className="inline-flex items-center gap-1 rounded border border-border-strong bg-surface px-2 py-1.5 text-[11px] font-medium text-text-secondary hover:text-semantic-amber hover:border-semantic-amber/50 disabled:opacity-50 transition-colors whitespace-nowrap"
                              >
                                <RotateCcw className="h-3 w-3" aria-hidden="true" />
                                <span>Reset</span>
                              </button>
                            ))}
                          {confirmDeleteId === acct.id ? (
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => handleDelete(acct.id)}
                                className="rounded bg-semantic-red px-2 py-1.5 text-[11px] font-semibold text-text-primary whitespace-nowrap"
                              >
                                Confirm
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(null)}
                                className="rounded border border-border-strong px-2 py-1.5 text-[11px] text-text-secondary whitespace-nowrap"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              disabled={accounts.length <= 1 || isBusy}
                              onClick={() => setConfirmDeleteId(acct.id)}
                              aria-label={`Delete ${acct.name}`}
                              title={
                                accounts.length <= 1
                                  ? 'Cannot delete last remaining account'
                                  : 'Delete account'
                              }
                              className="inline-flex items-center justify-center rounded border border-border-strong bg-surface p-1.5 text-text-secondary hover:text-semantic-red hover:border-semantic-red/50 disabled:opacity-30 transition-colors"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* Mobile Stacked Account Cards */}
      <section className="lg:hidden space-y-3">
        {accounts.map((acct) => {
          const test = testResults[acct.id];
          const refreshRes = refreshResults[acct.id];
          const isRefreshing = refreshingAll || refreshingAccountId === acct.id;
          const isBusy = busyAccountId === acct.id || isRefreshing;
          return (
            <div
              key={acct.id}
              className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-3"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h3 className="text-sm font-semibold text-text-primary truncate">
                      {acct.name}
                    </h3>
                    <span
                      className={`rounded border px-1.5 py-0.5 text-[10px] font-mono font-semibold ${modeTagClass(acct.mode)}`}
                    >
                      {acct.mode}
                    </span>
                  </div>
                  <p className="text-[11px] font-mono text-text-muted mt-0.5">
                    {(() => {
                      const uta = getUtaBindingForAccount(acct.id);
                      if (uta) {
                        return `${uta.slug} (${uta.active ? 'ACTIVE' : 'BOUND'} · ${uta.mode} · ${uta.enabledCount}/7)${!acct.botPaused ? ` + ${acct.preset}` : ''} · ${formatSyncTime(acct.lastSyncedAt)}`;
                      }
                      return `${acct.preset} · ${acct.riskProfile} · ${formatSyncTime(acct.lastSyncedAt)}`;
                    })()}
                  </p>
                </div>
                <span
                  className={`text-xs font-mono shrink-0 ${
                    acct.botPaused ? 'text-semantic-amber' : 'text-semantic-green'
                  }`}
                >
                  {acct.botPaused ? 'Paused' : 'Running'}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-2.5 border-y border-border-subtle py-2.5 text-xs font-mono tabular-nums">
                <div>
                  <span className="block text-[10px] text-text-muted font-sans">Equity</span>
                  <span className="font-semibold text-text-primary">
                    {formatUsdt(acct.totalEquity)}
                  </span>
                  <span className="block text-[10px] text-text-muted">
                    {acct.equitySharePct.toFixed(1)}% of fleet
                  </span>
                </div>
                <div className="text-right">
                  <span className="block text-[10px] text-text-muted font-sans">Daily PnL</span>
                  <span
                    className={
                      acct.dailyPnl >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                    }
                  >
                    {formatUsdt(acct.dailyPnl, true)}
                  </span>
                  <span className="block text-[10px] text-text-muted">
                    {acct.openPositionCount} open · {acct.totalTrades} trades
                  </span>
                </div>
              </div>

              {refreshRes && (
                <div
                  role="status"
                  className={`flex items-center gap-1.5 text-[11px] ${
                    refreshRes.ok ? 'text-semantic-green' : 'text-semantic-red'
                  }`}
                >
                  {refreshRes.ok ? (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <XCircle className="h-3.5 w-3.5 shrink-0" />
                  )}
                  <span>{refreshRes.message}</span>
                </div>
              )}

              {test && (
                <div
                  className={`flex items-center gap-1.5 text-[11px] ${
                    test.ok ? 'text-semantic-green' : 'text-semantic-red'
                  }`}
                >
                  {test.ok ? (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <XCircle className="h-3.5 w-3.5 shrink-0" />
                  )}
                  <span>
                    {test.message} ({test.latencyMs}ms)
                  </span>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void handleRefreshAccount(acct)}
                  aria-label={`Refresh portfolio for ${acct.name}`}
                  className="inline-flex items-center justify-center gap-1.5 rounded-md bg-accent-primary/15 border border-accent-primary/40 px-3 py-2 text-xs font-medium text-accent-primary disabled:opacity-50 min-h-[44px] whitespace-nowrap"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${isRefreshing ? 'animate-spin' : ''}`}
                    aria-hidden="true"
                  />
                  <span>{isRefreshing ? 'Syncing...' : 'Refresh'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleViewPortfolio(acct.id)}
                  className="flex-1 rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-primary min-h-[44px] whitespace-nowrap"
                >
                  View Portfolio
                </button>
                <button
                  type="button"
                  onClick={() => handleConfigureStrategy(acct.id)}
                  className="rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-secondary min-h-[44px] whitespace-nowrap"
                >
                  Strategy
                </button>
                {(() => {
                  const utaBinding = getUtaBindingForAccount(acct.id);
                  const resumeBlockedByUta = Boolean(utaBinding && acct.botPaused);
                  return (
                    <button
                      type="button"
                      disabled={isBusy || resumeBlockedByUta}
                      title={
                        resumeBlockedByUta
                          ? 'Bound to UTA portfolio — unbind to resume preset bot'
                          : undefined
                      }
                      onClick={() => handleTogglePause(acct)}
                      className="rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-secondary disabled:opacity-50 min-h-[44px] whitespace-nowrap"
                    >
                      {acct.botPaused ? 'Resume' : 'Pause'}
                    </button>
                  );
                })()}
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => handleTest(acct)}
                  className="rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-secondary min-h-[44px] whitespace-nowrap"
                >
                  Test
                </button>
                <button
                  type="button"
                  onClick={() => openEditModal(acct)}
                  className="rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-secondary min-h-[44px] whitespace-nowrap"
                >
                  Edit
                </button>
                {acct.mode === 'PAPER' &&
                  (confirmResetId === acct.id ? (
                    <div className="col-span-2 grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleResetPaper(acct.id)}
                        className="rounded-md bg-semantic-amber px-3 py-2 text-xs font-semibold text-surface min-h-[44px] whitespace-nowrap"
                      >
                        Confirm Reset
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmResetId(null)}
                        className="rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-secondary min-h-[44px] whitespace-nowrap"
                      >
                        Cancel Reset
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => setConfirmResetId(acct.id)}
                      className="rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-secondary min-h-[44px] whitespace-nowrap"
                    >
                      Reset Paper
                    </button>
                  ))}
                {confirmDeleteId === acct.id ? (
                  <div className="col-span-2 grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => handleDelete(acct.id)}
                      className="rounded-md bg-semantic-red px-3 py-2 text-xs font-semibold text-text-primary min-h-[44px] whitespace-nowrap"
                    >
                      Confirm Delete
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(null)}
                      className="rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-secondary min-h-[44px] whitespace-nowrap"
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={accounts.length <= 1 || isBusy}
                    onClick={() => setConfirmDeleteId(acct.id)}
                    aria-label={`Delete ${acct.name}`}
                    className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-secondary hover:text-semantic-red hover:border-semantic-red/50 disabled:opacity-35 min-h-[44px] whitespace-nowrap"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Delete</span>
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </section>

      <AccountModal
        open={modalOpen}
        editingAccount={editingAccount}
        onClose={() => setModalOpen(false)}
        onCreate={onCreateAccount}
        onUpdate={onUpdateAccount}
      />
    </div>
  );
};
