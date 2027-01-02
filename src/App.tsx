import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { BellRing, X } from 'lucide-react';
import type {
  CreateAlertRuleInput,
  CreateBybitAccountInput,
  ManualOrderInput,
  MarketFeedPreference,
  TradingMode,
  UpdateAiDeskScheduleInput,
  UpdateAlertRuleInput,
  UpdateBotConfigInput,
  UpdateBybitAccountInput,
  UpdateNotificationSettingsInput,
  UpdatePositionStopsInput,
  UpdateTradeJournalInput,
} from '../shared/schemas/trading';
import type { UtaPortfolioStateResponse } from '../shared/schemas/utaPortfolioSpec';
import { AccountsView } from './components/AccountsView';
import { AiDeskView } from './components/AiDeskView';
import { AuthModal } from './components/AuthModal';
import { ChartsView } from './components/ChartsView';
import { KillSwitchModal } from './components/KillSwitchModal';
import { LayoutShell, type NavTabId } from './components/LayoutShell';
import { NotificationDrawer } from './components/NotificationDrawer';
import { OverviewView } from './components/OverviewView';
import { RiskLogsView } from './components/RiskLogsView';
import { SleevesStrategyView } from './components/SleevesStrategyView';
import { DashboardSkeleton, ErrorRetryBanner } from './components/StateViews';
import { StrategyFollowHub } from './components/StrategyFollowHub';
import { TradesAnalyticsView } from './components/TradesAnalyticsView';
import { useTradingSocket, type MutationResult } from './hooks/useTradingSocket';
import {
  evaluateSingleStrategyHealth,
  evaluateUtaPortfolioHealth,
  getHealthDotClass,
  getHealthShortLabel,
  getHealthTextClass,
  type BotHealthLevel,
} from './utils/botHealth';

const UtaPortfolioView = lazy(() =>
  import('./components/UtaPortfolioView').then((mod) => ({ default: mod.UtaPortfolioView }))
);

type StrategyWorkspaceMode = 'follow' | 'single' | 'portfolio';
type StrategyWorkspaceSubTab = 'monitor' | 'setup' | 'activity';

