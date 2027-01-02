import type { DashboardState, WsHealth } from '../../shared/schemas/trading';
import type { UtaPortfolioStateResponse } from '../../shared/schemas/utaPortfolioSpec';
import { timeframeToMs } from '../../shared/utils/timeframes';

export interface MarketFeedStatusDisplay {
  label: string;
  shortLabel: string;
  detail: string;
  title: string;
  dotTone: 'green' | 'amber' | 'red';
  textTone: 'muted' | 'amber' | 'red' | 'green';
  isFallback: boolean;
  isOkxFallback: boolean;
  isSimulatedFallback: boolean;
}

export function getMarketFeedStatusDisplay(
  wsHealth: WsHealth | null | undefined,
  dashboardWsConnected: boolean
): MarketFeedStatusDisplay {
  const preferredFeed = wsHealth?.preferredFeed ?? 'AUTO';

  if (!dashboardWsConnected || !wsHealth) {
    return {
      label: 'Stream: Reconnecting',
      shortLabel: 'Offline',
      detail: 'Dashboard stream reconnecting',
      title: 'Dashboard WebSocket reconnecting...',
      dotTone: 'red',
      textTone: 'red',
      isFallback: false,
      isOkxFallback: false,
      isSimulatedFallback: false,
    };
  }

  if (wsHealth.feedSource === 'OKX_PUBLIC_FALLBACK' && wsHealth.publicWsConnected) {
    if (preferredFeed === 'OKX') {
      return {
        label: 'OKX Feed: Live',
        shortLabel: 'OKX Live',
        detail: 'Selected: OKX V5 USDT-Perp',
        title: 'OKX V5 USDT-Perp public feed selected and streaming live prices & candles',
        dotTone: 'green',
        textTone: 'green',
        isFallback: false,
        isOkxFallback: true,
        isSimulatedFallback: false,
      };
    }
    return {
      label: 'OKX Fallback: Live',
      shortLabel: 'OKX Live',
      detail: 'Auto fallback · Bybit WS unavailable',
      title:
        'Auto mode: Bybit WS unavailable — streaming live USDT-Perp prices, orderbooks, and candles via OKX V5 fallback',
      dotTone: 'green',
      textTone: 'amber',
      isFallback: true,
      isOkxFallback: true,
      isSimulatedFallback: false,
    };
  }

  if (wsHealth.feedSource === 'SIMULATED_FALLBACK') {
    return {
      label: 'Feed: Simulated',
      shortLabel: 'Sim',
      detail: 'Public feeds unreachable · Paper fallback',
      title: 'Public market feeds unreachable — using deterministic paper feed',
      dotTone: 'amber',
      textTone: 'amber',
      isFallback: true,
      isOkxFallback: false,
      isSimulatedFallback: true,
    };
  }

  if (wsHealth.publicWsConnected) {
    return {
      label: 'Bybit WS: Live',
      shortLabel: 'Live',
      detail: wsHealth.feedSource,
      title: `Bybit V5 public WebSocket connected (${wsHealth.feedSource})`,
      dotTone: 'green',
      textTone: 'muted',
      isFallback: false,
      isOkxFallback: false,
      isSimulatedFallback: false,
    };
  }

  if (preferredFeed === 'BYBIT') {
    return {
      label: 'Bybit WS: Offline',
      shortLabel: 'Offline',
      detail: 'Pinned to Bybit WS (unreachable)',
      title: 'Feed is pinned to Bybit WS, which is currently unreachable. Switch to Auto or OKX Live.',
      dotTone: 'red',
      textTone: 'red',
      isFallback: false,
      isOkxFallback: false,
      isSimulatedFallback: false,
    };
  }

  return {
    label: 'Bybit WS: Reconnecting',
    shortLabel: 'Down',
    detail: `Reconnects: ${wsHealth.reconnectCount}`,
    title: `Bybit public WebSocket disconnected (reconnects: ${wsHealth.reconnectCount})`,
    dotTone: 'red',
    textTone: 'red',
    isFallback: false,
    isOkxFallback: false,
    isSimulatedFallback: false,
  };
}

export type BotHealthLevel = 'HEALTHY' | 'WARNING' | 'ERROR' | 'PAUSED' | 'IDLE';

export interface BotHealthCheckItem {
  id: string;
  label: string;
  value: string;
  level: BotHealthLevel;
  detail?: string;
}

export type BotHealthActionId =
  | 'resume'
  | 'sync'
  | 'open-setup'
  | 'open-risk'
  | 'fetch-prem'
  | 'paper-eval';

export interface BotHealthIssue {
  severity: 'ERROR' | 'WARNING';
  title: string;
  detail: string;
  timestamp?: number | null;
  actionId?: BotHealthActionId;
  actionLabel?: string;
}

export interface BotHealthLogPreview {
  id: number;
  timestamp: number;
  level: string;
  component: string;
  message: string;
}

export interface BotHealthSummary {
  level: BotHealthLevel;
  badgeLabel: string;
  headline: string;
  subline: string;
  checkedAt: number;
  checks: BotHealthCheckItem[];
  issues: BotHealthIssue[];
  recentLogs: BotHealthLogPreview[];
}

