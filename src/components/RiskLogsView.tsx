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
  type AlertRule,
  type AlertRuleType,
  type AuthStatus,
  type CreateAlertRuleInput,
  type DashboardState,
  type MarketFeedPreference,
  type NotificationSettings,
  type SystemLogLevel,
  type TestAlertResult,
  type TradingMode,
  type TradingSymbol,
  type UpdateAlertRuleInput,
  type UpdateBotConfigInput,
  type UpdateNotificationSettingsInput,
} from '../../shared/schemas/trading';
import { usePWAInstall } from '../hooks/usePWAInstall';
import { downloadCsv } from '../utils/csvExport';
import { formatDateTime, formatPrice, formatShortTime, formatUsdt } from '../utils/format';
import { getModeActiveButtonClass, getModeTextClass } from '../utils/modeStyles';
import { collectStrategyDrivenSymbols } from '../utils/strategySetup';

const SYMBOL_REQUIRED_RULES = new Set<AlertRuleType>(['PRICE_ABOVE', 'PRICE_BELOW']);
const SYMBOL_OPTIONAL_RULES = new Set<AlertRuleType>([
  'FUNDING_ABS_ABOVE',
  'POSITION_PNL_PCT_ABOVE',
  'POSITION_PNL_PCT_BELOW',
]);

