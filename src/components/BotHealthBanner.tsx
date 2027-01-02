import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CirclePause,
  CircleSlash,
  OctagonAlert,
  RefreshCw,
} from 'lucide-react';
import {
  formatRelativeAge,
  getHealthBadgeClass,
  getHealthDotClass,
  getHealthTextClass,
  type BotHealthActionId,
  type BotHealthSummary,
} from '../utils/botHealth';

interface BotHealthBannerProps {
  health: BotHealthSummary;
  testId?: string;
  onAction?: (actionId: BotHealthActionId) => void;
  busyAction?: BotHealthActionId | null;
  onRefresh?: () => void;
  refreshing?: boolean;
  extraHeaderAction?: React.ReactNode;
}

export const BotHealthBanner: React.FC<BotHealthBannerProps> = ({
  health,
  testId = 'bot-health-banner',
  onAction,
  busyAction = null,
  onRefresh,
  refreshing = false,
  extraHeaderAction,
}) => {
  const hasDetails = health.issues.length > 0 || health.recentLogs.length > 0;
  const [expanded, setExpanded] = useState(health.level === 'ERROR');

  useEffect(() => {
    if (health.level === 'ERROR') {
      setExpanded(true);
    }
  }, [health.level]);

  const containerBorder =
    health.level === 'ERROR'
      ? 'border-semantic-red/50 bg-semantic-red-muted/20'
      : health.level === 'WARNING'
        ? 'border-semantic-amber/45 bg-semantic-amber-muted/20'
        : health.level === 'HEALTHY'
          ? 'border-semantic-green/40 bg-semantic-green-muted/15'
          : 'border-border-strong bg-surface-elevated';

  const StatusIcon =
    health.level === 'ERROR'
      ? OctagonAlert
      : health.level === 'WARNING'
        ? AlertTriangle
        : health.level === 'PAUSED'
          ? CirclePause
          : health.level === 'IDLE'
            ? CircleSlash
            : CheckCircle2;

  return (
    <section
      aria-label="Bot health status"
      data-testid={testId}
      data-health-level={health.level}
      className={`rounded-lg border p-3.5 sm:p-4 space-y-3 ${containerBorder}`}
    >
      {/* Headline Row */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
        <div className="flex items-start gap-2.5 min-w-0">
          <StatusIcon
            className={`h-4 w-4 shrink-0 mt-0.5 ${getHealthTextClass(health.level)}`}
            aria-hidden="true"
          />
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`inline-flex items-center gap-1.5 rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold tracking-wide ${getHealthBadgeClass(
                  health.level
                )}`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${getHealthDotClass(
                    health.level,
                    health.level === 'HEALTHY'
                  )}`}
                  aria-hidden="true"
                />
                {health.badgeLabel}
              </span>
              <h2 className="text-xs sm:text-sm font-semibold text-text-primary break-words">
                {health.headline}
              </h2>
            </div>
            <p className="text-[11px] font-mono text-text-secondary break-words">
              {health.subline}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {extraHeaderAction}
          {onRefresh && (
            <button
              type="button"
              disabled={refreshing}
              onClick={onRefresh}
              className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover disabled:opacity-50 min-h-[40px] sm:min-h-[34px] whitespace-nowrap"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>Refresh</span>
            </button>
          )}
          {hasDetails && (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded((prev) => !prev)}
              data-testid={`${testId}-toggle-details`}
              className="inline-flex items-center justify-center gap-1 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-medium text-text-primary hover:bg-surface-hover min-h-[40px] sm:min-h-[34px] whitespace-nowrap"
            >
              <span>
                {expanded
                  ? 'Hide Details'
                  : health.issues.length > 0
                    ? `Details (${health.issues.length})`
                    : `Logs (${health.recentLogs.length})`}
              </span>
              {expanded ? (
                <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
              )}
            </button>
          )}
        </div>
      </div>

      {/* 6-Check Health Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-6 gap-2">
        {health.checks.map((check) => (
          <div
            key={check.id}
            title={check.detail}
            className="rounded-md border border-border-subtle bg-surface/90 px-2.5 py-2 min-w-0"
          >
            <div className="flex items-center justify-between gap-1.5">
              <span className="text-[10px] font-medium uppercase tracking-wide text-text-muted truncate">
                {check.label}
              </span>
              <span
                className={`h-1.5 w-1.5 rounded-full shrink-0 ${getHealthDotClass(check.level)}`}
                aria-hidden="true"
              />
            </div>
            <div
              className={`mt-1 font-mono text-[11px] font-semibold tabular-nums truncate ${
                check.level === 'HEALTHY'
                  ? 'text-text-primary'
                  : getHealthTextClass(check.level)
              }`}
            >
              {check.value}
            </div>
          </div>
        ))}
      </div>

      {/* Expandable Issues & Recent Error/Risk Logs */}
      {expanded && hasDetails && (
        <div
          data-testid={`${testId}-details`}
          className="pt-2.5 border-t border-border-subtle/80 space-y-3"
        >
          {health.issues.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-text-muted">
                Active Issues &amp; Checks ({health.issues.length})
              </div>
              <div className="space-y-1.5">
                {health.issues.map((issue, idx) => (
                  <div
                    key={`${issue.title}-${idx}`}
                    className={`rounded-md border px-3 py-2 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs ${
                      issue.severity === 'ERROR'
                        ? 'border-semantic-red/40 bg-surface/95'
                        : 'border-semantic-amber/35 bg-surface/95'
                    }`}
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`font-mono text-[10px] font-semibold uppercase ${
                            issue.severity === 'ERROR'
                              ? 'text-semantic-red'
                              : 'text-semantic-amber'
                          }`}
                        >
                          {issue.severity}
                        </span>
                        <span className="font-semibold text-text-primary">{issue.title}</span>
                        {issue.timestamp && (
                          <span className="font-mono text-[10px] text-text-muted tabular-nums">
                            {formatRelativeAge(issue.timestamp, health.checkedAt)}
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] text-text-secondary break-words">{issue.detail}</p>
                    </div>
                    {issue.actionId && issue.actionLabel && onAction && (
                      <button
                        type="button"
                        disabled={busyAction === issue.actionId}
                        onClick={() => onAction(issue.actionId!)}
                        className="self-start sm:self-center inline-flex items-center justify-center rounded-md border border-border-strong bg-surface-elevated px-2.5 py-1.5 text-[11px] font-semibold text-text-primary hover:border-accent-primary hover:bg-surface-hover disabled:opacity-50 whitespace-nowrap shrink-0 min-h-[40px] sm:min-h-[32px]"
                      >
                        {busyAction === issue.actionId ? 'Working...' : issue.actionLabel}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {health.recentLogs.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-text-muted">
                Latest Warning / Error / Risk Logs
              </div>
              <div className="rounded-md border border-border-subtle bg-surface divide-y divide-border-subtle/70 max-h-44 overflow-y-auto">
                {health.recentLogs.map((log) => (
                  <div
                    key={log.id}
                    className="px-3 py-1.5 text-[11px] font-mono flex flex-col sm:flex-row sm:items-start gap-0.5 sm:gap-2"
                  >
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-text-muted tabular-nums shrink-0">
                        {formatRelativeAge(log.timestamp, health.checkedAt)}
                      </span>
                      <span
                        className={`shrink-0 font-semibold ${
                          log.level === 'ERROR' || log.level === 'RISK'
                            ? 'text-semantic-red'
                            : 'text-semantic-amber'
                        }`}
                      >
                        [{log.component}]
                      </span>
                    </div>
                    <span className="text-text-secondary min-w-0 break-all sm:break-words">
                      {log.message}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
};
