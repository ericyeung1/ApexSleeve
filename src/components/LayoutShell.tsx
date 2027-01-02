import React, { useEffect, useState } from 'react';
import {
  BarChart3,
  Bell,
  Bot,
  CandlestickChart,
  Check,
  ChevronDown,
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
import type {
  AuthStatus,
  DashboardState,
  MarketFeedPreference,
  OrderMode,
} from '../../shared/schemas/trading';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { getMarketFeedStatusDisplay } from '../utils/botHealth';
import { formatOrderModeLabel, formatPct, formatUsdt } from '../utils/format';
import { getModeBadgeClass } from '../utils/modeStyles';

const MARKET_FEED_OPTIONS: Array<{
  value: MarketFeedPreference;
  label: string;
  description: string;
}> = [
  {
    value: 'AUTO',
    label: 'Auto (Bybit → OKX)',
    description: 'Prefer Bybit V5 WS; auto-switch to OKX V5 live if unavailable',
  },
  {
    value: 'BYBIT',
    label: 'Bybit V5 WS',
    description: 'Pin strictly to Bybit V5 WebSocket (no OKX fallback)',
  },
  {
    value: 'OKX',
    label: 'OKX V5 Live',
    description: 'Stream live USDT-Perp prices, orderbooks & candles from OKX V5',
  },
];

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
  { id: 'sleeves', label: 'Strategies', mobileLabel: 'Strategies', icon: Layers },
  { id: 'charts', label: 'Charts', mobileLabel: 'Charts', icon: CandlestickChart },
  { id: 'trades', label: 'Trades & Analytics', mobileLabel: 'Trades', icon: BarChart3 },
  { id: 'ai-desk', label: 'AI Desk', mobileLabel: 'Desk', icon: Bot },
  { id: 'risk', label: 'Risk & System Logs', mobileLabel: 'Risk', icon: ShieldAlert },
];

