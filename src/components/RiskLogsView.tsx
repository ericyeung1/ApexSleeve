import React, { useEffect, useMemo, useState } from 'react';
import {
  Download,
  Lock,
  OctagonAlert,
  Play,
  RefreshCw,
  Scale,
  ShieldAlert,
  Unlock,
} from 'lucide-react';
import type {
  AuthStatus,
  DashboardState,
  SystemLogLevel,
  TradingMode,
  UpdateBotConfigInput,
} from '../../shared/schemas/trading';
import { usePWAInstall } from '../hooks/usePWAInstall';
import { formatDateTime, formatShortTime, formatUsdt } from '../utils/format';

interface RiskLogsViewProps {
  state: DashboardState;
  authStatus: AuthStatus;
  onOpenAuth: () => void;
  onLockSession: () => void;
  onUpdateConfig: (patch: UpdateBotConfigInput) => Promise<{ ok: boolean; error?: string }>;
  onSwitchMode: (
    mode: TradingMode,
    confirmationText?: string
  ) => Promise<{ ok: boolean; error?: string }>;
  onRebalance: () => Promise<{ ok: boolean; error?: string }>;
  onSync: () => Promise<{ ok: boolean; error?: string }>;
  onResetBreaker: () => Promise<{ ok: boolean; error?: string }>;
  onResumeBot: () => Promise<{ ok: boolean; error?: string }>;
  onTriggerKillSwitch: () => Promise<void>;
}

