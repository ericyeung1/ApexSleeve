import React, { useState } from 'react';
import {
  BarChart3,
  Bot,
  CandlestickChart,
  ChevronLeft,
  ChevronRight,
  Layers,
  LayoutDashboard,
  Lock,
  OctagonAlert,
  ShieldAlert,
  Unlock,
  Wallet,
  WifiOff,
} from 'lucide-react';
import type { AuthStatus, DashboardState, OrderMode } from '../../shared/schemas/trading';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { formatPct, formatUsdt } from '../utils/format';

export type NavTabId =
  | 'overview'
  | 'accounts'
  | 'sleeves'
  | 'charts'
  | 'trades'
  | 'ai-desk'
  | 'risk';

interface NavItem {
  id: NavTabId;
  label: string;
  mobileLabel: string;
  icon: React.FC<{ className?: string }>;
}

const NAV_ITEMS: NavItem[] = [
  { id: 'overview', label: 'Overview', mobileLabel: 'Overview', icon: LayoutDashboard },
  { id: 'accounts', label: 'Accounts', mobileLabel: 'Accounts', icon: Wallet },
  { id: 'sleeves', label: 'Sleeves & Strategy', mobileLabel: 'Sleeves', icon: Layers },
  { id: 'charts', label: 'Charts', mobileLabel: 'Charts', icon: CandlestickChart },
  { id: 'trades', label: 'Trades & Analytics', mobileLabel: 'Trades', icon: BarChart3 },
  { id: 'ai-desk', label: 'AI Desk', mobileLabel: 'Desk', icon: Bot },
  { id: 'risk', label: 'Risk & System Logs', mobileLabel: 'Risk', icon: ShieldAlert },
];

