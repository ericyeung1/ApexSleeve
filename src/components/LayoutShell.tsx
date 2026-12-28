import React, { useEffect, useState } from 'react';
import {
  BarChart3,
  Bot,
  CandlestickChart,
  ChevronLeft,
  ChevronRight,
  Layers,
  LayoutDashboard,
  Lock,
  MoreHorizontal,
  OctagonAlert,
  RefreshCw,
  ShieldAlert,
  Unlock,
  Wallet,
  WifiOff,
  X,
} from 'lucide-react';
import type { AuthStatus, DashboardState, OrderMode } from '../../shared/schemas/trading';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { formatPct, formatUsdt } from '../utils/format';
import { getModeBadgeClass } from '../utils/modeStyles';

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

const MOBILE_PRIMARY_IDS: NavTabId[] = ['overview', 'sleeves', 'charts', 'trades'];
const MOBILE_MORE_IDS: NavTabId[] = ['accounts', 'ai-desk', 'risk'];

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
  refreshingPortfolio?: boolean;
  onRefreshPortfolio?: () => Promise<unknown>;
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
  refreshingPortfolio = false,
  onRefreshPortfolio,
  onOpenAuth,
  onOpenKillSwitch,
  children,
}) => {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [moreSheetOpen, setMoreSheetOpen] = useState(false);
  const isOnline = useOnlineStatus();

  useEffect(() => {
    if (!moreSheetOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMoreSheetOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [moreSheetOpen]);

  const accounts = state?.accounts ?? [];
  const isConsolidated = state?.isConsolidated ?? selectedAccountId === 'ALL';
  const mode = state?.activeAccount?.mode ?? state?.config.mode ?? 'PAPER';
  const totalEquity = state?.kpis.totalEquity ?? 0;
  const dailyPnl = state?.kpis.dailyPnl ?? 0;
  const dailyPnlPct = state?.kpis.dailyPnlPct ?? 0;
  const bybitWsUp = Boolean(state?.wsHealth.publicWsConnected && wsConnected);

  const modeBadgeClass = isConsolidated
    ? 'bg-surface border-border-strong text-text-secondary'
    : getModeBadgeClass(mode);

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

            {onRefreshPortfolio && (
              <button
                type="button"
                disabled={refreshingPortfolio}
                onClick={() => void onRefreshPortfolio()}
                title={
                  isConsolidated
                    ? 'Pull latest portfolios from all Bybit accounts'
                    : `Pull latest Bybit portfolio for ${state?.selectedAccountName ?? 'account'}`
                }
                aria-label="Refresh Bybit portfolio"
                data-testid="topbar-refresh-portfolio-btn"
                className="inline-flex items-center gap-1.5 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover disabled:opacity-50 transition-colors whitespace-nowrap min-h-[36px]"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${refreshingPortfolio ? 'animate-spin text-accent-primary' : ''}`}
                  aria-hidden="true"
                />
                <span>{refreshingPortfolio ? 'Syncing...' : 'Refresh'}</span>
              </button>
            )}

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
        <header className="lg:hidden sticky top-0 z-30 h-[52px] border-b border-border-subtle bg-surface-elevated/95 backdrop-blur-sm px-2.5 flex items-center justify-between gap-1.5">
          <div className="flex items-center gap-1.5 min-w-0 flex-1">
            {accounts.length > 0 ? (
              <select
                aria-label="Active portfolio account"
                value={selectedAccountId}
                onChange={(e) => onSelectAccount(e.target.value)}
                className="rounded-md border border-border-strong bg-surface px-1.5 py-1 text-xs font-medium text-text-primary focus:border-accent-primary focus:outline-none min-h-[38px] max-w-[104px] truncate"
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
            <span className="font-mono text-xs font-semibold tabular-nums text-text-primary whitespace-nowrap">
              {formatUsdt(totalEquity)}
            </span>
          </div>

          <div className="flex items-center gap-1 shrink-0">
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
              className={`h-2 w-2 rounded-full shrink-0 ${
                bybitWsUp ? 'bg-semantic-green' : 'bg-semantic-red'
              }`}
            />
            {onRefreshPortfolio && (
              <button
                type="button"
                disabled={refreshingPortfolio}
                onClick={() => void onRefreshPortfolio()}
                aria-label="Refresh Bybit portfolio"
                data-testid="mobile-refresh-portfolio-btn"
                className="inline-flex items-center justify-center rounded-md text-text-secondary hover:bg-surface-hover hover:text-text-primary disabled:opacity-50 transition-colors min-h-[44px] min-w-[38px]"
              >
                <RefreshCw
                  className={`h-4 w-4 ${refreshingPortfolio ? 'animate-spin text-accent-primary' : ''}`}
                  aria-hidden="true"
                />
              </button>
            )}
            <button
              type="button"
              onClick={onOpenAuth}
              aria-label={authStatus.authenticated ? 'Controls unlocked' : 'Unlock write controls'}
              className="inline-flex items-center justify-center rounded-md text-text-secondary hover:bg-surface-hover hover:text-text-primary transition-colors min-h-[44px] min-w-[38px] -mr-1"
            >
              {authStatus.authenticated ? (
                <Unlock className="h-4 w-4 text-semantic-green" aria-hidden="true" />
              ) : (
                <Lock className="h-4 w-4 text-text-muted" aria-hidden="true" />
              )}
            </button>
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
        <main className="flex-1 w-full max-w-[1440px] mx-auto px-3 sm:px-5 py-4 pb-[calc(5rem+env(safe-area-inset-bottom,0px))] lg:pb-6 min-w-0">
          {children}
        </main>
      </div>

      {/* Mobile Fixed 5-Tab Bottom Navigation Bar */}
      <nav
        aria-label="Mobile bottom navigation"
        className="lg:hidden fixed bottom-0 left-0 right-0 z-40 border-t border-border-subtle bg-surface-elevated/95 backdrop-blur-md pb-safe"
      >
        <div className="grid grid-cols-5 h-14">
          {MOBILE_PRIMARY_IDS.map((tabId) => {
            const item = NAV_ITEMS.find((n) => n.id === tabId)!;
            const Icon = item.icon;
            const active = activeTab === item.id && !moreSheetOpen;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setMoreSheetOpen(false);
                  onSelectTab(item.id);
                }}
                aria-current={active ? 'page' : undefined}
                className={`relative flex flex-col items-center justify-center gap-1 min-h-[44px] min-w-[44px] transition-colors ${
                  active ? 'text-accent-primary' : 'text-text-muted'
                }`}
              >
                <Icon className="h-[18px] w-[18px]" />
                <span className="text-[11px] font-medium leading-none truncate">
                  {item.mobileLabel}
                </span>
              </button>
            );
          })}

          {(() => {
            const moreActive = moreSheetOpen || MOBILE_MORE_IDS.includes(activeTab);
            const pendingCount = state?.pendingProposalCount ?? 0;
            return (
              <button
                type="button"
                onClick={() => setMoreSheetOpen((open) => !open)}
                aria-expanded={moreSheetOpen}
                aria-controls="mobile-more-sheet"
                className={`relative flex flex-col items-center justify-center gap-1 min-h-[44px] min-w-[44px] transition-colors ${
                  moreActive ? 'text-accent-primary' : 'text-text-muted'
                }`}
              >
                <MoreHorizontal className="h-[18px] w-[18px]" />
                <span className="text-[11px] font-medium leading-none">More</span>
                {pendingCount > 0 && (
                  <span className="absolute top-1.5 right-3 font-mono text-[10px] font-semibold tabular-nums text-semantic-amber">
                    {pendingCount}
                  </span>
                )}
              </button>
            );
          })()}
        </div>
      </nav>

      {/* Mobile "More" Bottom Sheet Drawer */}
      {moreSheetOpen && (
        <div className="lg:hidden fixed inset-0 z-50 flex flex-col justify-end">
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-[1px]"
            aria-hidden="true"
            onClick={() => setMoreSheetOpen(false)}
          />
          <div
            id="mobile-more-sheet"
            role="dialog"
            aria-modal="true"
            aria-label="More workspace sections and controls"
            className="relative z-10 rounded-t-2xl border-t border-border-strong bg-surface-elevated px-4 pt-2.5 pb-[calc(1rem+env(safe-area-inset-bottom,0px))] shadow-2xl"
          >
            <div className="w-10 h-1 rounded-full bg-border-strong mx-auto mb-3" aria-hidden="true" />
            <div className="flex items-center justify-between gap-2 mb-2">
              <div className="min-w-0">
                <h2 className="text-sm font-semibold text-text-primary truncate">
                  Workspace &amp; Controls
                </h2>
                <p className="text-[11px] text-text-muted font-mono truncate">
                  {isConsolidated ? `All Accounts (${accounts.length})` : state?.selectedAccountName ?? 'Primary'} · {modeBadgeLabel}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setMoreSheetOpen(false)}
                aria-label="Close menu"
                className="inline-flex items-center justify-center rounded-md text-text-muted hover:text-text-primary hover:bg-surface-hover min-h-[44px] min-w-[44px]"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <div className="space-y-1">
              {MOBILE_MORE_IDS.map((tabId) => {
                const item = NAV_ITEMS.find((n) => n.id === tabId)!;
                const Icon = item.icon;
                const active = activeTab === item.id;
                const pendingCount =
                  item.id === 'ai-desk' ? (state?.pendingProposalCount ?? 0) : 0;
                const acctCount = item.id === 'accounts' ? accounts.length : 0;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      onSelectTab(item.id);
                      setMoreSheetOpen(false);
                    }}
                    aria-current={active ? 'page' : undefined}
                    className={`w-full flex items-center gap-3 rounded-lg px-3.5 py-3 text-sm font-medium transition-colors min-h-[48px] ${
                      active
                        ? 'bg-accent-primary/15 text-accent-primary'
                        : 'text-text-primary hover:bg-surface-hover'
                    }`}
                  >
                    <Icon className="h-[18px] w-[18px] shrink-0" />
                    <span className="flex-1 text-left truncate">{item.label}</span>
                    {pendingCount > 0 && (
                      <span className="font-mono text-xs font-semibold tabular-nums rounded bg-semantic-amber-muted text-semantic-amber px-2 py-0.5 shrink-0">
                        {pendingCount} pending
                      </span>
                    )}
                    {acctCount > 0 && (
                      <span className="font-mono text-xs tabular-nums text-text-muted shrink-0">
                        {acctCount}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <div className="mt-3 pt-3 border-t border-border-subtle grid grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => {
                  setMoreSheetOpen(false);
                  onOpenAuth();
                }}
                className="inline-flex items-center justify-center gap-2 rounded-lg border border-border-strong bg-surface px-3 py-2.5 text-xs font-semibold text-text-primary hover:bg-surface-hover transition-colors min-h-[48px]"
              >
                {authStatus.authenticated ? (
                  <>
                    <Unlock className="h-4 w-4 text-semantic-green shrink-0" aria-hidden="true" />
                    <span>Unlocked</span>
                  </>
                ) : (
                  <>
                    <Lock className="h-4 w-4 text-text-muted shrink-0" aria-hidden="true" />
                    <span>{authStatus.configured ? 'Unlock' : 'Claim Passcode'}</span>
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={() => {
                  setMoreSheetOpen(false);
                  onOpenKillSwitch();
                }}
                className="inline-flex items-center justify-center gap-2 rounded-lg bg-semantic-red px-3 py-2.5 text-xs font-semibold text-text-primary hover:opacity-90 transition-opacity min-h-[48px]"
              >
                <OctagonAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>Kill Switch</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