export const RiskLogsView: React.FC<RiskLogsViewProps> = ({
  state,
  authStatus,
  onOpenAuth,
  onLockSession,
  onUpdateConfig,
  onSwitchMode,
  onRebalance,
  onSync,
  onResetBreaker,
  onResumeBot,
  onTriggerKillSwitch,
}) => {
  const { config, wsHealth, wallet, recentLogs, positions } = state;
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();

  const [maxDailyDrawdownPct, setMaxDailyDrawdownPct] = useState(config.maxDailyDrawdownPct);
  const [maxGrossLeverageCap, setMaxGrossLeverageCap] = useState(config.maxGrossLeverageCap);
  const [discordWebhookUrl, setDiscordWebhookUrl] = useState(config.discordWebhookUrl);
  const [mainnetConfirmOpen, setMainnetConfirmOpen] = useState(false);
  const [mainnetText, setMainnetText] = useState('');
  const [logLevelFilter, setLogLevelFilter] = useState<'ALL' | SystemLogLevel>('ALL');
  const [statusMsg, setStatusMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [showIOSGuide, setShowIOSGuide] = useState(false);

  // Mobile / quick slide-to-confirm Kill Switch state
  const [killSlider, setKillSlider] = useState(0);
  const [killArmed, setKillArmed] = useState(false);

  useEffect(() => {
    setMaxDailyDrawdownPct(config.maxDailyDrawdownPct);
    setMaxGrossLeverageCap(config.maxGrossLeverageCap);
    setDiscordWebhookUrl(config.discordWebhookUrl);
  }, [config]);

  const filteredLogs = useMemo(() => {
    if (logLevelFilter === 'ALL') return recentLogs;
    return recentLogs.filter((l) => l.level === logLevelFilter);
  }, [recentLogs, logLevelFilter]);

  const runAction = async (
    key: string,
    fn: () => Promise<{ ok: boolean; error?: string }>,
    okText: string
  ) => {
    setBusyAction(key);
    setStatusMsg(null);
    const res = await fn();
    setBusyAction(null);
    if (res.ok) {
      setStatusMsg({ type: 'ok', text: okText });
    } else if (res.error) {
      setStatusMsg({ type: 'err', text: res.error });
    }
  };

  const handleModeClick = async (mode: TradingMode) => {
    if (mode === config.mode) return;
    if (mode === 'MAINNET') {
      setMainnetConfirmOpen(true);
      setMainnetText('');
      return;
    }
    await runAction('mode', () => onSwitchMode(mode), `Switched environment to ${mode}.`);
  };

  const handleConfirmMainnet = async (e: React.FormEvent) => {
    e.preventDefault();
    await runAction(
      'mode',
      () => onSwitchMode('MAINNET', mainnetText),
      'Switched environment to MAINNET.'
    );
    setMainnetConfirmOpen(false);
    setMainnetText('');
  };

  const handleSliderChange = (val: number) => {
    setKillSlider(val);
    if (val >= 95) {
      setKillArmed(true);
    } else {
      setKillArmed(false);
    }
  };

  const handleExecuteQuickKill = async () => {
    setBusyAction('kill');
    try {
      await onTriggerKillSwitch();
      setKillSlider(0);
      setKillArmed(false);
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div className="space-y-5">
      {statusMsg && (
        <div
          role="status"
          className={`rounded-md border px-3.5 py-2.5 text-xs ${
            statusMsg.type === 'ok'
              ? 'border-semantic-green/40 bg-semantic-green-muted/40 text-semantic-green'
              : 'border-semantic-red/40 bg-semantic-red-muted/40 text-semantic-red'
          }`}
        >
          {statusMsg.text}
        </div>
      )}

      {/* Top Row: Environment Switcher & Circuit Breakers */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Environment Mode & Auth */}
        <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-text-primary">Execution Environment</h2>
              <p className="text-xs text-text-muted">
                Default PAPER mode runs against live Bybit WebSocket prices & closed klines
              </p>
            </div>
            <span className="font-mono text-xs font-semibold text-accent-primary">{config.mode}</span>
          </div>

          <div className="grid grid-cols-3 gap-2">
            {(['PAPER', 'TESTNET', 'MAINNET'] as TradingMode[]).map((mode) => (
              <button
                key={mode}
                type="button"
                disabled={busyAction === 'mode'}
                onClick={() => handleModeClick(mode)}
                className={`rounded-md border px-3 py-2.5 text-xs font-mono font-semibold transition-colors min-h-[44px] ${
                  config.mode === mode
                    ? mode === 'MAINNET'
                      ? 'border-semantic-red bg-semantic-red-muted text-semantic-red'
                      : mode === 'TESTNET'
                        ? 'border-semantic-amber bg-semantic-amber-muted text-semantic-amber'
                        : 'border-accent-primary bg-accent-primary/20 text-accent-primary'
                    : 'border-border-subtle bg-surface text-text-secondary hover:bg-surface-hover'
                }`}
              >
                {mode}
              </button>
            ))}
          </div>

          {mainnetConfirmOpen && (
            <form
              onSubmit={handleConfirmMainnet}
              className="rounded-md border border-semantic-red/50 bg-semantic-red-muted/30 p-3 space-y-2.5"
            >
              <p className="text-xs font-semibold text-semantic-red">
                Confirm Live MAINNET Execution
              </p>
              <p className="text-xs text-text-secondary">
                Type <span className="font-mono font-semibold text-text-primary">ENABLE MAINNET</span> to route live orders to api.bybit.com.
              </p>
              <input
                type="text"
                value={mainnetText}
                onChange={(e) => setMainnetText(e.target.value)}
                placeholder="ENABLE MAINNET"
                className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono text-text-primary min-h-[40px]"
              />
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setMainnetConfirmOpen(false)}
                  className="rounded-md border border-border-subtle px-3 py-1.5 text-xs text-text-secondary min-h-[38px]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={mainnetText !== 'ENABLE MAINNET' || busyAction === 'mode'}
                  className="rounded-md bg-semantic-red px-3 py-1.5 text-xs font-semibold text-text-primary disabled:opacity-40 min-h-[38px]"
                >
                  Switch to MAINNET
                </button>
              </div>
            </form>
          )}

          {/* Operator Access Control & PWA Install */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-border-subtle">
            <div className="text-xs">
              <span className="text-text-muted">Write Protection: </span>
              <span className="font-medium text-text-primary">
                {!authStatus.configured
                  ? 'Passcode unclaimed'
                  : authStatus.authenticated
                    ? 'Unlocked'
                    : 'Locked'}
              </span>
            </div>
            <div className="flex items-center gap-2">
              {authStatus.authenticated ? (
                <button
                  type="button"
                  onClick={onLockSession}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-1.5 text-xs font-medium text-text-secondary hover:bg-surface-hover min-h-[40px]"
                >
                  <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                  Lock
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onOpenAuth}
                  className="inline-flex items-center gap-1.5 rounded-md bg-accent-primary px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-accent-primary-hover min-h-[40px]"
                >
                  <Unlock className="h-3.5 w-3.5" aria-hidden="true" />
                  {authStatus.configured ? 'Unlock' : 'Claim Passcode'}
                </button>
              )}

              {!isInstalled && (isInstallable || isIOS) && (
                <button
                  type="button"
                  onClick={() => (isInstallable ? void install() : setShowIOSGuide(true))}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-surface-hover min-h-[40px]"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  Install App
                </button>
              )}
            </div>
          </div>

          {showIOSGuide && (
            <div className="rounded-md border border-border-strong bg-surface p-3 text-xs text-text-secondary space-y-1">
              <p className="font-semibold text-text-primary">Install on iOS Safari</p>
              <p>1. Tap the Share icon in the Safari toolbar.</p>
              <p>2. Tap &ldquo;Add to Home Screen&rdquo; to launch ApexSleeve standalone.</p>
              <button
                type="button"
                onClick={() => setShowIOSGuide(false)}
                className="text-accent-primary font-medium mt-1"
              >
                Dismiss
              </button>
            </div>
          )}
        </section>

        {/* Circuit Breakers & Webhooks */}
        <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-3.5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-text-primary">Risk Circuit Breakers & Alerts</h2>
              <p className="text-xs text-text-muted">
                Automated drawdown pause, portfolio leverage cap, and webhook notifications
              </p>
            </div>
            {(config.botPaused || config.dailyDrawdownTripped) && (
              <button
                type="button"
                disabled={busyAction === 'resume'}
                onClick={() =>
                  runAction(
                    'resume',
                    config.dailyDrawdownTripped ? onResetBreaker : onResumeBot,
                    'Bot and sleeves resumed.'
                  )
                }
                className="inline-flex items-center gap-1.5 rounded-md bg-semantic-green/20 border border-semantic-green/40 px-3 py-1.5 text-xs font-semibold text-semantic-green hover:bg-semantic-green/30 min-h-[40px]"
              >
                <Play className="h-3.5 w-3.5" aria-hidden="true" />
                Resume Bot
              </button>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="risk-dd-pct" className="block text-xs text-text-muted mb-1">
                Max Daily Drawdown (%)
              </label>
              <input
                id="risk-dd-pct"
                type="number"
                min="1"
                max="50"
                step="0.5"
                value={maxDailyDrawdownPct}
                onChange={(e) => setMaxDailyDrawdownPct(Number(e.target.value))}
                className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono tabular-nums text-text-primary min-h-[40px]"
              />
            </div>

            <div>
              <label htmlFor="risk-gross-cap" className="block text-xs text-text-muted mb-1">
                Max Gross Leverage Cap (x)
              </label>
              <input
                id="risk-gross-cap"
                type="number"
                min="1"
                max="25"
                step="0.5"
                value={maxGrossLeverageCap}
                onChange={(e) => setMaxGrossLeverageCap(Number(e.target.value))}
                className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono tabular-nums text-text-primary min-h-[40px]"
              />
            </div>
          </div>

          <div>
            <label htmlFor="risk-webhook" className="block text-xs text-text-muted mb-1">
              Discord Webhook URL (HTTPS only, optional)
            </label>
            <input
              id="risk-webhook"
              type="url"
              value={discordWebhookUrl}
              onChange={(e) => setDiscordWebhookUrl(e.target.value)}
              placeholder="https://discord.com/api/webhooks/..."
              className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono text-text-primary placeholder:text-text-muted min-h-[40px]"
            />
          </div>

          <div className="flex items-center justify-between gap-2 pt-1">
            <span className="text-xs text-text-muted">
              Breaker Status:{' '}
              <strong
                className={
                  config.dailyDrawdownTripped
                    ? 'text-semantic-red'
                    : config.botPaused
                      ? 'text-semantic-amber'
                      : 'text-semantic-green'
                }
              >
                {config.dailyDrawdownTripped
                  ? 'Drawdown Tripped'
                  : config.botPaused
                    ? 'Paused'
                    : 'Armed & Healthy'}
              </strong>
            </span>
            <button
              type="button"
              disabled={busyAction === 'risk'}
              onClick={() =>
                runAction(
                  'risk',
                  () =>
                    onUpdateConfig({
                      maxDailyDrawdownPct,
                      maxGrossLeverageCap,
                      discordWebhookUrl,
                    }),
                  'Risk circuit breaker settings saved.'
                )
              }
              className="rounded-md bg-accent-primary px-3.5 py-2 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover min-h-[40px]"
            >
              {busyAction === 'risk' ? 'Saving...' : 'Save Risk Rules'}
            </button>
          </div>
        </section>
      </div>

      {/* Bybit Health, Manual Ops & Mobile Slide-to-Confirm Kill Switch */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-3">
          <h2 className="text-sm font-semibold text-text-primary">
            Bybit V5 Health & Portfolio Ops
          </h2>
          <div className="grid grid-cols-2 gap-2.5 text-xs">
            <div className="rounded-md border border-border-subtle bg-surface p-2.5">
              <span className="block text-[11px] text-text-muted">Public WS Feed</span>
              <span
                className={`font-mono font-semibold ${
                  wsHealth.publicWsConnected ? 'text-semantic-green' : 'text-semantic-red'
                }`}
              >
                {wsHealth.publicWsConnected ? 'Connected' : 'Disconnected'}
              </span>
              <span className="block text-[11px] text-text-muted mt-0.5 truncate">
                {wsHealth.feedSource}
              </span>
            </div>

            <div className="rounded-md border border-border-subtle bg-surface p-2.5">
              <span className="block text-[11px] text-text-muted">Private WS Stream</span>
              <span
                className={`font-mono font-semibold ${
                  config.mode === 'PAPER'
                    ? 'text-text-secondary'
                    : wsHealth.privateWsAuthenticated
                      ? 'text-semantic-green'
                      : wsHealth.privateWsConnected
                        ? 'text-semantic-amber'
                        : 'text-semantic-red'
                }`}
              >
                {config.mode === 'PAPER'
                  ? 'Idle (PAPER)'
                  : wsHealth.privateWsAuthenticated
                    ? 'Authenticated'
                    : wsHealth.privateWsConnected
                      ? 'Auth Pending'
                      : 'Disconnected'}
              </span>
              <span className="block text-[11px] text-text-muted mt-0.5 font-mono tabular-nums truncate">
                {wsHealth.lastPrivateEventAt
                  ? `Last ${formatShortTime(wsHealth.lastPrivateEventAt)} · R:${wsHealth.privateReconnectCount}`
                  : `Reconnects: ${wsHealth.privateReconnectCount}`}
              </span>
            </div>

            <div className="rounded-md border border-border-subtle bg-surface p-2.5">
              <span className="block text-[11px] text-text-muted">Unified Wallet & Funding</span>
              <span className="font-mono font-semibold text-text-primary tabular-nums truncate block">
                {formatUsdt(wallet.availableBalanceUsdt)} avail
              </span>
              <span className="block text-[11px] text-text-muted mt-0.5 font-mono tabular-nums truncate">
                {wallet.source === 'BYBIT_UNIFIED' ? 'UTA' : 'Paper'} · Fund{' '}
                {formatUsdt(wallet.cumulativeFundingUsdt, true)}
              </span>
            </div>

            <div className="rounded-md border border-border-subtle bg-surface p-2.5">
              <span className="block text-[11px] text-text-muted">Clock Skew & Latency</span>
              <span className="font-mono font-semibold text-text-primary tabular-nums">
                {wsHealth.clockSkewMs}ms / {wsHealth.latencyMs}ms
              </span>
              <span className="block text-[11px] text-text-muted mt-0.5">
                Public Reconnects: {wsHealth.reconnectCount}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              disabled={busyAction === 'sync'}
              onClick={() => runAction('sync', onSync, 'Synced market data and reconciled positions.')}
              className="inline-flex items-center gap-2 rounded-md border border-border-strong bg-surface px-3.5 py-2 text-xs font-medium text-text-primary hover:bg-surface-hover min-h-[42px]"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              {busyAction === 'sync' ? 'Syncing...' : 'Sync & Reconcile'}
            </button>

            <button
              type="button"
              disabled={busyAction === 'rebalance'}
              onClick={() =>
                runAction('rebalance', onRebalance, 'Equal-capital sleeve rebalance completed.')
              }
              className="inline-flex items-center gap-2 rounded-md border border-border-strong bg-surface px-3.5 py-2 text-xs font-medium text-text-primary hover:bg-surface-hover min-h-[42px]"
            >
              <Scale className="h-3.5 w-3.5" aria-hidden="true" />
              {busyAction === 'rebalance' ? 'Rebalancing...' : 'Rebalance Now'}
            </button>

            <span className="text-[11px] text-text-muted ml-auto font-mono">
              Last rebalance: {formatDateTime(config.lastRebalanceAt)}
            </span>
          </div>
        </section>

        {/* Two-Step Slide-to-Confirm Quick Kill Switch (Mobile-safe, accidental-tap proof) */}
        <section className="rounded-lg border border-semantic-red/40 bg-surface-elevated p-4 space-y-3">
          <div className="flex items-center gap-2">
            <ShieldAlert className="h-4 w-4 text-semantic-red shrink-0" aria-hidden="true" />
            <h2 className="text-sm font-semibold text-text-primary">
              Quick Emergency Kill Switch
            </h2>
          </div>
          <p className="text-xs text-text-muted">
            Slide fully to the right to arm, then tap Confirm to cancel all orders, close {positions.length} sleeve positions plus any live exchange orphans via reduceOnly market orders, and pause all sleeves.
          </p>

          <div className="space-y-2.5">
            <div className="rounded-md border border-border-strong bg-surface px-3 py-2.5">
              <label htmlFor="kill-switch-slider" className="flex items-center justify-between text-xs mb-1.5">
                <span className="text-text-secondary">
                  {killArmed ? 'Armed — ready to execute' : 'Slide to arm kill switch'}
                </span>
                <span className="font-mono tabular-nums text-semantic-red">{killSlider}%</span>
              </label>
              <input
                id="kill-switch-slider"
                type="range"
                min="0"
                max="100"
                value={killSlider}
                onChange={(e) => handleSliderChange(Number(e.target.value))}
                className="w-full accent-semantic-red h-2 cursor-pointer"
              />
            </div>

            <button
              type="button"
              disabled={!killArmed || busyAction === 'kill'}
              onClick={handleExecuteQuickKill}
              className="w-full inline-flex items-center justify-center gap-2 rounded-md bg-semantic-red px-4 py-2.5 text-xs font-semibold text-text-primary disabled:opacity-35 hover:opacity-90 transition-opacity min-h-[44px]"
            >
              <OctagonAlert className="h-4 w-4" aria-hidden="true" />
              {busyAction === 'kill'
                ? 'Executing Kill Switch...'
                : killArmed
                  ? 'Confirm Emergency Kill Switch'
                  : 'Slide Above to Unlock Kill Switch'}
            </button>
          </div>
        </section>
      </div>

      {/* Live Streaming Log Viewer */}
      <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-text-primary">System & Audit Logs</h2>
            <p className="text-xs text-text-muted">Live WebSocket stream persisted in SQLite</p>
          </div>

          <div className="flex items-center gap-1 flex-wrap">
            {(['ALL', 'TRADE', 'RISK', 'WARN', 'ERROR', 'INFO'] as const).map((lvl) => (
              <button
                key={lvl}
                type="button"
                onClick={() => setLogLevelFilter(lvl)}
                className={`rounded px-2.5 py-1 text-[11px] font-mono transition-colors min-h-[34px] ${
                  logLevelFilter === lvl
                    ? 'bg-accent-primary text-text-primary'
                    : 'border border-border-subtle bg-surface text-text-muted hover:text-text-primary'
                }`}
              >
                {lvl}
              </button>
            ))}
          </div>
        </div>

        <div className="max-h-[300px] overflow-y-auto rounded-md border border-border-subtle bg-surface divide-y divide-border-subtle/50 font-mono text-xs">
          {filteredLogs.length === 0 ? (
            <div className="p-4 text-center text-text-muted font-sans">
              No log entries match this filter.
            </div>
          ) : (
            filteredLogs.map((entry) => (
              <div key={entry.id} className="px-3 py-2 flex flex-col sm:flex-row sm:items-baseline gap-1 sm:gap-3">
                <div className="flex items-center gap-2 shrink-0">
                  <span className="text-[11px] text-text-muted tabular-nums">
                    {formatShortTime(entry.timestamp)}
                  </span>
                  <span
                    className={`text-[11px] font-semibold w-12 ${
                      entry.level === 'ERROR' || entry.level === 'RISK'
                        ? 'text-semantic-red'
                        : entry.level === 'WARN'
                          ? 'text-semantic-amber'
                          : entry.level === 'TRADE'
                            ? 'text-semantic-green'
                            : 'text-accent-primary'
                    }`}
                  >
                    {entry.level}
                  </span>
                  <span className="text-[11px] text-text-secondary">[{entry.component}]</span>
                </div>
                <span className="text-text-primary break-words min-w-0">{entry.message}</span>
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
};