function formatOrderModeShort(mode?: OrderMode): string {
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

interface LayoutShellProps {
  activeTab: NavTabId;
  onSelectTab: (tab: NavTabId) => void;
  selectedAccountId: string;
  onSelectAccount: (accountId: string) => void;
  state: DashboardState | null;
  wsConnected: boolean;
  authStatus: AuthStatus;
  onOpenAuth: () => void;
  onOpenKillSwitch: () => void;
  children: React.ReactNode;
}

export const LayoutShell: React.FC<LayoutShellProps> = ({
  activeTab,
  onSelectTab,
  selectedAccountId,
  onSelectAccount,
  state,
  wsConnected,
  authStatus,
  onOpenAuth,
  onOpenKillSwitch,
  children,
}) => {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const isOnline = useOnlineStatus();

  const accounts = state?.accounts ?? [];
  const isConsolidated = state?.isConsolidated ?? selectedAccountId === 'ALL';
  const mode = state?.activeAccount?.mode ?? state?.config.mode ?? 'PAPER';
  const totalEquity = state?.kpis.totalEquity ?? 0;
  const dailyPnl = state?.kpis.dailyPnl ?? 0;
  const dailyPnlPct = state?.kpis.dailyPnlPct ?? 0;
  const bybitWsUp = Boolean(state?.wsHealth.publicWsConnected && wsConnected);

  const modeBadgeClass = isConsolidated
    ? 'bg-surface border-border-strong text-text-secondary'
    : mode === 'MAINNET'
      ? 'bg-semantic-red-muted text-semantic-red border-semantic-red/40'
      : mode === 'TESTNET'
        ? 'bg-semantic-amber-muted text-semantic-amber border-semantic-amber/40'
        : 'bg-accent-primary/15 text-accent-primary border-accent-primary/40';

  const modeBadgeLabel = isConsolidated ? `${accounts.length} ACCTS` : mode;
  const activeNavTitle = NAV_ITEMS.find((i) => i.id === activeTab)?.label ?? 'Overview';

  return (
    <div className="min-h-screen bg-surface text-text-primary flex flex-col lg:flex-row overflow-x-clip">
      {/* Desktop Collapsible Vertical Left Sidebar */}
      <aside
        aria-label="Primary navigation"
        className={`hidden lg:flex flex-col shrink-0 border-r border-border-subtle bg-surface-elevated transition-[width] duration-200 ${
          sidebarCollapsed ? 'w-[68px]' : 'w-[232px]'
        }`}
      >
        <div className="h-14 px-3.5 border-b border-border-subtle flex items-center justify-between gap-2">
          {!sidebarCollapsed && (
            <span className="text-sm font-bold tracking-tight text-text-primary whitespace-nowrap truncate">
              ApexSleeve
            </span>
          )}
          <button
            type="button"
            onClick={() => setSidebarCollapsed((c) => !c)}
            aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            className="rounded-md p-1.5 text-text-muted hover:bg-surface-hover hover:text-text-primary transition-colors min-h-[36px] min-w-[36px] flex items-center justify-center mx-auto lg:mx-0"
          >
            {sidebarCollapsed ? (
              <ChevronRight className="h-4 w-4" />
            ) : (
              <ChevronLeft className="h-4 w-4" />
            )}
          </button>
        </div>

        <nav className="flex-1 p-2 space-y-1">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            const pendingCount =
              item.id === 'ai-desk' ? (state?.pendingProposalCount ?? 0) : 0;
            const acctCount = item.id === 'accounts' ? accounts.length : 0;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectTab(item.id)}
                title={sidebarCollapsed ? item.label : undefined}
                aria-current={active ? 'page' : undefined}
                className={`w-full flex items-center gap-2.5 rounded-md px-3 py-2.5 text-xs font-medium transition-colors min-h-[40px] ${
                  active
                    ? 'bg-accent-primary/15 text-accent-primary'
                    : 'text-text-secondary hover:bg-surface-hover hover:text-text-primary'
                } ${sidebarCollapsed ? 'justify-center px-0' : ''}`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                {!sidebarCollapsed && (
                  <span className="truncate whitespace-nowrap flex-1 text-left">
                    {item.label}
                  </span>
                )}
                {!sidebarCollapsed && pendingCount > 0 && (
                  <span className="font-mono text-[10px] font-semibold tabular-nums rounded bg-semantic-amber-muted text-semantic-amber px-1.5 py-0.5 shrink-0">
                    {pendingCount}
                  </span>
                )}
                {!sidebarCollapsed && acctCount > 0 && (
                  <span className="font-mono text-[10px] tabular-nums text-text-muted shrink-0">
                    {acctCount}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {!sidebarCollapsed && (
          <div className="p-3 border-t border-border-subtle text-[11px] text-text-muted space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span>Scope</span>
              <span className="font-mono text-text-secondary truncate">
                {isConsolidated ? `All (${accounts.length})` : state?.selectedAccountName ?? 'Primary'}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span>Preset</span>
              <span className="font-mono truncate">
                {isConsolidated ? 'Multi-Strategy' : state?.config.preset ?? '8Sleeve_Dual'}
              </span>
            </div>
            {!isConsolidated && (
              <div className="flex items-center justify-between gap-2">
                <span>Order Algo</span>
                <span className="font-mono">{formatOrderModeShort(state?.config.orderMode)}</span>
              </div>
            )}
          </div>
        )}
      </aside>

      {/* Main Column */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Desktop Sticky Top Bar */}
        <header className="hidden lg:flex sticky top-0 z-30 h-14 items-center justify-between gap-3 border-b border-border-subtle bg-surface-elevated/95 backdrop-blur-sm px-5">
          <div className="flex items-center gap-3 min-w-0">
            <h1 className="text-sm font-semibold text-text-primary whitespace-nowrap truncate">
              {activeNavTitle}
            </h1>

            {/* Account Portfolio Switcher */}
            {accounts.length > 0 && (
              <div className="flex items-center gap-1.5 shrink-0">
                <select
                  aria-label="Active portfolio account"
                  value={selectedAccountId}
                  onChange={(e) => onSelectAccount(e.target.value)}
                  className="rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-medium text-text-primary focus:border-accent-primary focus:outline-none min-h-[34px] max-w-[220px]"
                >
                  <option value="ALL">All Accounts ({accounts.length})</option>
                  {accounts.map((acct) => (
                    <option key={acct.id} value={acct.id}>
                      {acct.name} ({acct.mode})
                    </option>
                  ))}
                </select>
              </div>
            )}

            <span
              className={`rounded border px-2 py-0.5 text-[11px] font-mono font-semibold whitespace-nowrap shrink-0 ${modeBadgeClass}`}
            >
              {modeBadgeLabel}
            </span>

            <div className="flex items-center gap-1.5 text-xs text-text-muted whitespace-nowrap shrink-0">
              <span
                className={`h-2 w-2 rounded-full ${
                  bybitWsUp ? 'bg-semantic-green' : 'bg-semantic-red'
                }`}
                aria-hidden="true"
              />
              <span>Bybit WS: {bybitWsUp ? 'Live' : 'Reconnecting'}</span>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <div className="text-right pr-2 border-r border-border-subtle">
              <span className="block text-[10px] text-text-muted leading-none">
                {isConsolidated ? 'Consolidated Equity' : 'Account Equity'}
              </span>
              <span className="font-mono text-sm font-semibold tabular-nums text-text-primary">
                {formatUsdt(totalEquity)}
              </span>
            </div>

            <button
              type="button"
              onClick={onOpenAuth}
              aria-label={authStatus.authenticated ? 'Controls unlocked' : 'Unlock write controls'}
              className="inline-flex items-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-1.5 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover transition-colors whitespace-nowrap min-h-[36px]"
            >
              {authStatus.authenticated ? (
                <>
                  <Unlock className="h-3.5 w-3.5 text-semantic-green" aria-hidden="true" />
                  <span>Unlocked</span>
                </>
              ) : (
                <>
                  <Lock className="h-3.5 w-3.5 text-text-muted" aria-hidden="true" />
                  <span>{authStatus.configured ? 'Unlock' : 'Claim Passcode'}</span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={onOpenKillSwitch}
              className="inline-flex items-center gap-1.5 rounded-md bg-semantic-red px-3.5 py-1.5 text-xs font-semibold text-text-primary hover:opacity-90 transition-opacity whitespace-nowrap min-h-[36px]"
            >
              <OctagonAlert className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Kill Switch</span>
            </button>
          </div>
        </header>

        {/* Mobile Compact Sticky Top Header */}
        <header className="lg:hidden sticky top-0 z-30 h-12 border-b border-border-subtle bg-surface-elevated/95 backdrop-blur-sm px-2.5 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0 flex-1">
            {accounts.length > 0 ? (
              <select
                aria-label="Active portfolio account"
                value={selectedAccountId}
                onChange={(e) => onSelectAccount(e.target.value)}
                className="rounded border border-border-strong bg-surface px-2 py-1 text-[11px] font-medium text-text-primary focus:border-accent-primary focus:outline-none min-h-[32px] max-w-[148px] truncate"
              >
                <option value="ALL">All ({accounts.length})</option>
                {accounts.map((acct) => (
                  <option key={acct.id} value={acct.id}>
                    {acct.name}
                  </option>
                ))}
              </select>
            ) : (
              <span
                className={`rounded border px-1.5 py-0.5 text-[10px] font-mono font-semibold whitespace-nowrap shrink-0 ${modeBadgeClass}`}
              >
                {modeBadgeLabel}
              </span>
            )}
            <span className="font-mono text-xs font-semibold tabular-nums text-text-primary truncate">
              {formatUsdt(totalEquity)}
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <span
              className={`font-mono text-[11px] font-medium tabular-nums whitespace-nowrap ${
                dailyPnl >= 0 ? 'text-semantic-green' : 'text-semantic-red'
              }`}
            >
              {formatPct(dailyPnlPct)}
            </span>
            <span
              title={bybitWsUp ? 'Bybit WS Connected' : 'Bybit WS Reconnecting'}
              aria-label={bybitWsUp ? 'Bybit WebSocket connected' : 'Bybit WebSocket disconnected'}
              className={`h-2.5 w-2.5 rounded-full shrink-0 ${
                bybitWsUp ? 'bg-semantic-green' : 'bg-semantic-red'
              }`}
            />
          </div>
        </header>

        {/* Offline Banner */}
        {!isOnline && (
          <div
            role="status"
            className="bg-semantic-amber-muted border-b border-semantic-amber/40 px-4 py-1.5 text-xs text-semantic-amber flex items-center gap-2"
          >
            <WifiOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>Offline — displaying last synced snapshot.</span>
          </div>
        )}

        {/* Main Viewport */}
        <main className="flex-1 w-full max-w-[1440px] mx-auto px-3 sm:px-5 py-4 pb-20 lg:pb-6 min-w-0">
          {children}
        </main>
      </div>

      {/* Mobile Fixed Bottom Navigation Bar */}
      <nav
        aria-label="Mobile bottom navigation"
        className="lg:hidden fixed bottom-0 left-0 right-0 z-40 border-t border-border-subtle bg-surface-elevated/95 backdrop-blur-md pb-safe"
      >
        <div className="grid grid-cols-7 h-14">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            const pendingCount =
              item.id === 'ai-desk' ? (state?.pendingProposalCount ?? 0) : 0;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectTab(item.id)}
                aria-current={active ? 'page' : undefined}
                className={`relative flex flex-col items-center justify-center gap-0.5 min-h-[44px] min-w-[44px] transition-colors ${
                  active ? 'text-accent-primary' : 'text-text-muted'
                }`}
              >
                <Icon className="h-[17px] w-[17px]" />
                <span className="text-[9px] font-medium leading-none truncate">
                  {item.mobileLabel}
                </span>
                {pendingCount > 0 && (
                  <span className="absolute top-1 right-1.5 font-mono text-[9px] font-semibold tabular-nums text-semantic-amber">
                    {pendingCount}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
};
