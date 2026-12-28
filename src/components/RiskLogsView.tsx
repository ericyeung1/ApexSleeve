import React, { useEffect, useMemo, useState } from 'react';
import {
  Bell,
  BellRing,
  Download,
  Lock,
  OctagonAlert,
  Play,
  Plus,
  RefreshCw,
  Scale,
  ShieldAlert,
  Trash2,
  Unlock,
} from 'lucide-react';
import {
  SUPPORTED_TRADING_SYMBOLS,
  type AlertRuleType,
  type AuthStatus,
  type CreateAlertRuleInput,
  type DashboardState,
  type SystemLogLevel,
  type TestAlertResult,
  type TradingMode,
  type TradingSymbol,
  type UpdateAlertRuleInput,
  type UpdateBotConfigInput,
} from '../../shared/schemas/trading';
import { usePWAInstall } from '../hooks/usePWAInstall';
import { downloadCsv } from '../utils/csvExport';
import { formatDateTime, formatPrice, formatShortTime, formatUsdt } from '../utils/format';
import { getModeActiveButtonClass, getModeTextClass } from '../utils/modeStyles';
import { collectStrategyDrivenSymbols } from '../utils/strategySetup';

interface RiskLogsViewProps {
  state: DashboardState;
  authStatus: AuthStatus;
  onSelectAccount: (accountId: string) => void;
  onOpenAuth: () => void;
  onLockSession: () => void;
  onUpdateConfig: (patch: UpdateBotConfigInput, accountId?: string) => Promise<{ ok: boolean; error?: string }>;
  onTestAlert: (
    discordWebhookUrl?: string,
    accountId?: string
  ) => Promise<{ ok: boolean; data?: TestAlertResult; error?: string }>;
  onSendDigest?: (
    accountId?: string
  ) => Promise<{ ok: boolean; data?: { ok: boolean; sent: boolean; message: string }; error?: string }>;
  onCreateAlertRule: (
    input: CreateAlertRuleInput,
    accountId?: string
  ) => Promise<{ ok: boolean; error?: string }>;
  onUpdateAlertRule: (
    ruleId: string,
    patch: UpdateAlertRuleInput
  ) => Promise<{ ok: boolean; error?: string }>;
  onDeleteAlertRule: (ruleId: string) => Promise<{ ok: boolean; error?: string }>;
  onSwitchMode: (
    mode: TradingMode,
    confirmationText?: string,
    accountId?: string
  ) => Promise<{ ok: boolean; error?: string }>;
  onRebalance: () => Promise<{ ok: boolean; error?: string }>;
  onSync: (accountId?: string) => Promise<{ ok: boolean; error?: string }>;
  onResetBreaker: () => Promise<{ ok: boolean; error?: string }>;
  onResumeBot: () => Promise<{ ok: boolean; error?: string }>;
  onTriggerKillSwitch: () => Promise<void>;
}