export default function App() {
  const [activeTab, setActiveTab] = useState<NavTabId>('overview');
  const [strategyEngineTab, setStrategyEngineTab] = useState<StrategyWorkspaceMode>('follow');
  const [sleevesInitialTab, setSleevesInitialTab] = useState<StrategyWorkspaceSubTab>('monitor');
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [killModalOpen, setKillModalOpen] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [refreshingPortfolio, setRefreshingPortfolio] = useState(false);
  const [switchingMarketFeed, setSwitchingMarketFeed] = useState(false);
  const [utaState, setUtaState] = useState<UtaPortfolioStateResponse | null>(null);
  const [utaHealthLevel, setUtaHealthLevel] = useState<BotHealthLevel | null>(null);
  const [singleHealthOverride, setSingleHealthOverride] = useState<BotHealthLevel | null>(null);

  const socket = useTradingSocket();

  const guardWrite = useCallback(
    async <T,>(action: () => Promise<MutationResult<T>>): Promise<MutationResult<T>> => {
      const res = await action();
      if (res.needsAuth) {
        setAuthModalOpen(true);
      }
      return res;
    },
    []
  );

  const handleUpdateConfig = useCallback(
    (patch: UpdateBotConfigInput, accountId?: string) =>
      guardWrite(() => socket.updateConfig(patch, accountId)),
    [guardWrite, socket]
  );

  const handleToggleSleeve = useCallback(
    (sleeveId: string, enabled: boolean, accountId?: string) =>
      guardWrite(() => socket.toggleSleeve(sleeveId, enabled, accountId)),
    [guardWrite, socket]
  );

  const handleSwitchMode = useCallback(
    (mode: TradingMode, confirmationText?: string, accountId?: string) =>
      guardWrite(() => socket.switchMode(mode, confirmationText, accountId)),
    [guardWrite, socket]
  );

  const handleClosePosition = useCallback(
    async (sleeveId: string, accountId?: string) => {
      await guardWrite(() => socket.closePosition(sleeveId, accountId));
    },
    [guardWrite, socket]
  );

  const handlePartialClosePosition = useCallback(
    (sleeveId: string, closePct: number, accountId?: string) =>
      guardWrite(() => socket.partialClosePosition(sleeveId, closePct, accountId)),
    [guardWrite, socket]
  );

  const handlePlaceManualOrder = useCallback(
    (input: ManualOrderInput, accountId?: string) =>
      guardWrite(() => socket.placeManualOrder(input, accountId)),
    [guardWrite, socket]
  );

  const handleUpdatePositionStops = useCallback(
    (sleeveId: string, input: UpdatePositionStopsInput, accountId?: string) =>
      guardWrite(() => socket.updatePositionStops(sleeveId, input, accountId)),
    [guardWrite, socket]
  );

  const handleTestAlert = useCallback(
    (discordWebhookUrl?: string, accountId?: string) =>
      guardWrite(() => socket.testAlert(discordWebhookUrl, accountId)),
    [guardWrite, socket]
  );

  const handleCreateAlertRule = useCallback(
    (input: CreateAlertRuleInput, accountId?: string) =>
      guardWrite(() => socket.createAlertRule(input, accountId)),
    [guardWrite, socket]
  );

  const handleUpdateAlertRule = useCallback(
    (ruleId: string, patch: UpdateAlertRuleInput) =>
      guardWrite(() => socket.updateAlertRule(ruleId, patch)),
    [guardWrite, socket]
  );

  const handleDeleteAlertRule = useCallback(
    (ruleId: string) => guardWrite(() => socket.deleteAlertRule(ruleId)),
    [guardWrite, socket]
  );

  const handleCancelOrder = useCallback(
    (orderId: string, accountId?: string) =>
      guardWrite(() => socket.cancelOrder(orderId, accountId)),
    [guardWrite, socket]
  );

  const handleSync = useCallback(
    (accountId?: string) => guardWrite(() => socket.triggerSync(accountId)),
    [guardWrite, socket]
  );

  const handleSelectMarketFeed = useCallback(
    async (preferredFeed: MarketFeedPreference) => {
      setSwitchingMarketFeed(true);
      try {
        return await guardWrite(() => socket.selectMarketFeed(preferredFeed));
      } finally {
        setSwitchingMarketFeed(false);
      }
    },
    [guardWrite, socket]
  );

  const handleKillSwitch = useCallback(
    () => guardWrite(() => socket.triggerKillSwitch()),
    [guardWrite, socket]
  );

  const handleRunAgentReview = useCallback(
    (focusPrompt?: string, accountId?: string, includeUta = true) =>
      guardWrite(() => socket.runAgentReview(focusPrompt, accountId, includeUta)),
    [guardWrite, socket]
  );

  const handleUpdateAiDeskSchedule = useCallback(
    (input: UpdateAiDeskScheduleInput, accountId?: string) =>
      guardWrite(() => socket.updateAiDeskSchedule(input, accountId)),
    [guardWrite, socket]
  );

  const handleDispatchAiDeskBriefing = useCallback(
    (runId: string, accountId?: string) =>
      guardWrite(() => socket.dispatchAiDeskBriefing(runId, accountId)),
    [guardWrite, socket]
  );

  const handleUpdateNotificationSettings = useCallback(
    (input: UpdateNotificationSettingsInput) =>
      guardWrite(() => socket.updateNotificationSettings(input)),
    [guardWrite, socket]
  );

  const handleMarkNotificationRead = useCallback(
    (id: string) => guardWrite(() => socket.markNotificationRead(id)),
    [guardWrite, socket]
  );

  const handleMarkAllNotificationsRead = useCallback(
    () => guardWrite(() => socket.markAllNotificationsRead()),
    [guardWrite, socket]
  );

  const handleClearNotifications = useCallback(
    () => guardWrite(() => socket.clearNotifications()),
    [guardWrite, socket]
  );

  const handleSaveTradeJournal = useCallback(
    (tradeId: string, input: UpdateTradeJournalInput) =>
      guardWrite(() => socket.saveTradeJournal(tradeId, input)),
    [guardWrite, socket]
  );

  const handleApproveProposal = useCallback(
    (proposalId: string, accountId?: string) =>
      guardWrite(() => socket.approveAgentProposal(proposalId, accountId)),
    [guardWrite, socket]
  );

  const handleRejectProposal = useCallback(
    (proposalId: string, accountId?: string) =>
      guardWrite(() => socket.rejectAgentProposal(proposalId, accountId)),
    [guardWrite, socket]
  );

  const handleCreateAccount = useCallback(
    (input: CreateBybitAccountInput) => guardWrite(() => socket.createAccount(input)),
    [guardWrite, socket]
  );

  const handleUpdateAccount = useCallback(
    (accountId: string, input: UpdateBybitAccountInput) =>
      guardWrite(() => socket.updateAccount(accountId, input)),
    [guardWrite, socket]
  );

  const handleDeleteAccount = useCallback(
    (accountId: string) => guardWrite(() => socket.deleteAccount(accountId)),
    [guardWrite, socket]
  );

  const handleTestAccountConnection = useCallback(
    (accountId: string) => guardWrite(() => socket.testAccountConnection(accountId)),
    [guardWrite, socket]
  );

  const handleRefreshPortfolio = useCallback(
    async (accountId?: string) => {
      setRefreshingPortfolio(true);
      try {
        return await guardWrite(() => socket.refreshAccountPortfolio(accountId));
      } finally {
        setRefreshingPortfolio(false);
      }
    },
    [guardWrite, socket]
  );

  const handleToggleAccountPause = useCallback(
    (accountId: string, paused: boolean) =>
      guardWrite(() => socket.toggleAccountPause(accountId, paused)),
    [guardWrite, socket]
  );

  const handleCopyStrategyFrom = useCallback(
    (targetAccountId: string, sourceAccountId: string) =>
      guardWrite(() => socket.copyStrategyFrom(targetAccountId, sourceAccountId)),
    [guardWrite, socket]
  );

  const handleResetPaperAccount = useCallback(
    (accountId: string) => guardWrite(() => socket.resetPaperAccount(accountId)),
    [guardWrite, socket]
  );

  const handleValidateStrategySpec = useCallback(
    (specJson: string) => guardWrite(() => socket.validateStrategySpec(specJson)),
    [guardWrite, socket]
  );

  const handleUploadStrategySpec = useCallback(
    (specJson: string) => guardWrite(() => socket.uploadStrategySpec(specJson)),
    [guardWrite, socket]
  );

  const handleUpdateStrategySpec = useCallback(
    (id: string, specJson: string) => guardWrite(() => socket.updateStrategySpec(id, specJson)),
    [guardWrite, socket]
  );

  const handleActivateStrategySpec = useCallback(
    (
      id: string,
      accountId?: string,
      options?: { executeInitialSpotRebalance?: boolean }
    ) => guardWrite(() => socket.activateStrategySpec(id, accountId, options)),
    [guardWrite, socket]
  );

  const handleSyncAccountToStrategy = useCallback(
    (accountId: string, options?: { executeInitialSpotRebalance?: boolean }) =>
      guardWrite(() => socket.syncAccountToStrategy(accountId, options)),
    [guardWrite, socket]
  );

  const handleDeactivateStrategySpec = useCallback(
    (id: string, accountId?: string) =>
      guardWrite(() => socket.deactivateStrategySpec(id, accountId)),
    [guardWrite, socket]
  );

  const handleDeleteStrategySpec = useCallback(
    (id: string) => guardWrite(() => socket.deleteStrategySpec(id)),
    [guardWrite, socket]
  );

  const handleLabWriteRequest = useCallback(
    <T,>(
      url: string,
      method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
      body?: Record<string, unknown>
    ) => guardWrite(() => socket.authorizedRequest<T>(url, method, body)),
    [guardWrite, socket]
  );

  const handleUtaAuthorizedGet = useCallback(
    <T,>(url: string) => socket.authorizedRequest<T>(url, 'GET'),
    [socket.authorizedRequest]
  );

  const handleResumeBot = useCallback(
    () => guardWrite(() => socket.resumeBot()),
    [guardWrite, socket]
  );

  const computedSingleHealthLevel = useMemo(
    () => (socket.state ? evaluateSingleStrategyHealth(socket.state).level : null),
    [socket.state]
  );
  const singleHealthLevel = singleHealthOverride ?? computedSingleHealthLevel;

  // Fetch UTA portfolio state & health dot when the Strategies workspace opens
  useEffect(() => {
    if (activeTab !== 'sleeves') return;
    let cancelled = false;
    void handleUtaAuthorizedGet<UtaPortfolioStateResponse>('/api/uta-portfolio/state').then(
      (res) => {
        if (cancelled) return;
        if (res.ok && res.data) {
          setUtaState(res.data);
          setUtaHealthLevel(evaluateUtaPortfolioHealth(res.data, false).level);
        } else if (res.needsAuth) {
          setUtaHealthLevel(null);
        }
      }
    );
    return () => {
      cancelled = true;
    };
  }, [activeTab, socket.authStatus.authenticated, handleUtaAuthorizedGet]);

  const handleUtaStateUpdated = useCallback((next: UtaPortfolioStateResponse) => {
    setUtaState(next);
    setUtaHealthLevel(evaluateUtaPortfolioHealth(next, false).level);
  }, []);

  // Keep App-level UTA state & health dot synchronized with live WebSocket broadcasts
  useEffect(() => {
    if (!socket.liveUtaState) return;
    setUtaState(socket.liveUtaState);
    setUtaHealthLevel(evaluateUtaPortfolioHealth(socket.liveUtaState, false).level);
  }, [socket.liveUtaState]);

  const handleSendDigest = useCallback(
    (accountId?: string) =>
      guardWrite(() =>
        socket.authorizedRequest<{ ok: boolean; sent: boolean; message: string }>(
          '/api/portfolio/send-digest',
          'POST',
          accountId ? { accountId } : { accountId: socket.selectedAccountId }
        )
      ),
    [guardWrite, socket]
  );

  const handleTriggerScanSnapshot = useCallback(
    (accountId?: string) => guardWrite(() => socket.triggerStrategyScanSnapshot(accountId)),
    [guardWrite, socket]
  );

  const handleSelectNavTab = useCallback((tab: NavTabId) => {
    setSleevesInitialTab('monitor');
    setActiveTab(tab);
  }, []);

  const handleNavigateFromAccounts = useCallback(
    (tab: NavTabId) => {
      if (tab === 'sleeves') {
        setStrategyEngineTab('follow');
      }
      handleSelectNavTab(tab);
    },
    [handleSelectNavTab]
  );

  const handleOpenStrategyWorkspace = useCallback(
    (engine: 'single' | 'portfolio', tab: 'monitor' | 'setup' = 'monitor') => {
      setSleevesInitialTab(tab);
      setStrategyEngineTab(engine);
    },
    []
  );

  const handleOpenFullHistory = useCallback((engine: 'single' | 'portfolio') => {
    setStrategyEngineTab(engine);
    setSleevesInitialTab('activity');
    setActiveTab('sleeves');
  }, []);

  return (
    <LayoutShell
      activeTab={activeTab}
      onSelectTab={handleSelectNavTab}
      selectedAccountId={socket.selectedAccountId}
      onSelectAccount={socket.selectAccount}
      state={socket.state}
      wsConnected={socket.wsConnected}
      authStatus={socket.authStatus}
      refreshingPortfolio={refreshingPortfolio}
      onRefreshPortfolio={() => handleRefreshPortfolio(socket.selectedAccountId)}
      switchingMarketFeed={switchingMarketFeed}
      onSelectMarketFeed={handleSelectMarketFeed}
      unreadNotificationCount={socket.state?.unreadNotificationCount ?? 0}
      onOpenNotifications={() => setNotificationsOpen(true)}
      onOpenAuth={() => setAuthModalOpen(true)}
      onOpenKillSwitch={() => setKillModalOpen(true)}
    >
      {socket.alertBanner && (
        <div
          role="alert"
          className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-semantic-amber/50 bg-semantic-amber-muted/40 px-4 py-2.5 text-xs text-semantic-amber"
        >
          <div className="flex items-center gap-2 min-w-0">
            <BellRing className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="font-mono break-words">{socket.alertBanner.message}</span>
          </div>
          <button
            type="button"
            aria-label="Dismiss alert notification"
            onClick={socket.dismissAlertBanner}
            className="rounded p-1 hover:bg-surface-hover shrink-0"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      {socket.loading && !socket.state ? (
        <DashboardSkeleton />
      ) : socket.error && !socket.state ? (
        <ErrorRetryBanner
          title="Unable to reach ApexSleeve backend"
          message={socket.error}
          onRetry={socket.retry}
        />
      ) : socket.state ? (
        <>
          {socket.error && (
            <div className="mb-4">
              <ErrorRetryBanner message={socket.error} onRetry={socket.retry} />
            </div>
          )}

          {activeTab === 'overview' && (
            <OverviewView
              state={socket.state}
              onClosePosition={handleClosePosition}
              onPartialClosePosition={handlePartialClosePosition}
              onPlaceManualOrder={handlePlaceManualOrder}
              onUpdatePositionStops={handleUpdatePositionStops}
              onSync={handleSync}
              onRefreshPortfolio={handleRefreshPortfolio}
              refreshingPortfolio={refreshingPortfolio}
              onSelectAccount={socket.selectAccount}
              onNavigateTab={handleSelectNavTab}
              latestStrategyAction={socket.latestStrategyAction}
              onTriggerScanSnapshot={handleTriggerScanSnapshot}
              onOpenFullHistory={handleOpenFullHistory}
              authStatus={socket.authStatus}
              onAuthorizedGet={handleUtaAuthorizedGet}
            />
          )}

          {activeTab === 'accounts' && (
            <AccountsView
              state={socket.state}
              onSelectAccount={socket.selectAccount}
              onNavigateTab={handleNavigateFromAccounts}
              onCreateAccount={handleCreateAccount}
              onUpdateAccount={handleUpdateAccount}
              onDeleteAccount={handleDeleteAccount}
              onTestConnection={handleTestAccountConnection}
              onRefreshPortfolio={handleRefreshPortfolio}
              onTogglePause={handleToggleAccountPause}
              onResetPaper={handleResetPaperAccount}
              onAuthorizedGet={handleUtaAuthorizedGet}
            />
          )}

          {activeTab === 'sleeves' && (
            <div className="space-y-4">
              {/* Unified Strategy Workspace Switcher */}
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5 border-b border-border-subtle pb-3">
                <div
                  role="tablist"
                  aria-label="Strategy workspace mode"
                  className="grid grid-cols-3 sm:inline-flex w-full sm:w-auto items-center gap-1 rounded-lg border border-border-subtle bg-surface-elevated p-1"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={strategyEngineTab === 'follow'}
                    data-testid="engine-family-follow"
                    onClick={() => setStrategyEngineTab('follow')}
                    className={`inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap min-h-[40px] sm:min-h-[38px] ${
                      strategyEngineTab === 'follow'
                        ? 'bg-accent-primary text-white'
                        : 'text-text-secondary hover:text-text-primary hover:bg-surface-hover'
                    }`}
                  >
                    <span className="sm:hidden">Follow</span>
                    <span className="hidden sm:inline">Follow Strategy</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={strategyEngineTab === 'single'}
                    data-testid="engine-family-single"
                    onClick={() => {
                      setSleevesInitialTab('monitor');
                      setStrategyEngineTab('single');
                    }}
                    className={`inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap min-h-[40px] sm:min-h-[38px] ${
                      strategyEngineTab === 'single'
                        ? 'bg-accent-primary text-white'
                        : 'text-text-secondary hover:text-text-primary hover:bg-surface-hover'
                    }`}
                  >
                    {singleHealthLevel && (
                      <span
                        title={`Single-Strategy: ${getHealthShortLabel(singleHealthLevel)}`}
                        aria-label={`Single-Strategy status: ${getHealthShortLabel(singleHealthLevel)}`}
                        className={`h-2 w-2 rounded-full shrink-0 ${
                          strategyEngineTab === 'single' && singleHealthLevel === 'HEALTHY'
                            ? 'bg-white'
                            : getHealthDotClass(singleHealthLevel)
                        }`}
                      />
                    )}
                    <span className="sm:hidden">Single</span>
                    <span className="hidden sm:inline">Single-Strategy</span>
                    {singleHealthLevel && (
                      <span
                        className={`hidden md:inline font-mono text-[10px] ${
                          strategyEngineTab === 'single'
                            ? 'text-white/85'
                            : getHealthTextClass(singleHealthLevel)
                        }`}
                      >
                        {getHealthShortLabel(singleHealthLevel)}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={strategyEngineTab === 'portfolio'}
                    data-testid="engine-family-portfolio"
                    onClick={() => {
                      setSleevesInitialTab('monitor');
                      setStrategyEngineTab('portfolio');
                    }}
                    className={`inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap min-h-[40px] sm:min-h-[38px] ${
                      strategyEngineTab === 'portfolio'
                        ? 'bg-accent-primary text-white'
                        : 'text-text-secondary hover:text-text-primary hover:bg-surface-hover'
                    }`}
                  >
                    {utaHealthLevel && (
                      <span
                        title={`Multi-Sleeve: ${getHealthShortLabel(utaHealthLevel)}`}
                        aria-label={`Multi-Sleeve status: ${getHealthShortLabel(utaHealthLevel)}`}
                        className={`h-2 w-2 rounded-full shrink-0 ${
                          strategyEngineTab === 'portfolio' && utaHealthLevel === 'HEALTHY'
                            ? 'bg-white'
                            : getHealthDotClass(utaHealthLevel)
                        }`}
                      />
                    )}
                    <span className="sm:hidden">Portfolio</span>
                    <span className="hidden sm:inline">Multi-Sleeve Portfolio</span>
                    {utaHealthLevel && (
                      <span
                        className={`hidden md:inline font-mono text-[10px] ${
                          strategyEngineTab === 'portfolio'
                            ? 'text-white/85'
                            : getHealthTextClass(utaHealthLevel)
                        }`}
                      >
                        {getHealthShortLabel(utaHealthLevel)}
                      </span>
                    )}
                  </button>
                </div>

                <p className="text-xs text-text-muted truncate">
                  {strategyEngineTab === 'follow'
                    ? 'Browse all strategies and follow in 2 steps'
                    : strategyEngineTab === 'single'
                      ? 'Advanced single-strategy monitor, parameters & lab'
                      : 'Advanced 7-engine multi-sleeve portfolio workspace'}
                </p>
              </div>

              {strategyEngineTab === 'follow' ? (
                <StrategyFollowHub
                  state={socket.state}
                  utaState={utaState}
                  authStatus={socket.authStatus}
                  onSelectAccount={socket.selectAccount}
                  onUpdateConfig={handleUpdateConfig}
                  onUploadStrategySpec={handleUploadStrategySpec}
                  onUpdateStrategySpec={handleUpdateStrategySpec}
                  onActivateStrategySpec={handleActivateStrategySpec}
                  onDeactivateStrategySpec={handleDeactivateStrategySpec}
                  onToggleAccountPause={handleToggleAccountPause}
                  onUtaWriteRequest={handleLabWriteRequest}
                  onUtaStateUpdated={handleUtaStateUpdated}
                  onOpenWorkspace={handleOpenStrategyWorkspace}
                />
              ) : strategyEngineTab === 'single' ? (
                <SleevesStrategyView
                  state={socket.state}
                  onSelectAccount={socket.selectAccount}
                  onUpdateConfig={handleUpdateConfig}
                  onToggleSleeve={handleToggleSleeve}
                  onCopyStrategyFrom={handleCopyStrategyFrom}
                  onValidateStrategySpec={handleValidateStrategySpec as never}
                  onUploadStrategySpec={handleUploadStrategySpec}
                  onUpdateStrategySpec={handleUpdateStrategySpec}
                  onActivateStrategySpec={handleActivateStrategySpec}
                  onDeactivateStrategySpec={handleDeactivateStrategySpec}
                  onDeleteStrategySpec={handleDeleteStrategySpec}
                  onSyncAccountToStrategy={handleSyncAccountToStrategy}
                  onLabWriteRequest={handleLabWriteRequest}
                  latestStrategyAction={socket.latestStrategyAction}
                  onTriggerScanSnapshot={handleTriggerScanSnapshot}
                  onResumeBot={handleResumeBot}
                  onSync={handleSync}
                  onNavigateTab={handleSelectNavTab}
                  onHealthChange={setSingleHealthOverride}
                  initialWorkspaceTab={sleevesInitialTab}
                />
              ) : (
                <Suspense fallback={<DashboardSkeleton />}>
                  <UtaPortfolioView
                    onAuthorizedRequest={handleLabWriteRequest}
                    onAuthorizedGet={handleUtaAuthorizedGet}
                    authStatus={socket.authStatus}
                    onOpenAuth={() => setAuthModalOpen(true)}
                    initialSubTab={sleevesInitialTab}
                    onHealthChange={setUtaHealthLevel}
                    customStrategies={socket.state.customStrategies ?? []}
                    onSwitchToSingleStrategy={() => setStrategyEngineTab('single')}
                    liveUtaState={socket.liveUtaState}
                    utaActionSeq={socket.utaActionSeq}
                  />
                </Suspense>
              )}
            </div>
          )}

          {activeTab === 'charts' && <ChartsView state={socket.state} />}

          {activeTab === 'trades' && (
            <TradesAnalyticsView
              state={socket.state}
              onCancelOrder={handleCancelOrder}
              onFetchFilteredTrades={socket.fetchFilteredTrades}
              onSaveTradeJournal={handleSaveTradeJournal}
            />
          )}

          {activeTab === 'ai-desk' && (
            <AiDeskView
              state={socket.state}
              onSelectAccount={socket.selectAccount}
              onRunReview={handleRunAgentReview}
              onApproveProposal={handleApproveProposal}
              onRejectProposal={handleRejectProposal}
              onFetchSchedule={socket.fetchAiDeskSchedule}
              onUpdateSchedule={handleUpdateAiDeskSchedule}
              onDispatchBriefing={handleDispatchAiDeskBriefing}
            />
          )}

          {activeTab === 'risk' && (
            <RiskLogsView
              state={socket.state}
              authStatus={socket.authStatus}
              onSelectAccount={socket.selectAccount}
              onOpenAuth={() => setAuthModalOpen(true)}
              onLockSession={socket.lockSession}
              onUpdateConfig={handleUpdateConfig}
              onTestAlert={handleTestAlert}
              onSendDigest={handleSendDigest}
              onFetchNotificationSettings={socket.fetchNotificationSettings}
              onUpdateNotificationSettings={handleUpdateNotificationSettings}
              onCreateAlertRule={handleCreateAlertRule}
              onUpdateAlertRule={handleUpdateAlertRule}
              onDeleteAlertRule={handleDeleteAlertRule}
              onSwitchMode={handleSwitchMode}
              onRebalance={() => guardWrite(() => socket.triggerRebalance())}
              onSync={handleSync}
              onSelectMarketFeed={handleSelectMarketFeed}
              switchingMarketFeed={switchingMarketFeed}
              onResetBreaker={() => guardWrite(() => socket.resetDrawdownBreaker())}
              onResumeBot={() => guardWrite(() => socket.resumeBot())}
              onTriggerKillSwitch={handleKillSwitch}
            />
          )}
        </>
      ) : null}

      <NotificationDrawer
        open={notificationsOpen}
        onClose={() => setNotificationsOpen(false)}
        unreadCount={socket.state?.unreadNotificationCount ?? 0}
        latestNotification={socket.latestNotification}
        onFetchNotifications={socket.fetchNotifications}
        onMarkRead={handleMarkNotificationRead}
        onMarkAllRead={handleMarkAllNotificationsRead}
        onClearHistory={handleClearNotifications}
      />

      <AuthModal
        open={authModalOpen}
        authStatus={socket.authStatus}
        onClose={() => setAuthModalOpen(false)}
        onSubmit={socket.submitAuth}
      />

      <KillSwitchModal
        open={killModalOpen}
        mode={socket.state?.config.mode ?? 'PAPER'}
        scopeLabel={socket.state?.selectedAccountName ?? 'All Accounts'}
        openPositionCount={socket.state?.positions.length ?? 0}
        onClose={() => setKillModalOpen(false)}
        onConfirm={handleKillSwitch}
      />
    </LayoutShell>
  );
}