const MOBILE_PRIMARY_IDS: NavTabId[] = ['overview', 'sleeves', 'charts', 'trades'];
const MOBILE_MORE_IDS: NavTabId[] = ['accounts', 'ai-desk', 'risk'];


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
  switchingMarketFeed?: boolean;
  onSelectMarketFeed?: (preferredFeed: MarketFeedPreference) => Promise<{ ok: boolean; error?: string }>;
  unreadNotificationCount?: number;
  onOpenNotifications?: () => void;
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
  switchingMarketFeed = false,
  onSelectMarketFeed,
  unreadNotificationCount = 0,
  onOpenNotifications,
  onOpenAuth,
  onOpenKillSwitch,
  children,
}) => {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [moreSheetOpen, setMoreSheetOpen] = useState(false);
  const [feedMenuOpen, setFeedMenuOpen] = useState(false);
  const feedMenuRef = React.useRef<HTMLDivElement | null>(null);
  const isOnline = useOnlineStatus();

  useEffect(() => {
    if (!moreSheetOpen && !feedMenuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMoreSheetOpen(false);
        setFeedMenuOpen(false);
      }
    };
    const onMouseDown = (e: MouseEvent) => {
      if (feedMenuOpen && feedMenuRef.current && !feedMenuRef.current.contains(e.target as Node)) {
        setFeedMenuOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('mousedown', onMouseDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('mousedown', onMouseDown);
    };
  }, [moreSheetOpen, feedMenuOpen]);

  const accounts = state?.accounts ?? [];
  const isConsolidated = state?.isConsolidated ?? selectedAccountId === 'ALL';
  const mode = state?.activeAccount?.mode ?? state?.config.mode ?? 'PAPER';
  const totalEquity = state?.kpis.totalEquity ?? 0;
  const dailyPnl = state?.kpis.dailyPnl ?? 0;
  const dailyPnlPct = state?.kpis.dailyPnlPct ?? 0;
  const preferredFeed: MarketFeedPreference = state?.wsHealth.preferredFeed ?? 'AUTO';
  const feedStatus = getMarketFeedStatusDisplay(state?.wsHealth, wsConnected);
  const feedDotClass =
    feedStatus.dotTone === 'green'
      ? 'bg-semantic-green'
      : feedStatus.dotTone === 'amber'
        ? 'bg-semantic-amber'
        : 'bg-semantic-red';
  const feedTextClass =
    feedStatus.textTone === 'green'
      ? 'text-semantic-green font-medium'
      : feedStatus.textTone === 'amber'
        ? 'text-semantic-amber font-medium'
        : feedStatus.textTone === 'red'
          ? 'text-semantic-red font-medium'
          : 'text-text-muted';

  const handleChooseFeed = async (next: MarketFeedPreference) => {
    setFeedMenuOpen(false);
    if (!onSelectMarketFeed || switchingMarketFeed) return;
    await onSelectMarketFeed(next);
  };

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
        className={`hidden lg:flex lg:sticky lg:top-0 lg:h-screen lg:overflow-y-auto flex-col shrink-0 border-r border-border-subtle bg-surface-elevated transition-[width] duration-200 ${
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
                <span className="font-mono">{formatOrderModeLabel(state?.config.orderMode)}</span>
              </div>
            )}
          </div>
        )}
      </aside>

      {/* Main Column */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Desktop Sticky Top Bar */}
        <header className="hidden lg:flex sticky top-0 z-30 h-14 items-center justify-between gap-2 xl:gap-3 border-b border-border-subtle bg-surface-elevated/95 backdrop-blur-sm px-3.5 xl:px-5">
          <div className="flex items-center gap-2 xl:gap-3 min-w-0">
            <h1 className="hidden xl:block text-sm font-semibold text-text-primary whitespace-nowrap truncate">
              {activeNavTitle}
            </h1>

            {/* Account Portfolio Switcher */}
            {accounts.length > 0 && (
              <div className="flex items-center gap-1.5 min-w-0 shrink">
                <select
                  aria-label="Active portfolio account"
                  value={selectedAccountId}
                  onChange={(e) => onSelectAccount(e.target.value)}
                  className="rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-medium text-text-primary focus:border-accent-primary focus:outline-none min-h-[34px] max-w-[165px] xl:max-w-[215px]"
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

            <div ref={feedMenuRef} className="relative shrink-0">
              <button
                type="button"
                disabled={switchingMarketFeed}
                onClick={() => setFeedMenuOpen((prev) => !prev)}
                aria-haspopup="menu"
                aria-expanded={feedMenuOpen}
                aria-label={`Select public market WebSocket feed (currently ${feedStatus.label})`}
                title={`${feedStatus.title} — Click to switch WS feed`}
                data-testid="topbar-feed-status"
                className={`inline-flex items-center gap-1.5 rounded border px-2 py-1 text-xs whitespace-nowrap transition-colors min-h-[30px] disabled:opacity-60 ${
                  feedStatus.isFallback
                    ? 'border-semantic-amber/40 bg-semantic-amber-muted/25 hover:bg-semantic-amber-muted/40'
                    : feedStatus.dotTone === 'red'
                      ? 'border-semantic-red/40 bg-semantic-red-muted/20 hover:bg-semantic-red-muted/35'
                      : 'border-border-subtle bg-surface hover:bg-surface-hover'
                } ${feedTextClass}`}
              >
                <span
                  className={`h-2 w-2 rounded-full shrink-0 ${feedDotClass}`}
                  aria-hidden="true"
                />
                <span>{switchingMarketFeed ? 'Switching feed...' : feedStatus.label}</span>
                <ChevronDown className="h-3 w-3 opacity-70 shrink-0" aria-hidden="true" />
              </button>

              {feedMenuOpen && (
                <div
                  role="menu"
                  aria-label="Public market WebSocket feed options"
                  data-testid="topbar-feed-menu"
                  className="absolute left-0 top-full mt-1.5 z-50 w-72 rounded-lg border border-border-strong bg-surface-elevated p-1.5 shadow-xl space-y-1"
                >
                  <div className="px-2 py-1 border-b border-border-subtle flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold text-text-primary">
                      Public Market WS Source
                    </span>
                    <span className="font-mono text-[10px] text-text-muted">
                      {state?.wsHealth.feedSource ?? '—'}
                    </span>
                  </div>
                  {MARKET_FEED_OPTIONS.map((opt) => {
                    const isSelected = preferredFeed === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="menuitemradio"
                        aria-checked={isSelected}
                        data-testid={`topbar-feed-option-${opt.value.toLowerCase()}`}
                        onClick={() => void handleChooseFeed(opt.value)}
                        className={`w-full text-left rounded-md px-2.5 py-2 transition-colors flex items-start justify-between gap-2 ${
                          isSelected
                            ? 'bg-accent-primary/15 text-text-primary'
                            : 'text-text-secondary hover:bg-surface-hover hover:text-text-primary'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-medium leading-tight">{opt.label}</div>
                          <div className="text-[11px] text-text-muted leading-snug mt-0.5">
                            {opt.description}
                          </div>
                        </div>
                        {isSelected && (
                          <Check
                            className="h-3.5 w-3.5 text-accent-primary shrink-0 mt-0.5"
                            aria-hidden="true"
                          />
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 xl:gap-3 shrink-0">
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
                className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover disabled:opacity-50 transition-colors whitespace-nowrap min-h-[36px] min-w-[36px]"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 shrink-0 ${refreshingPortfolio ? 'animate-spin text-accent-primary' : ''}`}
                  aria-hidden="true"
                />
                <span className="hidden xl:inline">
                  {refreshingPortfolio ? 'Syncing...' : 'Refresh'}
                </span>
              </button>
            )}

            {onOpenNotifications && (
              <button
                type="button"
                onClick={onOpenNotifications}
                aria-label={
                  unreadNotificationCount > 0
                    ? `Open notifications (${unreadNotificationCount} unread)`
                    : 'Open notifications'
                }
                data-testid="topbar-notifications-btn"
                className="relative inline-flex items-center justify-center rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover transition-colors whitespace-nowrap min-h-[36px] min-w-[36px]"
              >
                <Bell className="h-3.5 w-3.5" aria-hidden="true" />
                {unreadNotificationCount > 0 && (
                  <span className="ml-1.5 font-mono text-[10px] font-semibold tabular-nums rounded bg-semantic-amber-muted text-semantic-amber px-1.5 py-0.5 leading-none">
                    {unreadNotificationCount > 99 ? '99+' : unreadNotificationCount}
                  </span>
                )}
              </button>
            )}

            <button
              type="button"
              onClick={onOpenAuth}
              title={
                authStatus.authenticated
                  ? 'Controls unlocked'
                  : authStatus.configured
                    ? 'Unlock write controls'
                    : 'Claim operator passcode'
              }
              aria-label={authStatus.authenticated ? 'Controls unlocked' : 'Unlock write controls'}
              className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-2.5 xl:px-3 py-1.5 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover transition-colors whitespace-nowrap min-h-[36px] min-w-[36px]"
            >
              {authStatus.authenticated ? (
                <>
                  <Unlock className="h-3.5 w-3.5 text-semantic-green shrink-0" aria-hidden="true" />
                  <span className="hidden xl:inline">Unlocked</span>
                </>
              ) : (
                <>
                  <Lock className="h-3.5 w-3.5 text-text-muted shrink-0" aria-hidden="true" />
                  <span className="hidden xl:inline">
                    {authStatus.configured ? 'Unlock' : 'Claim Passcode'}
                  </span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={onOpenKillSwitch}
              className="inline-flex items-center gap-1.5 rounded-md bg-semantic-red px-3 xl:px-3.5 py-1.5 text-xs font-semibold text-text-primary hover:opacity-90 transition-opacity whitespace-nowrap min-h-[36px]"
            >
              <OctagonAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>Kill Switch</span>
            </button>
          </div>
        </header>

        {/* Mobile Compact Sticky Top Header (48px + 52px bottom nav = 100px <= 15% sticky chrome) */}
        <header className="lg:hidden sticky top-0 z-30 h-12 border-b border-border-subtle bg-surface-elevated/95 backdrop-blur-sm px-2.5 flex items-center justify-between gap-1.5">
          <div className="flex items-center gap-1.5 min-w-0 flex-1">
            {accounts.length > 0 ? (
              <select
                aria-label="Active portfolio account"
                value={selectedAccountId}
                onChange={(e) => onSelectAccount(e.target.value)}
                className="rounded-md border border-border-strong bg-surface px-2 py-1 text-xs font-medium text-text-primary focus:border-accent-primary focus:outline-none min-h-[36px] max-w-[116px] sm:max-w-[160px] truncate"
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
            <span className="font-mono text-xs font-semibold tabular-nums text-text-primary whitespace-nowrap truncate">
              {formatUsdt(totalEquity)}
            </span>
          </div>

          <div className="flex items-center gap-0.5 sm:gap-1 shrink-0">
            <span
              className={`hidden sm:inline font-mono text-[11px] font-medium tabular-nums whitespace-nowrap mr-1 ${
                dailyPnl >= 0 ? 'text-semantic-green' : 'text-semantic-red'
              }`}
            >
              {formatPct(dailyPnlPct)}
            </span>
            <button
              type="button"
              onClick={() => setMoreSheetOpen(true)}
              title={`${feedStatus.title} — Tap to configure WS feed`}
              aria-label={`${feedStatus.label} — configure feed`}
              className={`hidden sm:inline-flex items-center gap-1 rounded border px-1.5 py-1 font-mono text-[10px] font-semibold whitespace-nowrap shrink-0 min-h-[32px] mr-0.5 ${
                feedStatus.isOkxFallback
                  ? feedStatus.isFallback
                    ? 'border-semantic-amber/40 bg-semantic-amber-muted/25 text-semantic-amber'
                    : 'border-semantic-green/40 bg-semantic-green-muted/20 text-semantic-green'
                  : feedStatus.dotTone === 'red'
                    ? 'border-semantic-red/40 bg-semantic-red-muted/20 text-semantic-red'
                    : 'border-border-subtle bg-surface text-text-secondary'
              }`}
            >
              <span className={`h-1.5 w-1.5 rounded-full shrink-0 ${feedDotClass}`} aria-hidden="true" />
              <span>{feedStatus.isOkxFallback ? 'OKX' : 'WS'}</span>
            </button>
            {onRefreshPortfolio && (
              <button
                type="button"
                disabled={refreshingPortfolio}
                onClick={() => void onRefreshPortfolio()}
                aria-label="Refresh Bybit portfolio"
                data-testid="mobile-refresh-portfolio-btn"
                className="inline-flex items-center justify-center rounded-md text-text-secondary hover:bg-surface-hover hover:text-text-primary disabled:opacity-50 transition-colors min-h-[44px] min-w-[44px]"
              >
                <RefreshCw
                  className={`h-4 w-4 ${refreshingPortfolio ? 'animate-spin text-accent-primary' : ''}`}
                  aria-hidden="true"
                />
              </button>
            )}
            {onOpenNotifications && (
              <button
                type="button"
                onClick={onOpenNotifications}
                aria-label={
                  unreadNotificationCount > 0
                    ? `Open notifications (${unreadNotificationCount} unread)`
                    : 'Open notifications'
                }
                data-testid="mobile-notifications-btn"
                className="relative inline-flex items-center justify-center rounded-md text-text-secondary hover:bg-surface-hover hover:text-text-primary transition-colors min-h-[44px] min-w-[44px]"
              >
                <Bell className="h-4 w-4" aria-hidden="true" />
                {unreadNotificationCount > 0 && (
                  <span className="absolute top-1.5 right-1.5 min-w-[14px] h-[14px] rounded-full bg-semantic-amber px-1 font-mono text-[9px] font-bold text-surface flex items-center justify-center tabular-nums">
                    {unreadNotificationCount > 9 ? '9+' : unreadNotificationCount}
                  </span>
                )}
              </button>
            )}
            <button
              type="button"
              onClick={onOpenAuth}
              aria-label={authStatus.authenticated ? 'Controls unlocked' : 'Unlock write controls'}
              className="inline-flex items-center justify-center rounded-md text-text-secondary hover:bg-surface-hover hover:text-text-primary transition-colors min-h-[44px] min-w-[44px] -mr-1.5"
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
        <main className="flex-1 w-full max-w-[1440px] mx-auto px-3 sm:px-5 py-4 pb-[calc(4.75rem+env(safe-area-inset-bottom,0px))] lg:pb-6 min-w-0">
          {children}
        </main>
      </div>

      {/* Mobile Fixed 5-Tab Bottom Navigation Bar */}
      <nav
        aria-label="Mobile bottom navigation"
        className="lg:hidden fixed bottom-0 left-0 right-0 z-40 border-t border-border-subtle bg-surface-elevated/95 backdrop-blur-md pb-safe"
      >
        <div className="grid grid-cols-5 h-[52px]">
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

            {/* Mobile Market Data Feed Switcher */}
            <div className="mt-3 pt-3 border-t border-border-subtle space-y-2">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="font-medium text-text-muted">Public Market WS Feed</span>
                <span className={`inline-flex items-center gap-1.5 font-mono font-medium ${feedTextClass}`}>
                  <span className={`h-1.5 w-1.5 rounded-full ${feedDotClass}`} aria-hidden="true" />
                  <span>{switchingMarketFeed ? 'Switching...' : feedStatus.label}</span>
                </span>
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                {MARKET_FEED_OPTIONS.map((opt) => {
                  const isSelected = preferredFeed === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      disabled={switchingMarketFeed}
                      onClick={() => void handleChooseFeed(opt.value)}
                      className={`rounded-md border px-2 py-2 text-[11px] font-medium transition-colors min-h-[40px] disabled:opacity-50 ${
                        isSelected
                          ? 'border-accent-primary bg-accent-primary/15 text-text-primary'
                          : 'border-border-subtle bg-surface text-text-secondary hover:bg-surface-hover'
                      }`}
                    >
                      {opt.value === 'AUTO' ? 'Auto' : opt.value === 'BYBIT' ? 'Bybit' : 'OKX'}
                    </button>
                  );
                })}
              </div>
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
