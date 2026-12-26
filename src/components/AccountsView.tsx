import React, { useState } from 'react';
import {
  CheckCircle2,
  Edit3,
  Layers,
  Pause,
  Play,
  Plus,
  PlugZap,
  RotateCcw,
  Trash2,
  Wallet,
  XCircle,
} from 'lucide-react';
import type {
  AccountConnectionTestResult,
  AccountSummary,
  CreateBybitAccountInput,
  DashboardState,
  OrderMode,
  UpdateBybitAccountInput,
} from '../../shared/schemas/trading';
import type { MutationResult } from '../hooks/useTradingSocket';
import { formatPct, formatUsdt } from '../utils/format';
import { AccountModal } from './AccountModal';
import type { NavTabId } from './LayoutShell';

function formatAlgoLabel(mode: OrderMode): string {
  switch (mode) {
    case 'POST_ONLY_CHASE':
      return 'Chase BBO';
    case 'TWAP_SLICE':
      return 'TWAP Slice';
    case 'POST_ONLY_LIMIT':
      return 'Post-Only';
    case 'MARKET':
    default:
      return 'Market';
  }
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
  onTogglePause: (accountId: string, paused: boolean) => Promise<MutationResult>;
  onResetPaper: (accountId: string) => Promise<MutationResult>;
}

export const AccountsView: React.FC<AccountsViewProps> = ({
  state,
  onSelectAccount,
  onNavigateTab,
  onCreateAccount,
  onUpdateAccount,
  onDeleteAccount,
  onTestConnection,
  onTogglePause,
  onResetPaper,
}) => {
  const [modalOpen, setModalOpen] = useState(false);
  const [editingAccount, setEditingAccount] = useState<AccountSummary | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmResetId, setConfirmResetId] = useState<string | null>(null);
  const [busyAccountId, setBusyAccountId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, AccountConnectionTestResult>>({});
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

  const modeTagClass = (mode: AccountSummary['mode']) =>
    mode === 'MAINNET'
      ? 'bg-semantic-red-muted text-semantic-red border-semantic-red/40'
      : mode === 'TESTNET'
        ? 'bg-semantic-amber-muted text-semantic-amber border-semantic-amber/40'
        : 'bg-accent-primary/15 text-accent-primary border-accent-primary/40';

  return (
    <div className="space-y-5">
      {/* Consolidated Fleet Header + Primary CTA */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-text-primary">
            Bybit Accounts &amp; Independent Strategy Desks
          </h2>
          <p className="text-xs text-text-muted mt-0.5">
            Configure multiple Bybit Mainnet, Testnet, or Paper accounts—each running its own strategy preset, risk cap, and execution algorithm.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => handleViewPortfolio('ALL')}
            className="inline-flex items-center gap-1.5 rounded-md border border-border-strong bg-surface-elevated px-3 py-2 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover transition-colors whitespace-nowrap shrink-0 min-h-[38px]"
          >
            <Wallet className="h-3.5 w-3.5" aria-hidden="true" />
            <span>All-Accounts Portfolio</span>
          </button>
          <button
            type="button"
            onClick={openCreateModal}
            className="inline-flex items-center gap-1.5 rounded-md bg-accent-primary px-3.5 py-2 text-xs font-semibold text-surface hover:opacity-90 transition-opacity whitespace-nowrap shrink-0 min-h-[38px]"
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
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-border-subtle text-[11px] uppercase tracking-wider text-text-muted">
                <th className="py-3 px-4 font-medium w-[23%]">Account &amp; Bybit Auth</th>
                <th className="py-3 px-3 font-medium w-[20%]">Running Strategy</th>
                <th className="py-3 px-3 font-medium text-right w-[15%]">Equity &amp; Share</th>
                <th className="py-3 px-3 font-medium text-right w-[15%]">Daily / Unrealized</th>
                <th className="py-3 px-3 font-medium text-right w-[11%]">Performance</th>
                <th className="py-3 px-4 font-medium text-right w-[16%]">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle text-xs">
              {accounts.map((acct) => {
                const isSelected = state.selectedAccountId === acct.id;
                const test = testResults[acct.id];
                const isBusy = busyAccountId === acct.id;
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
                      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-text-muted font-mono">
                        <span
                          className={
                            acct.botPaused ? 'text-semantic-amber' : 'text-semantic-green'
                          }
                        >
                          {acct.botPaused ? 'Paused' : 'Running'}
                        </span>
                        {acct.label && <span>· {acct.label}</span>}
                        {acct.bybitUid && <span>· UID {acct.bybitUid}</span>}
                        <span>· {credLabel}</span>
                      </div>
                      {test && (
                        <div
                          role="status"
                          className={`mt-1.5 inline-flex items-center gap-1 text-[11px] ${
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
                      <div className="font-mono text-text-primary whitespace-nowrap">{acct.preset}</div>
                      <div className="mt-1 text-[11px] text-text-muted font-mono whitespace-nowrap">
                        {acct.riskProfile} · {formatAlgoLabel(acct.orderMode)} ·{' '}
                        {acct.enabledSleeveCount}/{acct.totalSleeveCount}
                      </div>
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
                      <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleViewPortfolio(acct.id)}
                          className="rounded border border-accent-primary/40 bg-accent-primary/10 px-2.5 py-1.5 text-[11px] font-medium text-accent-primary hover:bg-accent-primary/20 transition-colors whitespace-nowrap"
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
                        <button
                          type="button"
                          disabled={isBusy}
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
                            className="inline-flex items-center justify-center rounded border border-border-strong bg-surface p-1.5 text-text-muted hover:text-semantic-red hover:border-semantic-red/40 disabled:opacity-35 transition-colors"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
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
          const isBusy = busyAccountId === acct.id;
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
                    {acct.preset} · {acct.riskProfile} · {formatAlgoLabel(acct.orderMode)}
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
                  onClick={() => handleViewPortfolio(acct.id)}
                  className="flex-1 rounded-md bg-accent-primary/15 border border-accent-primary/40 px-3 py-2 text-xs font-medium text-accent-primary min-h-[40px] whitespace-nowrap"
                >
                  View Portfolio
                </button>
                <button
                  type="button"
                  onClick={() => handleConfigureStrategy(acct.id)}
                  className="rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-secondary min-h-[40px] whitespace-nowrap"
                >
                  Strategy
                </button>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => handleTogglePause(acct)}
                  className="rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-secondary min-h-[40px] whitespace-nowrap"
                >
                  {acct.botPaused ? 'Resume' : 'Pause'}
                </button>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => handleTest(acct)}
                  className="rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-secondary min-h-[40px] whitespace-nowrap"
                >
                  Test
                </button>
                <button
                  type="button"
                  onClick={() => openEditModal(acct)}
                  className="rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-secondary min-h-[40px] whitespace-nowrap"
                >
                  Edit
                </button>
                {acct.mode === 'PAPER' &&
                  (confirmResetId === acct.id ? (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleResetPaper(acct.id)}
                      className="rounded-md bg-semantic-amber px-3 py-2 text-xs font-semibold text-surface min-h-[40px] whitespace-nowrap"
                    >
                      Confirm Reset
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => setConfirmResetId(acct.id)}
                      className="rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-secondary min-h-[40px] whitespace-nowrap"
                    >
                      Reset Paper
                    </button>
                  ))}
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