export const RiskLogsView: React.FC<RiskLogsViewProps> = ({
  state,
  authStatus,
  onSelectAccount,
  onOpenAuth,
  onLockSession,
  onUpdateConfig,
  onTestAlert,
  onSendDigest,
  onCreateAlertRule,
  onUpdateAlertRule,
  onDeleteAlertRule,
  onSwitchMode,
  onRebalance,
  onSync,
  onResetBreaker,
  onResumeBot,
  onTriggerKillSwitch,
}) => {
  const {
    config,
    wsHealth,
    wallet,
    recentLogs,
    positions,
    accounts,
    isConsolidated,
    selectedAccountName,
    tickers,
  } = state;
  const alertRules = state.alertRules ?? [];
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();

  const [maxDailyDrawdownPct, setMaxDailyDrawdownPct] = useState(config.maxDailyDrawdownPct);
  const [disableDrawdownAutoFlatten, setDisableDrawdownAutoFlatten] = useState(
    Boolean(config.disableDrawdownAutoFlatten)
  );
  const [maxGrossLeverageCap, setMaxGrossLeverageCap] = useState(config.maxGrossLeverageCap);
  const [utaMaxMmRatePct, setUtaMaxMmRatePct] = useState(config.utaMaxMmRatePct ?? 65);
  const [utaMaxBorrowUsdt, setUtaMaxBorrowUsdt] = useState(config.utaMaxBorrowUsdt ?? 0);
  const [autoDeleverageEnabled, setAutoDeleverageEnabled] = useState(
    config.autoDeleverageEnabled ?? true
  );
  const [delistingGuardHours, setDelistingGuardHours] = useState(config.delistingGuardHours ?? 48);
  const [maxEntrySpreadBps, setMaxEntrySpreadBps] = useState(config.maxEntrySpreadBps ?? 50);
  const [dailyDigestEnabled, setDailyDigestEnabled] = useState(Boolean(config.dailyDigestEnabled));
  const [discordWebhookUrl, setDiscordWebhookUrl] = useState(config.discordWebhookUrl);
  const [mainnetConfirmOpen, setMainnetConfirmOpen] = useState(false);
  const [mainnetText, setMainnetText] = useState('');
  const [logLevelFilter, setLogLevelFilter] = useState<'ALL' | SystemLogLevel>('ALL');
  const [statusMsg, setStatusMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [showIOSGuide, setShowIOSGuide] = useState(false);

  // Custom Price & Drawdown Alert creation form state
  const [alertType, setAlertType] = useState<AlertRuleType>('PRICE_ABOVE');
  const [alertSymbol, setAlertSymbol] = useState<TradingSymbol>('BTCUSDT');
  const [alertThreshold, setAlertThreshold] = useState<string>('');
  const [alertCooldownMin, setAlertCooldownMin] = useState<number>(30);
  const [alertNote, setAlertNote] = useState<string>('');

  // Mobile / quick slide-to-confirm Kill Switch state
  const [killSlider, setKillSlider] = useState(0);
  const [killArmed, setKillArmed] = useState(false);

  useEffect(() => {
    setMaxDailyDrawdownPct(config.maxDailyDrawdownPct);
    setDisableDrawdownAutoFlatten(Boolean(config.disableDrawdownAutoFlatten));
    setMaxGrossLeverageCap(config.maxGrossLeverageCap);
    setUtaMaxMmRatePct(config.utaMaxMmRatePct ?? 65);
    setUtaMaxBorrowUsdt(config.utaMaxBorrowUsdt ?? 0);
    setAutoDeleverageEnabled(config.autoDeleverageEnabled ?? true);
    setDelistingGuardHours(config.delistingGuardHours ?? 48);
    setMaxEntrySpreadBps(config.maxEntrySpreadBps ?? 50);
    setDailyDigestEnabled(Boolean(config.dailyDigestEnabled));
    setDiscordWebhookUrl(config.discordWebhookUrl);
  }, [config]);

  const alertSymbolOptions = useMemo<TradingSymbol[]>(() => {
    return collectStrategyDrivenSymbols(
      config.tradingSymbols,
      state.sleeves.map((s) => s.symbol),
      positions.map((p) => p.symbol),
      state.recentTrades.map((t) => t.symbol),
      Object.keys(tickers),
      SUPPORTED_TRADING_SYMBOLS
    );
  }, [config.tradingSymbols, state.sleeves, positions, state.recentTrades, tickers]);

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

  const handleTestAlertClick = async () => {
    setBusyAction('test-alert');
    setStatusMsg(null);
    const res = await onTestAlert(discordWebhookUrl);
    setBusyAction(null);
    if (res.ok && res.data) {
      setStatusMsg({
        type: res.data.ok ? 'ok' : 'err',
        text: res.data.message,
      });
    } else if (res.error) {
      setStatusMsg({ type: 'err', text: res.error });
    }
  };

  const handleSendDigestClick = async () => {
    if (!onSendDigest) return;
    setBusyAction('send-digest');
    setStatusMsg(null);
    const res = await onSendDigest();
    setBusyAction(null);
    if (res.ok && res.data) {
      setStatusMsg({
        type: res.data.sent ? 'ok' : 'err',
        text: res.data.message || 'Daily desk digest dispatched.',
      });
    } else if (res.error) {
      setStatusMsg({ type: 'err', text: res.error });
    }
  };

  const handleExportLogsCsv = () => {
    const scopeSlug = selectedAccountName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const dateSlug = new Date().toISOString().slice(0, 10);
    downloadCsv(
      `apexsleeve-logs-${scopeSlug}-${dateSlug}.csv`,
      ['Timestamp UTC', 'Account', 'Level', 'Component', 'Message'],
      filteredLogs.map((entry) => [
        new Date(entry.timestamp).toISOString(),
        entry.accountName ?? selectedAccountName,
        entry.level,
        entry.component,
        entry.message,
      ])
    );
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

  const handleCreateRule = async (e: React.FormEvent) => {
    e.preventDefault();
    const numericThreshold = Number(alertThreshold);
    if (!Number.isFinite(numericThreshold) || numericThreshold <= 0) {
      setStatusMsg({ type: 'err', text: 'Enter a positive threshold value for the alert rule.' });
      return;
    }
    const res = await runAction(
      'create-alert',
      () =>
        onCreateAlertRule({
          ruleType: alertType,
          symbol: alertType === 'DRAWDOWN_ABOVE' ? undefined : alertSymbol,
          threshold: numericThreshold,
          cooldownMin: alertCooldownMin,
          note: alertNote.trim(),
        }),
      'Custom alert rule created.'
    );
    void res;
    setAlertThreshold('');
    setAlertNote('');
  };

  const selectedSymbolMark = tickers[alertSymbol]?.price ?? null;

  return (
    <div className="space-y-5">
      {isConsolidated && accounts.length > 1 && (
        <section className="rounded-lg border border-border-subtle bg-surface-elevated px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <div className="text-xs text-text-secondary">
            Viewing <span className="font-semibold text-text-primary">All Accounts ({accounts.length})</span>. Environment & risk controls target{' '}
            <span className="font-semibold text-text-primary">{accounts[0]?.name ?? 'Primary Desk'}</span>; Emergency Kill Switch & Audit Logs cover all accounts.
          </div>
          <div className="flex flex-col sm:flex-row sm:items-center gap-1.5 sm:gap-2 w-full sm:w-auto sm:shrink-0 min-w-0">
            <label htmlFor="risk-account-picker" className="text-xs text-text-muted whitespace-nowrap">
              Inspect Account
            </label>
            <select
              id="risk-account-picker"
              value={accounts[0]?.id ?? ''}
              onChange={(e) => onSelectAccount(e.target.value)}
              className="w-full sm:w-auto sm:max-w-[260px] min-w-0 rounded-md border border-border-strong bg-surface px-2.5 py-2 text-xs font-medium text-text-primary min-h-[44px] sm:min-h-[38px]"
            >
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} ({a.mode})
                </option>
              ))}
            </select>
          </div>
        </section>
      )}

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
              <h2 className="text-sm font-semibold text-text-primary">
                Execution Environment {!isConsolidated ? `— ${selectedAccountName}` : ''}
              </h2>
              <p className="text-xs text-text-muted">
                Default PAPER mode runs against live Bybit WebSocket prices & closed klines
              </p>
            </div>
            <span className={`font-mono text-xs font-semibold ${getModeTextClass(config.mode)}`}>
              {config.mode}
            </span>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {(['PAPER', 'TESTNET', 'DEMO', 'MAINNET'] as TradingMode[]).map((mode) => (
              <button
                key={mode}
                type="button"
                disabled={busyAction === 'mode'}
                onClick={() => handleModeClick(mode)}
                className={`rounded-md border px-3 py-2.5 text-xs font-mono font-semibold transition-colors min-h-[44px] ${
                  config.mode === mode
                    ? getModeActiveButtonClass(mode)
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

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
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
                className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono tabular-nums text-text-primary min-h-[44px] sm:min-h-[40px]"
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
                className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono tabular-nums text-text-primary min-h-[44px] sm:min-h-[40px]"
              />
            </div>
          </div>

          <label className="flex items-start gap-2.5 rounded-md border border-border-subtle bg-surface px-3 py-2.5 sm:py-2 min-h-[44px] cursor-pointer">
            <input
              type="checkbox"
              checked={disableDrawdownAutoFlatten}
              onChange={(e) => setDisableDrawdownAutoFlatten(e.target.checked)}
              className="mt-0.5 h-4 w-4 sm:h-3.5 sm:w-3.5 accent-accent-primary shrink-0"
            />
            <span className="text-[11px] leading-snug text-text-secondary">
              <strong className="font-medium text-text-primary">
                Disable drawdown auto-halt (Spot BTC Collateral mode)
              </strong>{' '}
              — Recommended with 35–50% threshold for 1xL BTC Spot collateral strategies so normal BTC volatility does not trip the breaker.
            </span>
          </label>

          {/* UTA Margin, Delisting & Spread Circuit Breakers */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1 border-t border-border-subtle">
            <div>
              <label htmlFor="risk-uta-mmr" className="block text-xs text-text-muted mb-1">
                UTA Auto-Deleverage MMR (%)
              </label>
              <input
                id="risk-uta-mmr"
                type="number"
                min="20"
                max="95"
                step="1"
                value={utaMaxMmRatePct}
                onChange={(e) => setUtaMaxMmRatePct(Number(e.target.value))}
                className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono tabular-nums text-text-primary min-h-[44px] sm:min-h-[40px]"
              />
            </div>

            <div>
              <label htmlFor="risk-uta-borrow" className="block text-xs text-text-muted mb-1">
                Max USDT Borrow Cap (0 = off)
              </label>
              <input
                id="risk-uta-borrow"
                type="number"
                min="0"
                max="10000000"
                step="100"
                value={utaMaxBorrowUsdt}
                onChange={(e) => setUtaMaxBorrowUsdt(Number(e.target.value))}
                className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono tabular-nums text-text-primary min-h-[44px] sm:min-h-[40px]"
              />
            </div>

            <div>
              <label htmlFor="risk-delist-hrs" className="block text-xs text-text-muted mb-1">
                Delisting Auto-Exit Guard (hrs)
              </label>
              <input
                id="risk-delist-hrs"
                type="number"
                min="0"
                max="168"
                step="1"
                value={delistingGuardHours}
                onChange={(e) => setDelistingGuardHours(Number(e.target.value))}
                className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono tabular-nums text-text-primary min-h-[44px] sm:min-h-[40px]"
              />
            </div>

            <div>
              <label htmlFor="risk-spread-bps" className="block text-xs text-text-muted mb-1">
                Max Entry Spread Cap (bps)
              </label>
              <input
                id="risk-spread-bps"
                type="number"
                min="0"
                max="500"
                step="1"
                value={maxEntrySpreadBps}
                onChange={(e) => setMaxEntrySpreadBps(Number(e.target.value))}
                className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono tabular-nums text-text-primary min-h-[44px] sm:min-h-[40px]"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <label className="flex items-start gap-2 rounded-md border border-border-subtle bg-surface px-3 py-2.5 sm:py-2 min-h-[44px] cursor-pointer">
              <input
                type="checkbox"
                checked={autoDeleverageEnabled}
                onChange={(e) => setAutoDeleverageEnabled(e.target.checked)}
                className="mt-0.5 h-4 w-4 sm:h-3.5 sm:w-3.5 accent-accent-primary shrink-0"
              />
              <span className="text-[11px] leading-snug text-text-secondary">
                <strong className="font-medium text-text-primary">UTA Auto-Deleverage Ladder</strong> — Closes worst uPnL slot when MMR hits cap.
              </span>
            </label>

            <label className="flex items-start gap-2 rounded-md border border-border-subtle bg-surface px-3 py-2.5 sm:py-2 min-h-[44px] cursor-pointer">
              <input
                type="checkbox"
                checked={dailyDigestEnabled}
                onChange={(e) => setDailyDigestEnabled(e.target.checked)}
                className="mt-0.5 h-4 w-4 sm:h-3.5 sm:w-3.5 accent-accent-primary shrink-0"
              />
              <span className="text-[11px] leading-snug text-text-secondary">
                <strong className="font-medium text-text-primary">00:05 UTC Daily Desk Digest</strong> — Automated equity, MMR, and rebalance alert.
              </span>
            </label>
          </div>

          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="risk-webhook" className="text-xs text-text-muted">
                Discord Webhook URL (HTTPS only, optional)
              </label>
              <span className="text-[11px] font-mono text-text-muted">
                Telegram: {config.telegramEnabled ? 'Configured' : 'Env Unset'}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                id="risk-webhook"
                type="url"
                value={discordWebhookUrl}
                onChange={(e) => setDiscordWebhookUrl(e.target.value)}
                placeholder="https://discord.com/api/webhooks/..."
                className="w-full sm:flex-1 sm:min-w-[200px] rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono text-text-primary placeholder:text-text-muted min-h-[44px] sm:min-h-[40px]"
              />
              <button
                type="button"
                disabled={busyAction === 'test-alert'}
                onClick={() => void handleTestAlertClick()}
                className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover disabled:opacity-50 whitespace-nowrap shrink-0 min-h-[44px] sm:min-h-[40px]"
              >
                <BellRing className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{busyAction === 'test-alert' ? 'Testing...' : 'Test Alert'}</span>
              </button>
              {onSendDigest && (
                <button
                  type="button"
                  disabled={busyAction === 'send-digest'}
                  onClick={() => void handleSendDigestClick()}
                  className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover disabled:opacity-50 whitespace-nowrap shrink-0 min-h-[44px] sm:min-h-[40px]"
                >
                  <Bell className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{busyAction === 'send-digest' ? 'Sending...' : 'Send Digest Now'}</span>
                </button>
              )}
            </div>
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
                      disableDrawdownAutoFlatten,
                      maxGrossLeverageCap,
                      utaMaxMmRatePct,
                      utaMaxBorrowUsdt,
                      autoDeleverageEnabled,
                      delistingGuardHours,
                      maxEntrySpreadBps,
                      dailyDigestEnabled,
                      discordWebhookUrl,
                    }),
                  'Risk circuit breaker & UTA guardrail settings saved.'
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
              <span className="block text-[11px] text-text-muted">Unified Wallet &amp; Collateral</span>
              <span className="font-mono font-semibold text-text-primary tabular-nums truncate block">
                {formatUsdt(wallet.availableBalanceUsdt)} avail
              </span>
              <span className="block text-[11px] text-text-muted mt-0.5 font-mono tabular-nums truncate">
                {wallet.source === 'BYBIT_UNIFIED' ? 'UTA' : 'Paper'} · Fund{' '}
                {formatUsdt(wallet.cumulativeFundingUsdt, true)}
              </span>
              {(wallet.collateralValueRatio != null || (wallet.usdtBorrowBalance ?? 0) > 0) && (
                <span className="block text-[11px] text-semantic-amber mt-0.5 font-mono tabular-nums truncate">
                  Collat {wallet.collateralValueRatio != null ? `${(wallet.collateralValueRatio * 100).toFixed(0)}%` : '—'}
                  {' · '}Borrow {formatUsdt(wallet.usdtBorrowBalance ?? 0)} ({(wallet.estimatedBorrowAprPct ?? 0).toFixed(1)}% APR)
                </span>
              )}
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
            Scope: <span className="font-mono text-text-primary">{selectedAccountName}</span>. Slide fully to the right to arm, then tap Confirm to cancel all orders, close {positions.length} sleeve positions plus any live exchange orphans via reduceOnly market orders, and pause sleeves.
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

      {/* Custom Price & Drawdown Alerts */}
      <section
        aria-label="Custom price and drawdown alerts"
        data-testid="custom-alerts-section"
        className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="flex items-center gap-2">
              <Bell className="h-4 w-4 text-accent-primary shrink-0" aria-hidden="true" />
              <h2 className="text-sm font-semibold text-text-primary">
                Custom Price &amp; Drawdown Alerts
              </h2>
            </div>
            <p className="text-xs text-text-muted mt-0.5">
              Evaluated live on every price tick. Triggers in-app banners and Discord/Telegram webhooks with per-rule cooldowns.
            </p>
          </div>
          <span className="font-mono text-xs text-text-muted">
            {alertRules.filter((r) => r.enabled).length} active / {alertRules.length} total
          </span>
        </div>

        {/* Rule Creation Form */}
        <form
          onSubmit={handleCreateRule}
          className="rounded-md border border-border-subtle bg-surface p-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5 items-end"
        >
          <div>
            <label htmlFor="alert-rule-type" className="block text-[11px] text-text-muted mb-1">
              Condition
            </label>
            <select
              id="alert-rule-type"
              value={alertType}
              onChange={(e) => setAlertType(e.target.value as AlertRuleType)}
              className="w-full rounded-md border border-border-strong bg-surface-elevated px-2.5 py-2 text-xs text-text-primary min-h-[38px]"
            >
              <option value="PRICE_ABOVE">Price Above (≥)</option>
              <option value="PRICE_BELOW">Price Below (≤)</option>
              <option value="DRAWDOWN_ABOVE">Drawdown Above (%)</option>
            </select>
          </div>

          {alertType !== 'DRAWDOWN_ABOVE' && (
            <div>
              <label htmlFor="alert-rule-symbol" className="block text-[11px] text-text-muted mb-1">
                Symbol
              </label>
              <select
                id="alert-rule-symbol"
                value={alertSymbol}
                onChange={(e) => setAlertSymbol(e.target.value as TradingSymbol)}
                className="w-full rounded-md border border-border-strong bg-surface-elevated px-2.5 py-2 text-xs font-mono text-text-primary min-h-[38px]"
              >
                {alertSymbolOptions.map((sym) => (
                  <option key={sym} value={sym}>
                    {sym}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div>
            <label htmlFor="alert-rule-threshold" className="block text-[11px] text-text-muted mb-1">
              {alertType === 'DRAWDOWN_ABOVE'
                ? 'Drawdown (%)'
                : `Price (${selectedSymbolMark ? `Mark ${formatPrice(alertSymbol, selectedSymbolMark)}` : 'USDT'})`}
            </label>
            <input
              id="alert-rule-threshold"
              type="number"
              step="any"
              min="0.00001"
              required
              value={alertThreshold}
              onChange={(e) => setAlertThreshold(e.target.value)}
              placeholder={
                alertType === 'DRAWDOWN_ABOVE'
                  ? '5.0'
                  : selectedSymbolMark
                    ? String(Number((selectedSymbolMark * (alertType === 'PRICE_ABOVE' ? 1.03 : 0.97)).toPrecision(5)))
                    : '75000'
              }
              className="w-full rounded-md border border-border-strong bg-surface-elevated px-2.5 py-2 text-xs font-mono tabular-nums text-text-primary min-h-[38px]"
            />
          </div>

          <div>
            <label htmlFor="alert-rule-cooldown" className="block text-[11px] text-text-muted mb-1">
              Cooldown (min)
            </label>
            <input
              id="alert-rule-cooldown"
              type="number"
              min="1"
              max="1440"
              value={alertCooldownMin}
              onChange={(e) => setAlertCooldownMin(Number(e.target.value))}
              className="w-full rounded-md border border-border-strong bg-surface-elevated px-2.5 py-2 text-xs font-mono tabular-nums text-text-primary min-h-[38px]"
            />
          </div>

          <div className={alertType === 'DRAWDOWN_ABOVE' ? 'lg:col-span-2' : ''}>
            <label htmlFor="alert-rule-note" className="block text-[11px] text-text-muted mb-1">
              Note (optional)
            </label>
            <input
              id="alert-rule-note"
              type="text"
              maxLength={120}
              value={alertNote}
              onChange={(e) => setAlertNote(e.target.value)}
              placeholder="Breakout watch, hedge trigger..."
              className="w-full rounded-md border border-border-strong bg-surface-elevated px-2.5 py-2 text-xs text-text-primary placeholder:text-text-muted min-h-[38px]"
            />
          </div>

          <div>
            <button
              type="submit"
              disabled={busyAction === 'create-alert'}
              className="w-full inline-flex items-center justify-center gap-1.5 rounded-md bg-accent-primary px-3 py-2 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover disabled:opacity-50 transition-colors whitespace-nowrap min-h-[38px]"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{busyAction === 'create-alert' ? 'Adding...' : 'Add Rule'}</span>
            </button>
          </div>
        </form>

        {/* Active Rules List */}
        {alertRules.length === 0 ? (
          <div className="rounded-md border border-dashed border-border-strong bg-surface px-4 py-4 text-center text-xs text-text-muted">
            No custom alert rules configured yet. Add a price level or drawdown threshold above to receive real-time alerts.
          </div>
        ) : (
          <>
            {/* Mobile Stacked Cards */}
            <div className="sm:hidden space-y-2">
              {alertRules.map((rule) => {
                const conditionLabel =
                  rule.ruleType === 'DRAWDOWN_ABOVE'
                    ? `Drawdown ≥ ${rule.threshold.toFixed(1)}%`
                    : `${rule.symbol ?? ''} ${rule.ruleType === 'PRICE_ABOVE' ? '≥' : '≤'} ${
                        rule.symbol ? formatPrice(rule.symbol, rule.threshold) : rule.threshold
                      }`;

                return (
                  <div
                    key={rule.id}
                    className="rounded-md border border-border-subtle bg-surface p-3 space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <span className="font-mono text-xs font-semibold text-text-primary block truncate">
                          {conditionLabel}
                        </span>
                        {rule.note && (
                          <span className="text-[11px] text-text-muted block truncate">
                            {rule.note}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() =>
                            void runAction(
                              `toggle-${rule.id}`,
                              () => onUpdateAlertRule(rule.id, { enabled: !rule.enabled }),
                              rule.enabled ? 'Alert rule paused.' : 'Alert rule enabled.'
                            )
                          }
                          className={`rounded border px-2 py-1 text-[11px] font-medium min-h-[30px] ${
                            rule.enabled
                              ? 'border-semantic-green/40 bg-semantic-green-muted/40 text-semantic-green'
                              : 'border-border-strong bg-surface-elevated text-text-muted'
                          }`}
                        >
                          {rule.enabled ? 'Active' : 'Paused'}
                        </button>
                        <button
                          type="button"
                          aria-label={`Delete alert rule ${conditionLabel}`}
                          onClick={() =>
                            void runAction(
                              `del-${rule.id}`,
                              () => onDeleteAlertRule(rule.id),
                              'Alert rule deleted.'
                            )
                          }
                          className="rounded border border-border-strong bg-surface-elevated p-1.5 text-text-muted hover:text-semantic-red min-h-[30px]"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono text-text-muted border-t border-border-subtle/60 pt-1.5">
                      <span>Cooldown {rule.cooldownMin}m</span>
                      <span>
                        Fired {rule.triggerCount}x
                        {rule.lastTriggeredAt ? ` · ${formatShortTime(rule.lastTriggeredAt)}` : ''}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Desktop Table */}
            <div className="hidden sm:block overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-border-subtle text-[11px] font-medium text-text-muted">
                    <th className="py-2 pr-2">Condition</th>
                    {isConsolidated && <th className="py-2 px-2">Account</th>}
                    <th className="py-2 px-2">Note</th>
                    <th className="py-2 px-2 text-right">Cooldown</th>
                    <th className="py-2 px-2 text-right">Triggers</th>
                    <th className="py-2 pl-2 text-right">Controls</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-subtle/60">
                  {alertRules.map((rule) => {
                    const conditionLabel =
                      rule.ruleType === 'DRAWDOWN_ABOVE'
                        ? `Drawdown ≥ ${rule.threshold.toFixed(1)}%`
                        : `${rule.symbol ?? ''} ${rule.ruleType === 'PRICE_ABOVE' ? '≥' : '≤'} ${
                            rule.symbol ? formatPrice(rule.symbol, rule.threshold) : rule.threshold
                          }`;

                    return (
                      <tr key={rule.id} className="hover:bg-surface-hover/40">
                        <td className="py-2 pr-2 font-mono font-semibold text-text-primary whitespace-nowrap">
                          {conditionLabel}
                        </td>
                        {isConsolidated && (
                          <td className="py-2 px-2 text-text-secondary whitespace-nowrap">
                            {rule.accountName ?? rule.accountId}
                          </td>
                        )}
                        <td className="py-2 px-2 text-text-muted truncate max-w-[200px]">
                          {rule.note || '—'}
                        </td>
                        <td className="py-2 px-2 text-right font-mono tabular-nums text-text-secondary">
                          {rule.cooldownMin}m
                        </td>
                        <td className="py-2 px-2 text-right font-mono tabular-nums text-text-muted whitespace-nowrap">
                          {rule.triggerCount}x
                          {rule.lastTriggeredAt ? ` · ${formatShortTime(rule.lastTriggeredAt)}` : ''}
                        </td>
                        <td className="py-2 pl-2 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                void runAction(
                                  `toggle-${rule.id}`,
                                  () => onUpdateAlertRule(rule.id, { enabled: !rule.enabled }),
                                  rule.enabled ? 'Alert rule paused.' : 'Alert rule enabled.'
                                )
                              }
                              className={`rounded border px-2.5 py-1 text-[11px] font-medium transition-colors min-h-[30px] ${
                                rule.enabled
                                  ? 'border-semantic-green/40 bg-semantic-green-muted/40 text-semantic-green'
                                  : 'border-border-strong bg-surface text-text-muted hover:text-text-primary'
                              }`}
                            >
                              {rule.enabled ? 'Active' : 'Paused'}
                            </button>
                            <button
                              type="button"
                              aria-label={`Delete alert rule ${conditionLabel}`}
                              onClick={() =>
                                void runAction(
                                  `del-${rule.id}`,
                                  () => onDeleteAlertRule(rule.id),
                                  'Alert rule deleted.'
                                )
                              }
                              className="rounded border border-border-strong bg-surface p-1.5 text-text-muted hover:text-semantic-red hover:border-semantic-red/40 transition-colors min-h-[30px]"
                            >
                              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>

      {/* Live Streaming Log Viewer */}
      <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-text-primary">System & Audit Logs</h2>
            <p className="text-xs text-text-muted">Live WebSocket stream persisted in SQLite</p>
          </div>

          <div className="flex items-center gap-1.5 flex-wrap">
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
            <button
              type="button"
              onClick={handleExportLogsCsv}
              className="inline-flex items-center gap-1 rounded border border-border-strong bg-surface px-2.5 py-1 text-[11px] font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover transition-colors whitespace-nowrap min-h-[34px]"
            >
              <Download className="h-3 w-3" aria-hidden="true" />
              <span>Export CSV</span>
            </button>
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
                  {isConsolidated && entry.accountName && (
                    <span className="text-[11px] text-accent-primary">[{entry.accountName}]</span>
                  )}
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