function formatAlertRuleCondition(rule: AlertRule): string {
  switch (rule.ruleType) {
    case 'PRICE_ABOVE':
      return `${rule.symbol ?? ''} ≥ ${rule.symbol ? formatPrice(rule.symbol, rule.threshold) : rule.threshold}`;
    case 'PRICE_BELOW':
      return `${rule.symbol ?? ''} ≤ ${rule.symbol ? formatPrice(rule.symbol, rule.threshold) : rule.threshold}`;
    case 'DRAWDOWN_ABOVE':
      return `Drawdown ≥ ${rule.threshold.toFixed(1)}%`;
    case 'FUNDING_ABS_ABOVE':
      return `${rule.symbol ?? 'Any'} |Funding| ≥ ${rule.threshold.toFixed(3)}%`;
    case 'MMR_ABOVE':
      return `UTA MMR ≥ ${rule.threshold.toFixed(1)}%`;
    case 'WS_DISCONNECT':
      return `WS Disconnected ≥ ${Math.round(rule.threshold)}s`;
    case 'POSITION_PNL_PCT_ABOVE':
      return `${rule.symbol ?? 'Any'} Pos PnL ≥ +${rule.threshold.toFixed(1)}%`;
    case 'POSITION_PNL_PCT_BELOW':
      return `${rule.symbol ?? 'Any'} Pos PnL ≤ -${Math.abs(rule.threshold).toFixed(1)}%`;
  }
}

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
  onFetchNotificationSettings?: () => Promise<{
    ok: boolean;
    data?: { settings: NotificationSettings };
    error?: string;
  }>;
  onUpdateNotificationSettings?: (
    input: UpdateNotificationSettingsInput
  ) => Promise<{ ok: boolean; data?: { settings: NotificationSettings }; error?: string }>;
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
  onSelectMarketFeed?: (preferredFeed: MarketFeedPreference) => Promise<{ ok: boolean; error?: string }>;
  switchingMarketFeed?: boolean;
  onResetBreaker: () => Promise<{ ok: boolean; error?: string }>;
  onResumeBot: () => Promise<{ ok: boolean; error?: string }>;
  onTriggerKillSwitch: () => Promise<{ ok: boolean; error?: string; needsAuth?: boolean } | void>;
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
  onFetchNotificationSettings,
  onUpdateNotificationSettings,
  onCreateAlertRule,
  onUpdateAlertRule,
  onDeleteAlertRule,
  onSwitchMode,
  onRebalance,
  onSync,
  onSelectMarketFeed,
  switchingMarketFeed = false,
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

  // Unified Telegram & UTA Notification Channel Settings
  const [notifSettings, setNotifSettings] = useState<NotificationSettings | null>(null);
  const [telegramEnabled, setTelegramEnabled] = useState(false);
  const [telegramBotTokenInput, setTelegramBotTokenInput] = useState('');
  const [telegramChatIdInput, setTelegramChatIdInput] = useState('');
  const [shareChannelsWithUta, setShareChannelsWithUta] = useState(true);
  const [utaDiscordWebhookUrl, setUtaDiscordWebhookUrl] = useState('');

  // Custom Price, Drawdown, Funding, MMR, WS & Position PnL Alert creation form state
  const [alertType, setAlertType] = useState<AlertRuleType>('PRICE_ABOVE');
  const [alertSymbol, setAlertSymbol] = useState<string>('BTCUSDT');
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

  useEffect(() => {
    if (!onFetchNotificationSettings) return;
    let cancelled = false;
    void onFetchNotificationSettings().then((res) => {
      if (cancelled || !res.ok || !res.data?.settings) return;
      const s = res.data.settings;
      setNotifSettings(s);
      setTelegramEnabled(s.telegramEnabled);
      setShareChannelsWithUta(s.shareWithUta);
      setUtaDiscordWebhookUrl(s.utaDiscordWebhookUrl);
    });
    return () => {
      cancelled = true;
    };
  }, [onFetchNotificationSettings, authStatus.authenticated]);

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
  ): Promise<boolean> => {
    setBusyAction(key);
    setStatusMsg(null);
    const res = await fn();
    setBusyAction(null);
    if (res.ok) {
      setStatusMsg({ type: 'ok', text: okText });
    } else if (res.error) {
      setStatusMsg({ type: 'err', text: res.error });
    }
    return res.ok;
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
    setStatusMsg(null);
    try {
      const res = await onTriggerKillSwitch();
      if (res && !res.ok && !res.needsAuth) {
        setStatusMsg({ type: 'err', text: res.error ?? 'Failed to execute emergency kill switch.' });
        return;
      }
      setKillSlider(0);
      setKillArmed(false);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveNotificationChannels = async (clearTelegram = false) => {
    if (!onUpdateNotificationSettings) return;
    setBusyAction(clearTelegram ? 'clear-telegram' : 'save-channels');
    setStatusMsg(null);
    const payload: UpdateNotificationSettingsInput = {
      telegramEnabled: clearTelegram ? false : telegramEnabled,
      shareWithUta: shareChannelsWithUta,
      utaDiscordWebhookUrl: utaDiscordWebhookUrl.trim(),
      clearTelegramCredentials: clearTelegram,
      ...(telegramBotTokenInput.trim() && !clearTelegram
        ? { telegramBotToken: telegramBotTokenInput.trim() }
        : {}),
      ...(telegramChatIdInput.trim() && !clearTelegram
        ? { telegramChatId: telegramChatIdInput.trim() }
        : {}),
    };
    const res = await onUpdateNotificationSettings(payload);
    setBusyAction(null);
    if (res.ok && res.data?.settings) {
      const s = res.data.settings;
      setNotifSettings(s);
      setTelegramEnabled(s.telegramEnabled);
      setShareChannelsWithUta(s.shareWithUta);
      setUtaDiscordWebhookUrl(s.utaDiscordWebhookUrl);
      setTelegramBotTokenInput('');
      setTelegramChatIdInput('');
      setStatusMsg({
        type: 'ok',
        text: clearTelegram
          ? 'Stored Telegram credentials cleared.'
          : 'Telegram & UTA notification channel settings saved.',
      });
    } else if (res.error) {
      setStatusMsg({ type: 'err', text: res.error });
    }
  };

  const handleCreateRule = async (e: React.FormEvent) => {
    e.preventDefault();
    const numericThreshold = Number(alertThreshold);
    if (!Number.isFinite(numericThreshold) || numericThreshold <= 0) {
      setStatusMsg({ type: 'err', text: 'Enter a positive threshold value for the alert rule.' });
      return;
    }
    const resolvedSymbol = SYMBOL_REQUIRED_RULES.has(alertType)
      ? alertSymbol
      : SYMBOL_OPTIONAL_RULES.has(alertType) && alertSymbol !== 'ANY'
        ? alertSymbol
        : undefined;
    const ok = await runAction(
      'create-alert',
      () =>
        onCreateAlertRule({
          ruleType: alertType,
          symbol: resolvedSymbol,
          threshold: numericThreshold,
          cooldownMin: alertCooldownMin,
          note: alertNote.trim(),
        }),
      'Custom alert rule created.'
    );
    if (ok) {
      setAlertThreshold('');
      setAlertNote('');
    }
  };

  const showSymbolPicker = SYMBOL_REQUIRED_RULES.has(alertType) || SYMBOL_OPTIONAL_RULES.has(alertType);
  const selectedSymbolMark = alertSymbol !== 'ANY' ? tickers[alertSymbol]?.price ?? null : null;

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
                Telegram:{' '}
                {notifSettings
                  ? notifSettings.telegramConfigured
                    ? notifSettings.telegramEnabled
                      ? notifSettings.telegramSource === 'STORED'
                        ? 'Encrypted DB'
                        : 'Environment'
                      : 'Paused'
                    : 'Not Configured'
                  : config.telegramEnabled
                    ? 'Configured'
                    : 'Not Configured'}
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
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-text-primary">
              Market Feed Health &amp; Portfolio Ops
            </h2>
            <span className="font-mono text-[11px] text-text-muted">
              Preferred: {wsHealth.preferredFeed ?? 'AUTO'}
            </span>
          </div>

          {onSelectMarketFeed && (
            <div className="rounded-md border border-border-subtle bg-surface p-2.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-text-secondary">
                  Public Market WebSocket Source
                </span>
                {switchingMarketFeed && (
                  <span className="font-mono text-[10px] text-accent-primary">Switching...</span>
                )}
              </div>
              <div
                role="radiogroup"
                aria-label="Public market WebSocket source"
                className="grid grid-cols-3 gap-1.5"
              >
                {(
                  [
                    { value: 'AUTO', label: 'Auto (Bybit → OKX)' },
                    { value: 'BYBIT', label: 'Bybit V5 WS' },
                    { value: 'OKX', label: 'OKX V5 Live' },
                  ] as const
                ).map((opt) => {
                  const active = (wsHealth.preferredFeed ?? 'AUTO') === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      disabled={switchingMarketFeed}
                      data-testid={`risk-feed-select-${opt.value.toLowerCase()}`}
                      onClick={() =>
                        void runAction(
                          `feed-${opt.value}`,
                          () => onSelectMarketFeed(opt.value),
                          `Switched public market feed preference to ${opt.label}.`
                        )
                      }
                      className={`rounded-md border px-2 py-1.5 text-[11px] font-semibold transition-colors min-h-[34px] disabled:opacity-50 ${
                        active
                          ? 'border-accent-primary bg-accent-primary/20 text-text-primary'
                          : 'border-border-subtle bg-surface-elevated text-text-secondary hover:text-text-primary hover:bg-surface-hover'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="grid grid-cols-2 gap-2.5 text-xs">
            <div className="rounded-md border border-border-subtle bg-surface p-2.5">
              <span className="block text-[11px] text-text-muted">Public Market Feed</span>
              <span
                className={`font-mono font-semibold ${
                  wsHealth.feedSource === 'OKX_PUBLIC_FALLBACK' && wsHealth.publicWsConnected
                    ? (wsHealth.preferredFeed ?? 'AUTO') === 'OKX'
                      ? 'text-semantic-green'
                      : 'text-semantic-amber'
                    : wsHealth.feedSource === 'SIMULATED_FALLBACK'
                      ? 'text-semantic-amber'
                      : wsHealth.publicWsConnected
                        ? 'text-semantic-green'
                        : 'text-semantic-red'
                }`}
              >
                {wsHealth.feedSource === 'OKX_PUBLIC_FALLBACK' && wsHealth.publicWsConnected
                  ? (wsHealth.preferredFeed ?? 'AUTO') === 'OKX'
                    ? 'OKX V5 Live'
                    : 'OKX Fallback Live'
                  : wsHealth.feedSource === 'SIMULATED_FALLBACK'
                    ? 'Simulated Fallback'
                    : wsHealth.publicWsConnected
                      ? 'Bybit WS Connected'
                      : 'Bybit WS Disconnected'}
              </span>
              <span className="block text-[11px] text-text-muted mt-0.5 truncate" title={wsHealth.feedSource}>
                {wsHealth.feedSource === 'OKX_PUBLIC_FALLBACK'
                  ? (wsHealth.preferredFeed ?? 'AUTO') === 'OKX'
                    ? 'Selected: OKX V5 USDT-Perp'
                    : 'Bybit WS unavailable · OKX V5'
                  : wsHealth.feedSource === 'SIMULATED_FALLBACK'
                    ? 'Bybit & OKX unreachable'
                    : wsHealth.feedSource}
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

      {/* Unified Telegram & UTA Alert Channels */}
      {onUpdateNotificationSettings && (
        <section
          aria-label="Telegram and UTA alert channels"
          data-testid="notification-channels-section"
          className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-3.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-text-primary">
                Telegram &amp; UTA Notification Channels
              </h2>
              <p className="text-xs text-text-muted">
                Encrypted with AES-256-GCM in SQLite (falls back to environment variables if unset). Shared across Single-Strategy, Risk, AI Desk, and UTA 7-Engine Portfolio alerts.
              </p>
            </div>
            <span className="font-mono text-[11px] text-text-muted whitespace-nowrap">
              Telegram:{' '}
              <strong
                className={
                  notifSettings?.telegramConfigured
                    ? 'text-semantic-green'
                    : 'text-text-secondary'
                }
              >
                {notifSettings?.telegramSource === 'STORED'
                  ? 'Encrypted DB'
                  : notifSettings?.telegramSource === 'ENV'
                    ? 'Environment'
                    : 'Not Configured'}
              </strong>
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            <div>
              <label htmlFor="tg-bot-token" className="block text-xs text-text-muted mb-1">
                Telegram Bot Token {notifSettings?.telegramBotTokenMasked ? `(${notifSettings.telegramBotTokenMasked})` : ''}
              </label>
              <input
                id="tg-bot-token"
                type="password"
                autoComplete="off"
                value={telegramBotTokenInput}
                onChange={(e) => setTelegramBotTokenInput(e.target.value)}
                placeholder={
                  notifSettings?.telegramConfigured
                    ? 'Leave blank to keep stored token'
                    : '123456789:AA...'
                }
                className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono text-text-primary placeholder:text-text-muted min-h-[40px]"
              />
            </div>

            <div>
              <label htmlFor="tg-chat-id" className="block text-xs text-text-muted mb-1">
                Telegram Chat ID {notifSettings?.telegramChatIdMasked ? `(${notifSettings.telegramChatIdMasked})` : ''}
              </label>
              <input
                id="tg-chat-id"
                type="text"
                autoComplete="off"
                value={telegramChatIdInput}
                onChange={(e) => setTelegramChatIdInput(e.target.value)}
                placeholder={
                  notifSettings?.telegramConfigured
                    ? 'Leave blank to keep stored chat ID'
                    : '-1001234567890'
                }
                className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono text-text-primary placeholder:text-text-muted min-h-[40px]"
              />
            </div>

            <div>
              <label htmlFor="uta-discord-override" className="block text-xs text-text-muted mb-1">
                UTA Dedicated Discord Webhook (optional override)
              </label>
              <input
                id="uta-discord-override"
                type="url"
                value={utaDiscordWebhookUrl}
                onChange={(e) => setUtaDiscordWebhookUrl(e.target.value)}
                placeholder="Uses primary Discord webhook if blank"
                className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono text-text-primary placeholder:text-text-muted min-h-[40px]"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <label className="flex items-start gap-2 rounded-md border border-border-subtle bg-surface px-3 py-2 cursor-pointer min-h-[40px]">
              <input
                type="checkbox"
                checked={telegramEnabled}
                onChange={(e) => setTelegramEnabled(e.target.checked)}
                className="mt-0.5 h-3.5 w-3.5 accent-accent-primary shrink-0"
              />
              <span className="text-[11px] leading-snug text-text-secondary">
                <strong className="font-medium text-text-primary">Enable Telegram Delivery</strong> — Dispatch alerts, circuit breakers, and AI Desk briefings to Telegram.
              </span>
            </label>

            <label className="flex items-start gap-2 rounded-md border border-border-subtle bg-surface px-3 py-2 cursor-pointer min-h-[40px]">
              <input
                type="checkbox"
                checked={shareChannelsWithUta}
                onChange={(e) => setShareChannelsWithUta(e.target.checked)}
                className="mt-0.5 h-3.5 w-3.5 accent-accent-primary shrink-0"
              />
              <span className="text-[11px] leading-snug text-text-secondary">
                <strong className="font-medium text-text-primary">Share Channels with UTA 7-Engine</strong> — Route UTA emergency flattens and live alerts to Discord &amp; Telegram.
              </span>
            </label>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="flex items-center gap-2">
              {notifSettings?.telegramSource === 'STORED' && (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void handleSaveNotificationChannels(true)}
                  className="rounded-md border border-border-strong bg-surface px-3 py-1.5 text-xs font-medium text-text-muted hover:text-semantic-red hover:border-semantic-red/40 disabled:opacity-40 whitespace-nowrap min-h-[38px]"
                >
                  Clear Stored Telegram
                </button>
              )}
              <button
                type="button"
                disabled={busyAction === 'test-alert'}
                onClick={() => void handleTestAlertClick()}
                className="inline-flex items-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-1.5 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover disabled:opacity-50 whitespace-nowrap min-h-[38px]"
              >
                <BellRing className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{busyAction === 'test-alert' ? 'Testing...' : 'Send Test Alert'}</span>
              </button>
            </div>

            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => void handleSaveNotificationChannels(false)}
              className="rounded-md bg-accent-primary px-3.5 py-2 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover disabled:opacity-50 whitespace-nowrap min-h-[38px]"
            >
              {busyAction === 'save-channels' ? 'Saving...' : 'Save Channels'}
            </button>
          </div>
        </section>
      )}

      {/* Custom Market, Risk, Funding, MMR & System Alerts */}
      <section
        aria-label="Custom alert rules"
        data-testid="custom-alerts-section"
        className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="flex items-center gap-2">
              <Bell className="h-4 w-4 text-accent-primary shrink-0" aria-hidden="true" />
              <h2 className="text-sm font-semibold text-text-primary">
                Custom Alert Rules
              </h2>
            </div>
            <p className="text-xs text-text-muted mt-0.5">
              Evaluated live on price ticks and 10-second risk heartbeats (funding, UTA MMR, WS health, and position PnL %). Persisted to Notification Center and Discord/Telegram.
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
              onChange={(e) => {
                const nextType = e.target.value as AlertRuleType;
                setAlertType(nextType);
                if (SYMBOL_REQUIRED_RULES.has(nextType) && alertSymbol === 'ANY') {
                  setAlertSymbol(alertSymbolOptions[0] ?? 'BTCUSDT');
                } else if (SYMBOL_OPTIONAL_RULES.has(nextType)) {
                  setAlertSymbol('ANY');
                }
              }}
              className="w-full rounded-md border border-border-strong bg-surface-elevated px-2.5 py-2 text-xs text-text-primary min-h-[38px]"
            >
              <option value="PRICE_ABOVE">Price Above (≥)</option>
              <option value="PRICE_BELOW">Price Below (≤)</option>
              <option value="DRAWDOWN_ABOVE">Drawdown Above (%)</option>
              <option value="FUNDING_ABS_ABOVE">Abs Funding Rate Above (%)</option>
              <option value="MMR_ABOVE">UTA MMR Above (%)</option>
              <option value="WS_DISCONNECT">WS Disconnect Duration (sec)</option>
              <option value="POSITION_PNL_PCT_ABOVE">Position uPnL Above (+%)</option>
              <option value="POSITION_PNL_PCT_BELOW">Position uPnL Below (-%)</option>
            </select>
          </div>

          {showSymbolPicker && (
            <div>
              <label htmlFor="alert-rule-symbol" className="block text-[11px] text-text-muted mb-1">
                Symbol {SYMBOL_OPTIONAL_RULES.has(alertType) ? '(optional)' : ''}
              </label>
              <select
                id="alert-rule-symbol"
                value={alertSymbol}
                onChange={(e) => setAlertSymbol(e.target.value)}
                className="w-full rounded-md border border-border-strong bg-surface-elevated px-2.5 py-2 text-xs font-mono text-text-primary min-h-[38px]"
              >
                {SYMBOL_OPTIONAL_RULES.has(alertType) && (
                  <option value="ANY">Any Symbol</option>
                )}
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
                : alertType === 'FUNDING_ABS_ABOVE'
                  ? '|Funding| (%/8h)'
                  : alertType === 'MMR_ABOVE'
                    ? 'UTA MMR (%)'
                    : alertType === 'WS_DISCONNECT'
                      ? 'Disconnect (sec)'
                      : alertType === 'POSITION_PNL_PCT_ABOVE'
                        ? 'Position Gain (+%)'
                        : alertType === 'POSITION_PNL_PCT_BELOW'
                          ? 'Position Loss (-%)'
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
                  : alertType === 'FUNDING_ABS_ABOVE'
                    ? '0.05'
                    : alertType === 'MMR_ABOVE'
                      ? '55'
                      : alertType === 'WS_DISCONNECT'
                        ? '60'
                        : alertType === 'POSITION_PNL_PCT_ABOVE' || alertType === 'POSITION_PNL_PCT_BELOW'
                          ? '10'
                          : selectedSymbolMark
                            ? String(
                                Number(
                                  (
                                    selectedSymbolMark * (alertType === 'PRICE_ABOVE' ? 1.03 : 0.97)
                                  ).toPrecision(5)
                                )
                              )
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

          <div className={!showSymbolPicker ? 'lg:col-span-2' : ''}>
            <label htmlFor="alert-rule-note" className="block text-[11px] text-text-muted mb-1">
              Note (optional)
            </label>
            <input
              id="alert-rule-note"
              type="text"
              maxLength={120}
              value={alertNote}
              onChange={(e) => setAlertNote(e.target.value)}
              placeholder="Breakout watch, funding spike, margin guard..."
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
            No custom alert rules configured yet. Add a price, drawdown, funding, MMR, WS disconnect, or position PnL threshold above.
          </div>
        ) : (
          <>
            {/* Mobile Stacked Cards */}
            <div className="sm:hidden space-y-2">
              {alertRules.map((rule) => {
                const conditionLabel = formatAlertRuleCondition(rule);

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
                          className={`rounded border px-2.5 py-1 text-[11px] font-medium min-h-[40px] ${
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
                          className="rounded border border-border-strong bg-surface-elevated p-2 text-text-muted hover:text-semantic-red min-h-[40px] min-w-[40px] flex items-center justify-center"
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
                    const conditionLabel = formatAlertRuleCondition(rule);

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
                className={`rounded px-2.5 py-1 text-[11px] font-mono transition-colors min-h-[38px] sm:min-h-[34px] ${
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
              className="inline-flex items-center gap-1 rounded border border-border-strong bg-surface px-2.5 py-1 text-[11px] font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover transition-colors whitespace-nowrap min-h-[38px] sm:min-h-[34px]"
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