const ONE_MINUTE_MS = 60_000;
const ONE_HOUR_MS = 3_600_000;

export function formatRelativeAge(ts: number | null | undefined, nowMs = Date.now()): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return 'Never';
  const diff = Math.max(0, nowMs - ts);
  if (diff < 10_000) return 'Just now';
  if (diff < ONE_MINUTE_MS) return `${Math.floor(diff / 1000)}s ago`;
  if (diff < ONE_HOUR_MS) return `${Math.floor(diff / ONE_MINUTE_MS)}m ago`;
  if (diff < 24 * ONE_HOUR_MS) return `${Math.floor(diff / ONE_HOUR_MS)}h ago`;
  return `${Math.floor(diff / (24 * ONE_HOUR_MS))}d ago`;
}

export function getHealthDotClass(level: BotHealthLevel, pulse = false): string {
  switch (level) {
    case 'HEALTHY':
      return pulse ? 'bg-semantic-green animate-pulse' : 'bg-semantic-green';
    case 'WARNING':
      return 'bg-semantic-amber';
    case 'ERROR':
      return 'bg-semantic-red';
    case 'PAUSED':
      return 'bg-semantic-amber/80';
    case 'IDLE':
    default:
      return 'bg-text-muted';
  }
}

export function getHealthShortLabel(level: BotHealthLevel): string {
  switch (level) {
    case 'HEALTHY':
      return 'Healthy';
    case 'WARNING':
      return 'Warning';
    case 'ERROR':
      return 'Issue';
    case 'PAUSED':
      return 'Paused';
    case 'IDLE':
    default:
      return 'Idle';
  }
}

export function getHealthTextClass(level: BotHealthLevel): string {
  switch (level) {
    case 'HEALTHY':
      return 'text-semantic-green';
    case 'WARNING':
      return 'text-semantic-amber';
    case 'ERROR':
      return 'text-semantic-red';
    case 'PAUSED':
      return 'text-semantic-amber';
    case 'IDLE':
    default:
      return 'text-text-muted';
  }
}

export function getHealthBadgeClass(level: BotHealthLevel): string {
  switch (level) {
    case 'HEALTHY':
      return 'border-semantic-green/50 bg-semantic-green-muted/35 text-semantic-green';
    case 'WARNING':
      return 'border-semantic-amber/50 bg-semantic-amber-muted/35 text-semantic-amber';
    case 'ERROR':
      return 'border-semantic-red/50 bg-semantic-red-muted/40 text-semantic-red';
    case 'PAUSED':
      return 'border-semantic-amber/40 bg-surface text-semantic-amber';
    case 'IDLE':
    default:
      return 'border-border-strong bg-surface text-text-muted';
  }
}

function worstLevel(levels: BotHealthLevel[]): BotHealthLevel {
  if (levels.includes('ERROR')) return 'ERROR';
  if (levels.includes('WARNING')) return 'WARNING';
  if (levels.includes('PAUSED')) return 'PAUSED';
  if (levels.includes('HEALTHY')) return 'HEALTHY';
  return 'IDLE';
}

