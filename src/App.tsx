import { useCallback, useState } from 'react';
import type { TradingMode, UpdateBotConfigInput } from '../shared/schemas/trading';
import { AiDeskView } from './components/AiDeskView';
import { AuthModal } from './components/AuthModal';
import { BacktestView } from './components/BacktestView';
import { ChartsView } from './components/ChartsView';
import { KillSwitchModal } from './components/KillSwitchModal';
import { LayoutShell, type NavTabId } from './components/LayoutShell';
import { OverviewView } from './components/OverviewView';
import { RiskLogsView } from './components/RiskLogsView';
import { SleevesStrategyView } from './components/SleevesStrategyView';
import { DashboardSkeleton, ErrorRetryBanner } from './components/StateViews';
import { TradesAnalyticsView } from './components/TradesAnalyticsView';
import { useTradingSocket, type MutationResult } from './hooks/useTradingSocket';

export default function App() {
  const [activeTab, setActiveTab] = useState<NavTabId>('overview');
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [killModalOpen, setKillModalOpen] = useState(false);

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
    (patch: UpdateBotConfigInput) => guardWrite(() => socket.updateConfig(patch)),
    [guardWrite, socket]
  );

  const handleToggleSleeve = useCallback(
    (sleeveId: string, enabled: boolean) =>
      guardWrite(() => socket.toggleSleeve(sleeveId, enabled)),
    [guardWrite, socket]
  );

  const handleSwitchMode = useCallback(
    (mode: TradingMode, confirmationText?: string) =>
      guardWrite(() => socket.switchMode(mode, confirmationText)),
    [guardWrite, socket]
  );

  const handleClosePosition = useCallback(
    async (sleeveId: string) => {
      await guardWrite(() => socket.closePosition(sleeveId));
    },
    [guardWrite, socket]
  );

  const handleCancelOrder = useCallback(
    (orderId: string) => guardWrite(() => socket.cancelOrder(orderId)),
    [guardWrite, socket]
  );

  const handleSync = useCallback(
    () => guardWrite(() => socket.triggerSync()),
    [guardWrite, socket]
  );

  const handleKillSwitch = useCallback(async () => {
    await guardWrite(() => socket.triggerKillSwitch());
  }, [guardWrite, socket]);

  const handleRunAgentReview = useCallback(
    (focusPrompt?: string) => guardWrite(() => socket.runAgentReview(focusPrompt)),
    [guardWrite, socket]
  );

  const handleApproveProposal = useCallback(
    (proposalId: string) => guardWrite(() => socket.approveAgentProposal(proposalId)),
    [guardWrite, socket]
  );

  const handleRejectProposal = useCallback(
    (proposalId: string) => guardWrite(() => socket.rejectAgentProposal(proposalId)),
    [guardWrite, socket]
  );

  return (
    <LayoutShell
      activeTab={activeTab}
      onSelectTab={setActiveTab}
      state={socket.state}
      wsConnected={socket.wsConnected}
      authStatus={socket.authStatus}
      onOpenAuth={() => setAuthModalOpen(true)}
      onOpenKillSwitch={() => setKillModalOpen(true)}
    >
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
              onSync={handleSync}
              onNavigateTab={setActiveTab}
            />
          )}

          {activeTab === 'sleeves' && (
            <SleevesStrategyView
              state={socket.state}
              onUpdateConfig={handleUpdateConfig}
              onToggleSleeve={handleToggleSleeve}
            />
          )}

          {activeTab === 'charts' && <ChartsView state={socket.state} />}

          {activeTab === 'trades' && (
            <TradesAnalyticsView
              state={socket.state}
              onCancelOrder={handleCancelOrder}
            />
          )}

          {activeTab === 'backtests' && <BacktestView />}

          {activeTab === 'ai-desk' && (
            <AiDeskView
              state={socket.state}
              onRunReview={handleRunAgentReview}
              onApproveProposal={handleApproveProposal}
              onRejectProposal={handleRejectProposal}
            />
          )}

          {activeTab === 'risk' && (
            <RiskLogsView
              state={socket.state}
              authStatus={socket.authStatus}
              onOpenAuth={() => setAuthModalOpen(true)}
              onLockSession={socket.lockSession}
              onUpdateConfig={handleUpdateConfig}
              onSwitchMode={handleSwitchMode}
              onRebalance={() => guardWrite(() => socket.triggerRebalance())}
              onSync={handleSync}
              onResetBreaker={() => guardWrite(() => socket.resetDrawdownBreaker())}
              onResumeBot={() => guardWrite(() => socket.resumeBot())}
              onTriggerKillSwitch={handleKillSwitch}
            />
          )}
        </>
      ) : null}

      <AuthModal
        open={authModalOpen}
        authStatus={socket.authStatus}
        onClose={() => setAuthModalOpen(false)}
        onSubmit={socket.submitAuth}
      />

      <KillSwitchModal
        open={killModalOpen}
        mode={socket.state?.config.mode ?? 'PAPER'}
        openPositionCount={socket.state?.positions.length ?? 0}
        onClose={() => setKillModalOpen(false)}
        onConfirm={handleKillSwitch}
      />
    </LayoutShell>
  );
}