export function evaluateSingleStrategyHealth(
  state: DashboardState,
  nowMs = Date.now()
): BotHealthSummary {
  const { config, wsHealth, netExposures, sleeves, recentLogs, accounts, isConsolidated } = state;
  const isRemote = config.mode !== 'PAPER';
  const enabledSleeves = sleeves.filter((s) => s.enabled);
  const issues: BotHealthIssue[] = [];

  // 1. Bot state / drawdown breaker
  let botStateLevel: BotHealthLevel = 'HEALTHY';
  let botStateValue = 'Active';
  let botStateDetail = `${enabledSleeves.length}/${sleeves.length} sleeves enabled in ${config.mode}`;

  if (isConsolidated && accounts.length > 0) {
    const trippedAccts = accounts.filter((a) => a.dailyDrawdownTripped);
    const pausedAccts = accounts.filter((a) => a.botPaused && !a.dailyDrawdownTripped);
    const activeAccts = accounts.filter((a) => !a.botPaused && !a.dailyDrawdownTripped);
    if (trippedAccts.length > 0) {
      botStateLevel = 'ERROR';
      botStateValue = `${trippedAccts.length} Tripped`;
      botStateDetail = `Breaker tripped on ${trippedAccts.map((a) => a.name).join(', ')}`;
      issues.push({
        severity: 'ERROR',
        title: `Drawdown breaker tripped (${trippedAccts.length} account${trippedAccts.length > 1 ? 's' : ''})`,
        detail: `${trippedAccts.map((a) => a.name).join(', ')} halted by daily drawdown limit.`,
        actionId: 'open-risk',
        actionLabel: 'Open Risk & Logs',
      });
    } else if (activeAccts.length === 0 && pausedAccts.length > 0) {
      botStateLevel = 'PAUSED';
      botStateValue = `All Paused (${pausedAccts.length})`;
      botStateDetail = 'No accounts are currently trading';
    } else if (pausedAccts.length > 0) {
      botStateLevel = 'HEALTHY';
      botStateValue = `${activeAccts.length} On · ${pausedAccts.length} Paused`;
      botStateDetail = `Paused: ${pausedAccts.map((a) => a.name).join(', ')}`;
    } else {
      botStateValue = `${activeAccts.length} Active`;
    }
  } else if (config.dailyDrawdownTripped) {
    botStateLevel = 'ERROR';
    botStateValue = 'Breaker Tripped';
    botStateDetail = `Daily drawdown cap (${config.maxDailyDrawdownPct}%) triggered`;
    issues.push({
      severity: 'ERROR',
      title: 'Daily drawdown circuit breaker tripped',
      detail: `Trading halted after reaching the ${config.maxDailyDrawdownPct}% daily drawdown limit. Review positions before resetting.`,
      actionId: 'open-risk',
      actionLabel: 'Reset in Risk & Logs',
    });
  } else if (config.botPaused) {
    botStateLevel = 'PAUSED';
    botStateValue = 'Paused';
    botStateDetail = 'New entries and exits are suspended until resumed';
    issues.push({
      severity: 'WARNING',
      title: 'Bot is paused',
      detail: 'Strategy monitoring is active, but execution is paused. Resume when ready to trade the next closed candle.',
      actionId: 'resume',
      actionLabel: 'Resume Bot',
    });
  } else if (enabledSleeves.length === 0) {
    botStateLevel = 'IDLE';
    botStateValue = '0 Sleeves On';
    botStateDetail = 'Enable at least one sleeve in Setup & Safety';
  }

  // 2. Market WS / Feed Source
  const tickAgeMs = wsHealth.lastTickAt ? nowMs - wsHealth.lastTickAt : null;
  const preferredFeed = wsHealth.preferredFeed ?? 'AUTO';
  let marketWsLevel: BotHealthLevel = 'HEALTHY';
  let marketWsValue =
    wsHealth.feedSource === 'OKX_PUBLIC_FALLBACK'
      ? `${preferredFeed === 'OKX' ? 'OKX Live' : 'OKX Fallback'} · ${formatRelativeAge(wsHealth.lastTickAt, nowMs)}`
      : wsHealth.feedSource === 'SIMULATED_FALLBACK'
        ? 'Simulated Feed'
        : `Live · ${formatRelativeAge(wsHealth.lastTickAt, nowMs)}`;
  let marketWsDetail =
    wsHealth.feedSource === 'OKX_PUBLIC_FALLBACK'
      ? `${preferredFeed === 'OKX' ? 'Selected OKX V5 USDT-Perp live feed' : 'Bybit WS unavailable — live OKX V5 USDT-Perp fallback'} · Latency ${wsHealth.latencyMs}ms · Skew ${Math.round(wsHealth.clockSkewMs)}ms`
      : `Feed: ${wsHealth.feedSource} · Latency ${wsHealth.latencyMs}ms · Skew ${Math.round(wsHealth.clockSkewMs)}ms`;

  if (isRemote && wsHealth.feedSource === 'SIMULATED_FALLBACK') {
    marketWsLevel = 'ERROR';
    marketWsValue = 'Simulated Feed!';
    issues.push({
      severity: 'ERROR',
      title: 'Using simulated market feed in non-PAPER mode',
      detail: `Account mode is ${config.mode}, but market data fell back to SIMULATED_FALLBACK.`,
      actionId: 'open-risk',
      actionLabel: 'Inspect Risk & Logs',
    });
  } else if (isRemote && wsHealth.feedSource === 'OKX_PUBLIC_FALLBACK') {
    marketWsLevel = 'WARNING';
    marketWsValue = `OKX Fallback · ${formatRelativeAge(wsHealth.lastTickAt, nowMs)}`;
    issues.push({
      severity: 'WARNING',
      title: 'Bybit public market feed unavailable — using live OKX fallback',
      detail: `Account mode is ${config.mode}; live prices and candles are streamed from OKX V5 USDT-Perp while Bybit public endpoints are unavailable.`,
      actionId: 'open-risk',
      actionLabel: 'Inspect Risk & Logs',
    });
  } else if (!wsHealth.publicWsConnected) {
    marketWsLevel = config.botPaused ? 'WARNING' : 'ERROR';
    marketWsValue = 'Disconnected';
    issues.push({
      severity: marketWsLevel === 'ERROR' ? 'ERROR' : 'WARNING',
      title: 'Bybit public WebSocket disconnected',
      detail: `Reconnect count: ${wsHealth.reconnectCount}. Live prices may be stale.`,
      actionId: 'sync',
      actionLabel: 'Sync Account',
    });
  } else if (tickAgeMs !== null && tickAgeMs > 2 * ONE_MINUTE_MS) {
    marketWsLevel = 'WARNING';
    marketWsValue = `Stale · ${formatRelativeAge(wsHealth.lastTickAt, nowMs)}`;
    issues.push({
      severity: 'WARNING',
      title: 'Market data tick is stale',
      detail: `Last public tick received ${formatRelativeAge(wsHealth.lastTickAt, nowMs)}.`,
    });
  } else if (Math.abs(wsHealth.clockSkewMs) > 2000) {
    marketWsLevel = 'WARNING';
    marketWsValue = `Skew ${Math.round(wsHealth.clockSkewMs)}ms`;
    issues.push({
      severity: 'WARNING',
      title: 'Exchange clock skew exceeds 2s',
      detail: `Current skew is ${Math.round(wsHealth.clockSkewMs)}ms, which can cause Bybit signature rejections.`,
    });
  }

  // 3. Private WS
  let privateWsLevel: BotHealthLevel = 'IDLE';
  let privateWsValue = 'Not required (PAPER)';
  let privateWsDetail = 'Paper mode uses internal simulated order fills';

  const remoteAccounts = isConsolidated
    ? accounts.filter((a) => a.mode !== 'PAPER')
    : isRemote
      ? accounts.filter((a) => a.id === state.selectedAccountId)
      : [];

  if (remoteAccounts.length > 0) {
    const unauthed = remoteAccounts.filter(
      (a) => !a.privateWsConnected || !a.privateWsAuthenticated
    );
    if (unauthed.length > 0) {
      privateWsLevel = 'WARNING';
      privateWsValue = `${remoteAccounts.length - unauthed.length}/${remoteAccounts.length} Auth`;
      privateWsDetail = `Pending/offline: ${unauthed.map((a) => a.name).join(', ')}`;
      issues.push({
        severity: 'WARNING',
        title: 'Private WebSocket not authenticated',
        detail: `Private stream offline or unauthenticated for: ${unauthed.map((a) => a.name).join(', ')}. Execution falls back to REST sync.`,
        actionId: 'sync',
        actionLabel: 'Sync Account',
      });
    } else {
      privateWsLevel = 'HEALTHY';
      privateWsValue = 'Authenticated';
      privateWsDetail = `Private stream live · ${formatRelativeAge(wsHealth.lastPrivateEventAt, nowMs)}`;
    }
  } else if (isRemote) {
    if (!wsHealth.privateWsConnected || !wsHealth.privateWsAuthenticated) {
      privateWsLevel = 'WARNING';
      privateWsValue = wsHealth.privateWsConnected ? 'Unauth' : 'Offline';
      privateWsDetail = `Reconnects: ${wsHealth.privateReconnectCount}`;
      issues.push({
        severity: 'WARNING',
        title: 'Private WebSocket unauthenticated',
        detail: `Bybit private stream is ${wsHealth.privateWsConnected ? 'connected but not authenticated' : 'disconnected'} in ${config.mode} mode.`,
        actionId: 'sync',
        actionLabel: 'Sync Account',
      });
    } else {
      privateWsLevel = 'HEALTHY';
      privateWsValue = 'Authenticated';
      privateWsDetail = `Last private event ${formatRelativeAge(wsHealth.lastPrivateEventAt, nowMs)}`;
    }
  }

  // 4. Sync & Stops (drift / missing stop)
  const missingStopCount = netExposures.filter((e) => e.status === 'MISSING_STOP').length;
  const driftCount = netExposures.filter((e) => e.status === 'DRIFT_DETECTED').length;
  let syncLevel: BotHealthLevel = 'HEALTHY';
  let syncValue = isRemote ? 'Synced' : 'Paper Virtual';
  let syncDetail = `${netExposures.length} tracked symbol exposure(s)`;

  if (missingStopCount > 0 || driftCount > 0) {
    syncLevel = 'ERROR';
    const parts: string[] = [];
    if (missingStopCount > 0) parts.push(`${missingStopCount} no stop`);
    if (driftCount > 0) parts.push(`${driftCount} drift`);
    syncValue = parts.join(' · ');
    syncDetail = 'Exchange exposure differs from virtual sleeve state';
    issues.push({
      severity: 'ERROR',
      title: 'Position sync or stop-loss issue detected',
      detail: `${missingStopCount} symbol(s) missing exchange stop-loss and ${driftCount} symbol(s) showing drift vs Bybit.`,
      actionId: 'sync',
      actionLabel: 'Sync Account',
    });
  }

  // 5. Latest Sleeve Bar Eval
  let latestEvalMs: number | null = null;
  let worstExpectedWindowMs = timeframeToMs(config.btcTimeframeOverride ?? '4H');
  for (const s of enabledSleeves) {
    if (s.lastEvaluatedCloseTime && (!latestEvalMs || s.lastEvaluatedCloseTime > latestEvalMs)) {
      latestEvalMs = s.lastEvaluatedCloseTime;
    }
    const tfWindow = timeframeToMs(s.timeframe);
    if (tfWindow > worstExpectedWindowMs) worstExpectedWindowMs = tfWindow;
  }
  let evalLevel: BotHealthLevel = 'HEALTHY';
  let evalValue = formatRelativeAge(latestEvalMs, nowMs);
  let evalDetail = latestEvalMs
    ? `Latest closed candle eval: ${new Date(latestEvalMs).toISOString().slice(0, 16).replace('T', ' ')} UTC`
    : 'Awaiting first closed candle evaluation';

  if (enabledSleeves.length === 0) {
    evalLevel = 'IDLE';
    evalValue = '—';
  } else if (latestEvalMs === null) {
    evalLevel = config.botPaused ? 'IDLE' : 'WARNING';
    evalValue = 'Pending';
  } else if (!config.botPaused && nowMs - latestEvalMs > worstExpectedWindowMs * 2) {
    evalLevel = 'WARNING';
    evalValue = `Stale · ${formatRelativeAge(latestEvalMs, nowMs)}`;
    issues.push({
      severity: 'WARNING',
      title: 'Sleeve candle evaluation looks stale',
      detail: `Last evaluated bar closed ${formatRelativeAge(latestEvalMs, nowMs)}, exceeding 2× the timeframe interval.`,
    });
  }

  // 6. Recent ERROR / RISK logs in last 1h
  const oneHourAgo = nowMs - ONE_HOUR_MS;
  const recentIssueLogs = recentLogs
    .filter((l) => (l.level === 'ERROR' || l.level === 'RISK') && l.timestamp >= oneHourAgo)
    .sort((a, b) => b.timestamp - a.timestamp);
  const errorCount1h = recentIssueLogs.length;
  const errorLevel: BotHealthLevel = errorCount1h > 0 ? 'WARNING' : 'HEALTHY';
  const errorValue = errorCount1h === 0 ? '0 errors' : `${errorCount1h} in 1h`;
  if (errorCount1h > 0) {
    const latest = recentIssueLogs[0];
    issues.push({
      severity: 'WARNING',
      title: `${errorCount1h} error/risk log${errorCount1h > 1 ? 's' : ''} in the last hour`,
      detail: `[${latest.component}] ${latest.message}`,
      timestamp: latest.timestamp,
      actionId: 'open-risk',
      actionLabel: 'View All Logs',
    });
  }

  const level =
    botStateLevel === 'PAUSED' &&
    marketWsLevel !== 'ERROR' &&
    syncLevel !== 'ERROR'
      ? 'PAUSED'
      : worstLevel([botStateLevel, marketWsLevel, privateWsLevel, syncLevel, evalLevel, errorLevel]);

  const badgeLabel =
    level === 'ERROR'
      ? 'ISSUE'
      : level === 'WARNING'
        ? 'WARNING'
        : level === 'PAUSED'
          ? 'PAUSED'
          : level === 'IDLE'
            ? 'IDLE'
            : 'HEALTHY';

  const errorIssueCount = issues.filter((i) => i.severity === 'ERROR').length;
  const headline =
    level === 'ERROR'
      ? `${errorIssueCount || 1} critical issue${errorIssueCount === 1 ? '' : 's'} — ${issues[0]?.title ?? 'Check details'}`
      : level === 'PAUSED'
        ? config.botPaused
          ? `Paused in ${config.mode} — not executing new trades`
          : `All accounts paused — not executing new trades`
        : level === 'IDLE'
          ? 'Idle — no enabled sleeves'
          : level === 'WARNING'
            ? `Active with ${issues.length} warning${issues.length === 1 ? '' : 's'} — ${issues[0]?.title ?? 'Review checks'}`
            : isConsolidated
              ? `Healthy across ${accounts.length} account${accounts.length === 1 ? '' : 's'}`
              : `Active & healthy in ${config.mode}`;

  const feedSubline = !wsHealth.publicWsConnected
    ? preferredFeed === 'BYBIT'
      ? 'Bybit WS offline (pinned)'
      : 'Public WS down'
    : wsHealth.feedSource === 'OKX_PUBLIC_FALLBACK'
      ? preferredFeed === 'OKX'
        ? 'OKX V5 live feed'
        : 'OKX live fallback (Bybit WS unavailable)'
      : wsHealth.feedSource === 'SIMULATED_FALLBACK'
        ? 'Simulated fallback feed'
        : 'Bybit WS live';

  const subline = isConsolidated
    ? `${enabledSleeves.length}/${sleeves.length} sleeves on · ${feedSubline}`
    : `${config.preset === 'CUSTOM_STRATEGY' && config.activeCustomStrategyId ? config.activeCustomStrategyId : config.preset} · ${enabledSleeves.length}/${sleeves.length} sleeves on · ${wsHealth.feedSource === 'OKX_PUBLIC_FALLBACK' ? `${preferredFeed === 'OKX' ? 'OKX live feed' : 'OKX live fallback'} · ` : ''}Last eval ${evalValue}`;

  return {
    level,
    badgeLabel,
    headline,
    subline,
    checkedAt: nowMs,
    checks: [
      { id: 'bot', label: 'Bot State', value: botStateValue, level: botStateLevel, detail: botStateDetail },
      { id: 'public-ws', label: 'Market WS', value: marketWsValue, level: marketWsLevel, detail: marketWsDetail },
      { id: 'private-ws', label: 'Private WS', value: privateWsValue, level: privateWsLevel, detail: privateWsDetail },
      { id: 'sync', label: 'Sync & Stops', value: syncValue, level: syncLevel, detail: syncDetail },
      { id: 'eval', label: 'Last Eval', value: evalValue, level: evalLevel, detail: evalDetail },
      { id: 'errors', label: 'Errors (1h)', value: errorValue, level: errorLevel, detail: errorCount1h > 0 ? 'Expand below to inspect recent error/risk entries' : 'No ERROR or RISK logs in the past 60m' },
    ],
    issues,
    recentLogs: recentLogs
      .filter((l) => l.level === 'ERROR' || l.level === 'RISK' || l.level === 'WARN')
      .slice(0, 5)
      .map((l) => ({
        id: l.id,
        timestamp: l.timestamp,
        level: l.level,
        component: l.component,
        message: l.message,
      })),
  };
}

export function evaluateUtaPortfolioHealth(
  state: UtaPortfolioStateResponse,
  hasUnsavedChanges = false,
  nowMs = Date.now()
): BotHealthSummary {
  const { spec, runtime, safetyWarnings, recentLogs } = state;
  const isRemote = spec.mode === 'DEMO' || spec.mode === 'TESTNET' || spec.mode === 'LIVE';
  const enabledSleeves = Object.values(spec.sleeves).filter((s) => s.enabled);
  const fourHEnabled =
    spec.sleeves.TREND_L.enabled || spec.sleeves.FLSH_R2.enabled || spec.sleeves.FLSH_Z25.enabled;
  const issues: BotHealthIssue[] = [];

  // 1. Runtime Mode & Enablement
  let runtimeLevel: BotHealthLevel = 'HEALTHY';
  let runtimeValue = `${spec.mode} ON`;
  let runtimeDetail = `${enabledSleeves.length}/7 sleeves enabled · ${state.computedGrossTarget.toFixed(2)}x gross target`;

  if (spec.mode === 'BACKTEST_ONLY') {
    runtimeLevel = 'IDLE';
    runtimeValue = 'BACKTEST_ONLY';
    runtimeDetail = 'Runtime disabled — switch mode in Setup & Safety to run Paper/Demo/Live';
  } else if (!spec.enabled) {
    runtimeLevel = 'PAUSED';
    runtimeValue = `${spec.mode} OFF`;
    runtimeDetail = 'Runtime is configured but disabled';
    issues.push({
      severity: 'WARNING',
      title: `Multi-Sleeve runtime is disabled (${spec.mode})`,
      detail: 'Enable Runtime Enabled in Setup & Safety to start the scheduler.',
      actionId: 'open-setup',
      actionLabel: 'Open Setup & Safety',
    });
  } else if (enabledSleeves.length === 0) {
    runtimeLevel = 'IDLE';
    runtimeValue = `${spec.mode} · 0 On`;
    runtimeDetail = 'All 7 sleeves are toggled off';
  }

  // 2. Scheduler & Tick Health
  const tickAgeMs = runtime.lastTickAt ? nowMs - runtime.lastTickAt : null;
  let schedLevel: BotHealthLevel = 'IDLE';
  let schedValue = 'Stopped';
  let schedDetail = runtime.lastEvaluatedAt
    ? `Last eval ${formatRelativeAge(runtime.lastEvaluatedAt, nowMs)}`
    : 'No evaluations yet';

  if (runtime.active) {
    if (!runtime.schedulerRunning) {
      schedLevel = 'ERROR';
      schedValue = 'Stopped!';
      schedDetail = 'Runtime is enabled, but the scheduler interval is not running';
      issues.push({
        severity: 'ERROR',
        title: 'UTA scheduler is not running',
        detail: `Mode is ${spec.mode} and enabled, but schedulerRunning is false. Re-save config or check recent logs.`,
        actionId: 'open-setup',
        actionLabel: 'Open Setup & Safety',
      });
    } else if (runtime.lastTickStatus === 'ERROR' || (runtime.consecutiveTickErrors ?? 0) > 0) {
      schedLevel = 'ERROR';
      const streak = runtime.consecutiveTickErrors ?? 1;
      schedValue = `Failed (${streak}×)`;
      schedDetail = runtime.lastTickError ?? 'Latest scheduler tick failed';
      issues.push({
        severity: 'ERROR',
        title: 'Latest scheduler tick failed',
        detail: runtime.lastTickError ?? 'Check the recent audit logs below for details.',
        timestamp: runtime.lastTickAt ?? null,
        actionId: 'open-setup',
        actionLabel: 'Check Setup & Safety',
      });
    } else if (tickAgeMs !== null && tickAgeMs > 5 * ONE_MINUTE_MS) {
      schedLevel = 'WARNING';
      schedValue = `Stale · ${formatRelativeAge(runtime.lastTickAt, nowMs)}`;
      issues.push({
        severity: 'WARNING',
        title: 'Scheduler tick is stale',
        detail: `Last tick ran ${formatRelativeAge(runtime.lastTickAt, nowMs)}.`,
      });
    } else {
      schedLevel = 'HEALTHY';
      const refTs = runtime.lastSuccessTickAt ?? runtime.lastTickAt ?? runtime.lastEvaluatedAt;
      schedValue = refTs ? `On · ${formatRelativeAge(refTs, nowMs)}` : 'Running';
      schedDetail = `Interval active · Last rebalance ${runtime.lastRebalanceDateUtc ?? 'Never'}`;
    }
  } else if (runtime.schedulerRunning) {
    schedLevel = 'WARNING';
    schedValue = 'Unexpected On';
    schedDetail = 'Scheduler running while runtime appears inactive';
  }

  // 3. Bybit Client & Subaccount
  let clientLevel: BotHealthLevel = 'IDLE';
  let clientValue = isRemote ? 'Disconnected' : 'Not needed';
  let clientDetail = spec.subaccount.dedicatedSubaccountId
    ? `Bound: ${spec.subaccount.subaccountLabel || spec.subaccount.dedicatedSubaccountId}`
    : 'No dedicated subaccount bound';

  if (isRemote) {
    if (!runtime.liveClientConnected) {
      clientLevel = runtime.active ? 'ERROR' : 'WARNING';
      clientValue = 'Disconnected';
      issues.push({
        severity: clientLevel === 'ERROR' ? 'ERROR' : 'WARNING',
        title: `Bybit ${spec.mode} client is disconnected`,
        detail: 'Check subaccount binding, API key permissions, and encryption key configuration.',
        actionId: 'open-setup',
        actionLabel: 'Open Setup & Safety',
      });
    } else if (
      runtime.active &&
      runtime.lastLiveReconcileAt &&
      nowMs - runtime.lastLiveReconcileAt > 5 * ONE_MINUTE_MS
    ) {
      clientLevel = 'WARNING';
      clientValue = `Sync stale (${formatRelativeAge(runtime.lastLiveReconcileAt, nowMs)})`;
      issues.push({
        severity: 'WARNING',
        title: 'Exchange reconcile is stale',
        detail: `Last live reconcile completed ${formatRelativeAge(runtime.lastLiveReconcileAt, nowMs)}.`,
      });
    } else {
      clientLevel = 'HEALTHY';
      clientValue = runtime.lastLiveReconcileAt
        ? `Connected · ${formatRelativeAge(runtime.lastLiveReconcileAt, nowMs)}`
        : 'Connected';
    }
  }

  // 4. Credentials & Encryption Key
  const hasUsableCreds =
    runtime.hasUsableCredentials ??
    Boolean(spec.subaccount.hasStoredCredentials || spec.subaccount.linkedApexAccountId);
  let credsLevel: BotHealthLevel = 'IDLE';
  let credsValue = runtime.encryptionKeyConfigured ? 'Key Ready' : 'No Enc Key';
  let credsDetail = spec.subaccount.dedicatedSubaccountId
    ? `Subaccount: ${spec.subaccount.dedicatedSubaccountId}`
    : 'Unbound';

  if (isRemote) {
    if (!runtime.encryptionKeyConfigured && !spec.subaccount.linkedApexAccountId) {
      credsLevel = 'ERROR';
      credsValue = 'No Enc Key';
      issues.push({
        severity: 'ERROR',
        title: 'Fail-closed encryption key missing',
        detail: 'Set ACCOUNT_ENCRYPTION_KEY or APP_AUTH_SECRET before binding standalone API keys or running remote modes.',
        actionId: 'open-setup',
        actionLabel: 'Open Setup & Safety',
      });
    } else if (!spec.subaccount.dedicatedSubaccountId || !hasUsableCreds) {
      credsLevel = runtime.active ? 'ERROR' : 'WARNING';
      credsValue = 'Unbound / No Keys';
      issues.push({
        severity: credsLevel === 'ERROR' ? 'ERROR' : 'WARNING',
        title: 'Dedicated subaccount credentials missing',
        detail: `Bind a dedicated subaccount with valid credentials for ${spec.mode} mode.`,
        actionId: 'open-setup',
        actionLabel: 'Bind Subaccount',
      });
    } else {
      credsLevel = 'HEALTHY';
      credsValue = 'Subacct Ready';
    }
  } else if (!runtime.encryptionKeyConfigured) {
    credsLevel = 'WARNING';
    credsValue = 'No Enc Key';
  }

  // 5. Prem 4H Cache
  let premLevel: BotHealthLevel = 'IDLE';
  let premValue = `${runtime.premCacheBars.toLocaleString()} bars`;
  let premDetail = `${runtime.premCacheSymbols} symbol(s) cached`;

  if (fourHEnabled && runtime.premCacheBars === 0) {
    premLevel = runtime.active ? 'WARNING' : 'IDLE';
    premValue = 'Empty (0 bars)';
    if (runtime.active) {
      issues.push({
        severity: 'WARNING',
        title: '4H premium index cache is empty',
        detail: 'TREND_L, FLSH_R2, and FLSH_Z25 rely on 4H premium bars. Fetch prem_4h to populate the cache.',
        actionId: 'fetch-prem',
        actionLabel: 'Fetch prem_4h',
      });
    }
  } else if (runtime.premCacheBars > 0) {
    premLevel = 'HEALTHY';
  }

  // 6. Errors (1h)
  const oneHourAgo = nowMs - ONE_HOUR_MS;
  const derivedErrors1h = recentLogs.filter(
    (entry) => (entry.level === 'ERROR' || entry.level === 'RISK') && entry.timestamp >= oneHourAgo
  ).length;
  const errorCount1h = runtime.recentErrorCount1h ?? derivedErrors1h;
  const errLevel: BotHealthLevel = errorCount1h > 0 ? 'WARNING' : 'HEALTHY';
  const errValue = errorCount1h === 0 ? '0 errors' : `${errorCount1h} in 1h`;
  if (errorCount1h > 0 && runtime.lastTickStatus !== 'ERROR') {
    const latestErr = recentLogs.find(
      (l) => (l.level === 'ERROR' || l.level === 'RISK') && l.timestamp >= oneHourAgo
    );
    issues.push({
      severity: 'WARNING',
      title: `${errorCount1h} error/risk log${errorCount1h > 1 ? 's' : ''} in the last hour`,
      detail: latestErr ? `[${latestErr.component}] ${latestErr.message}` : 'Check recent audit logs.',
      timestamp: latestErr?.timestamp ?? null,
    });
  }

  // Unsaved config changes notice (soft warning)
  if (hasUnsavedChanges) {
    issues.push({
      severity: 'WARNING',
      title: 'Unsaved configuration changes',
      detail: 'Open Setup & Safety and click Save Portfolio Config to apply pending edits.',
      actionId: 'open-setup',
      actionLabel: 'Review Changes',
    });
  }

  // Critical safety warnings when actively enabled
  const criticalSafetyWarnings = runtime.active
    ? safetyWarnings.filter((w) => w.severity === 'CRITICAL')
    : [];
  const safetyWarnLevel: BotHealthLevel =
    criticalSafetyWarnings.length > 0 ? 'WARNING' : 'HEALTHY';

  const coreLevel = worstLevel([
    runtimeLevel,
    schedLevel,
    clientLevel,
    credsLevel,
    premLevel,
    errLevel,
    safetyWarnLevel,
  ]);
  const level =
    runtimeLevel === 'IDLE' && schedLevel !== 'ERROR' && coreLevel !== 'ERROR'
      ? hasUnsavedChanges
        ? 'WARNING'
        : 'IDLE'
      : runtimeLevel === 'PAUSED' && schedLevel !== 'ERROR' && clientLevel !== 'ERROR' && credsLevel !== 'ERROR'
        ? 'PAUSED'
        : coreLevel;

  const badgeLabel =
    level === 'ERROR'
      ? 'ISSUE'
      : level === 'WARNING'
        ? 'WARNING'
        : level === 'PAUSED'
          ? 'PAUSED'
          : level === 'IDLE'
            ? 'IDLE'
            : 'HEALTHY';

  const errorIssueCount = issues.filter((i) => i.severity === 'ERROR').length;
  const headline =
    level === 'ERROR'
      ? `${errorIssueCount || 1} critical issue${errorIssueCount === 1 ? '' : 's'} — ${issues[0]?.title ?? 'Action required'}`
      : level === 'PAUSED'
        ? `Disabled in ${spec.mode} — scheduler stopped`
        : level === 'IDLE'
          ? hasUnsavedChanges
            ? 'Draft modified — not activated (BACKTEST_ONLY)'
            : 'Idle (BACKTEST_ONLY) — live scheduler off'
          : level === 'WARNING'
            ? `Attention needed — ${issues[0]?.title ?? `${criticalSafetyWarnings.length} safety warning(s)`}`
            : `Active & healthy in ${spec.mode}`;

  const sublineParts = [
    `${enabledSleeves.length}/7 sleeves on (${state.computedGrossTarget.toFixed(2)}x)`,
  ];
  if (spec.subaccount.dedicatedSubaccountId) {
    sublineParts.push(spec.subaccount.subaccountLabel || spec.subaccount.dedicatedSubaccountId);
  }
  if (runtime.lastEvaluatedAt) {
    sublineParts.push(`Last eval ${formatRelativeAge(runtime.lastEvaluatedAt, nowMs)}`);
  }

  return {
    level,
    badgeLabel,
    headline,
    subline: sublineParts.join(' · '),
    checkedAt: nowMs,
    checks: [
      { id: 'runtime', label: 'Runtime', value: runtimeValue, level: runtimeLevel, detail: runtimeDetail },
      { id: 'scheduler', label: 'Scheduler', value: schedValue, level: schedLevel, detail: schedDetail },
      { id: 'client', label: 'Bybit Client', value: clientValue, level: clientLevel, detail: clientDetail },
      { id: 'creds', label: 'Credentials', value: credsValue, level: credsLevel, detail: credsDetail },
      { id: 'prem', label: 'Prem 4H Cache', value: premValue, level: premLevel, detail: premDetail },
      { id: 'errors', label: 'Errors (1h)', value: errValue, level: errLevel, detail: errorCount1h > 0 ? 'Expand below to inspect recent error/risk entries' : 'No ERROR or RISK logs in the past 60m' },
    ],
    issues,
    recentLogs: recentLogs
      .filter((l) => l.level === 'ERROR' || l.level === 'RISK' || l.level === 'WARN')
      .slice(0, 5)
      .map((l) => ({
        id: l.id,
        timestamp: l.timestamp,
        level: l.level,
        component: l.component,
        message: l.message,
      })),
  };
}
