import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Bot,
  Check,
  Clock,
  Copy,
  LineChart,
  Loader2,
  Play,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import type {
  AgentProposal,
  AgentRole,
  AgentRun,
  AiDeskSchedule,
  AiDeskScheduleCadence,
  DashboardState,
  DeskPosture,
  UpdateAiDeskScheduleInput,
} from '../../shared/schemas/trading';
import { formatDateTime } from '../utils/format';

interface AiDeskViewProps {
  state: DashboardState;
  onSelectAccount: (accountId: string) => void;
  onRunReview: (
    focusPrompt?: string,
    accountId?: string,
    includeUta?: boolean
  ) => Promise<{ ok: boolean; error?: string }>;
  onApproveProposal: (proposalId: string, accountId?: string) => Promise<{ ok: boolean; error?: string }>;
  onRejectProposal: (proposalId: string, accountId?: string) => Promise<{ ok: boolean; error?: string }>;
  onFetchSchedule?: (
    accountId?: string
  ) => Promise<{ ok: boolean; data?: { schedule: AiDeskSchedule }; error?: string }>;
  onUpdateSchedule?: (
    input: UpdateAiDeskScheduleInput,
    accountId?: string
  ) => Promise<{ ok: boolean; data?: { schedule: AiDeskSchedule }; error?: string }>;
  onDispatchBriefing?: (
    runId: string,
    accountId?: string
  ) => Promise<{
    ok: boolean;
    data?: {
      ok: boolean;
      sent?: boolean;
      message: string;
      channels?: Array<{ channel: 'DISCORD' | 'TELEGRAM'; sent: boolean; message: string }>;
    };
    error?: string;
  }>;
}

const FOCUS_PRESETS = [
  { label: 'Audit execution & slippage', prompt: 'Audit execution slippage, maker fill rate, and whether Post-Only Chase or TWAP slicing should be tuned.' },
  { label: 'Stress-test portfolio risk', prompt: 'Stress-test current gross leverage, ATR stop distances, drawdown headroom, and sleeve balance.' },
  { label: 'Evaluate UTA 7-Engine sleeves', prompt: 'Evaluate UTA 7-Engine sleeve weights, active mode, paper/live exposure, and recommend any sleeve toggles or weight trims.' },
] as const;

const ROLE_META: Record<
  AgentRole,
  { label: string; icon: React.FC<{ className?: string }> }
> = {
  MARKET_RESEARCH: { label: 'Market Research', icon: LineChart },
  STRATEGY_VALIDATION: { label: 'Strategy Validation', icon: Activity },
  RISK_MANAGEMENT: { label: 'Risk Management', icon: ShieldCheck },
  EXECUTION_AUDIT: { label: 'Execution Audit', icon: SlidersHorizontal },
};

const ACTION_TYPE_LABELS: Record<AgentProposal['actionType'], string> = {
  UPDATE_CONFIG: 'Config Update',
  TOGGLE_SLEEVE: 'Sleeve Toggle',
  REBALANCE_SLEEVES: 'Sleeve Rebalance',
  PAUSE_BOT: 'Pause Entries',
  UTA_TOGGLE_SLEEVE: 'UTA Sleeve Toggle',
  UTA_UPDATE_SLEEVE_WEIGHT: 'UTA Sleeve Weight',
};

function getPostureClasses(posture: DeskPosture): string {
  if (posture === 'CONSTRUCTIVE') {
    return 'bg-semantic-green-muted text-semantic-green border-semantic-green/40';
  }
  if (posture === 'DEFENSIVE') {
    return 'bg-semantic-red-muted text-semantic-red border-semantic-red/40';
  }
  return 'bg-semantic-amber-muted text-semantic-amber border-semantic-amber/40';
}

function getSeverityClasses(severity: 'NORMAL' | 'WATCH' | 'ELEVATED'): string {
  if (severity === 'ELEVATED') return 'text-semantic-red';
  if (severity === 'WATCH') return 'text-semantic-amber';
  return 'text-semantic-green';
}

export const AiDeskView: React.FC<AiDeskViewProps> = ({
  state,
  onSelectAccount,
  onRunReview,
  onApproveProposal,
  onRejectProposal,
  onFetchSchedule,
  onUpdateSchedule,
  onDispatchBriefing,
}) => {
  const {
    agentRuns,
    pendingProposalCount,
    config,
    executionStats,
    accounts,
    isConsolidated,
    selectedAccountName,
  } = state;

  const [focusPrompt, setFocusPrompt] = useState('');
  const [includeUtaInReview, setIncludeUtaInReview] = useState(true);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [busyProposalId, setBusyProposalId] = useState<string | null>(null);
  const [proposalNotice, setProposalNotice] = useState<{
    type: 'ok' | 'err';
    text: string;
  } | null>(null);

  // Schedule state (opt-in, default OFF)
  const [schedule, setSchedule] = useState<AiDeskSchedule | null>(null);
  const [schedEnabled, setSchedEnabled] = useState(false);
  const [schedCadence, setSchedCadence] = useState<AiDeskScheduleCadence>('DAILY_UTC');
  const [schedHourUtc, setSchedHourUtc] = useState(0);
  const [schedIncludeUta, setSchedIncludeUta] = useState(true);
  const [schedAutoDispatch, setSchedAutoDispatch] = useState(false);
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [scheduleNotice, setScheduleNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Briefing dispatch & copy state
  const [dispatchingRun, setDispatchingRun] = useState(false);
  const [dispatchNotice, setDispatchNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [copiedBriefing, setCopiedBriefing] = useState(false);

  const effectiveDeskAccountId = isConsolidated
    ? (accounts[0]?.id ?? 'default')
    : state.selectedAccountId;

  useEffect(() => {
    if (!onFetchSchedule) return;
    let cancelled = false;
    setScheduleNotice(null);
    void onFetchSchedule(effectiveDeskAccountId).then((res) => {
      if (cancelled || !res.ok || !res.data?.schedule) return;
      const s = res.data.schedule;
      setSchedule(s);
      setSchedEnabled(s.enabled);
      setSchedCadence(s.cadence);
      setSchedHourUtc(s.utcHour);
      setSchedIncludeUta(s.includeUta);
      setSchedAutoDispatch(s.autoDispatchAlerts);
    });
    return () => {
      cancelled = true;
    };
  }, [onFetchSchedule, effectiveDeskAccountId]);

  const activeRun: AgentRun | null = useMemo(() => {
    if (agentRuns.length === 0) return null;
    if (selectedRunId) {
      const found = agentRuns.find((r) => r.id === selectedRunId);
      if (found) return found;
    }
    return agentRuns[0];
  }, [agentRuns, selectedRunId]);

  const handleRunDesk = async (overridePrompt?: string) => {
    const promptToUse = (overridePrompt ?? focusPrompt).trim();
    setRunning(true);
    setRunError(null);
    setProposalNotice(null);
    const res = await onRunReview(promptToUse || undefined, undefined, includeUtaInReview);
    setRunning(false);
    if (res.ok) {
      setSelectedRunId(null);
      if (overridePrompt) {
        setFocusPrompt(overridePrompt);
      }
    } else if (res.error) {
      setRunError(res.error);
    }
  };

  const handleSaveSchedule = async () => {
    if (!onUpdateSchedule) return;
    setSavingSchedule(true);
    setScheduleNotice(null);
    const res = await onUpdateSchedule(
      {
        enabled: schedEnabled,
        cadence: schedCadence,
        utcHour: schedHourUtc,
        includeUta: schedIncludeUta,
        autoDispatchAlerts: schedAutoDispatch,
        accountId: effectiveDeskAccountId,
      },
      effectiveDeskAccountId
    );
    setSavingSchedule(false);
    if (res.ok && res.data?.schedule) {
      setSchedule(res.data.schedule);
      setScheduleNotice({
        type: 'ok',
        text: res.data.schedule.enabled
          ? 'Periodic AI Desk review schedule enabled.'
          : 'Periodic AI Desk review schedule paused.',
      });
    } else if (res.error) {
      setScheduleNotice({ type: 'err', text: res.error });
    }
  };

  const handleDispatchActiveRun = async () => {
    if (!activeRun || !onDispatchBriefing) return;
    setDispatchingRun(true);
    setDispatchNotice(null);
    const res = await onDispatchBriefing(activeRun.id);
    setDispatchingRun(false);
    if (res.ok && res.data) {
      setDispatchNotice({
        type: (res.data.sent ?? res.data.ok) ? 'ok' : 'err',
        text: res.data.message,
      });
    } else if (res.error) {
      setDispatchNotice({ type: 'err', text: res.error });
    }
  };

  const handleCopyBriefing = async () => {
    if (!activeRun) return;
    const lines = [
      `ApexSleeve AI Desk Briefing — Posture: ${activeRun.posture}`,
      `Generated: ${new Date(activeRun.createdAt).toISOString()} · Model: ${activeRun.model} · Trigger: ${activeRun.trigger}`,
      activeRun.focusPrompt ? `Focus: ${activeRun.focusPrompt}` : null,
      '',
      `Executive Summary:`,
      activeRun.executiveSummary,
      '',
      'Specialist Reports:',
      ...activeRun.reports.map(
        (r) => `- ${ROLE_META[r.role]?.label ?? r.role} [${r.severity} · ${r.verdict}]: ${r.summary}`
      ),
      '',
      `Proposals (${activeRun.proposals.length}):`,
      ...(activeRun.proposals.length === 0
        ? ['- None']
        : activeRun.proposals.map(
            (p) => `- [${p.status}] ${p.title} (${ACTION_TYPE_LABELS[p.actionType]}): ${p.rationale}`
          )),
    ].filter((l): l is string => l !== null);
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setCopiedBriefing(true);
      window.setTimeout(() => setCopiedBriefing(false), 2000);
    } catch {
      setDispatchNotice({ type: 'err', text: 'Clipboard copy unavailable in this browser context.' });
    }
  };

  const handleApprove = async (proposal: AgentProposal) => {
    setBusyProposalId(proposal.id);
    setProposalNotice(null);
    const res = await onApproveProposal(proposal.id);
    setBusyProposalId(null);
    if (res.ok) {
      setProposalNotice({
        type: 'ok',
        text: `Applied proposal: ${proposal.title}`,
      });
    } else if (res.error) {
      setProposalNotice({ type: 'err', text: res.error });
    }
  };

  const handleReject = async (proposal: AgentProposal) => {
    setBusyProposalId(proposal.id);
    setProposalNotice(null);
    const res = await onRejectProposal(proposal.id);
    setBusyProposalId(null);
    if (res.ok) {
      setProposalNotice({
        type: 'ok',
        text: `Dismissed proposal: ${proposal.title}`,
      });
    } else if (res.error) {
      setProposalNotice({ type: 'err', text: res.error });
    }
  };

  return (
    <div className="space-y-5">
      {isConsolidated && accounts.length > 1 && (
        <section className="rounded-lg border border-border-subtle bg-surface-elevated px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <div className="text-xs text-text-secondary">
            AI Desk briefings are scoped per account. Currently inspecting{' '}
            <span className="font-semibold text-text-primary">{accounts[0]?.name ?? 'Primary Desk'}</span>.
          </div>
          <div className="flex flex-col sm:flex-row sm:items-center gap-1.5 sm:gap-2 w-full sm:w-auto sm:shrink-0 min-w-0">
            <label htmlFor="ai-desk-account-picker" className="text-xs text-text-muted whitespace-nowrap">
              Desk Account
            </label>
            <select
              id="ai-desk-account-picker"
              value={accounts[0]?.id ?? ''}
              onChange={(e) => onSelectAccount(e.target.value)}
              className="w-full sm:w-auto sm:max-w-[260px] min-w-0 rounded-md border border-border-strong bg-surface px-2.5 py-2 text-xs font-medium text-text-primary min-h-[44px] sm:min-h-[38px]"
            >
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} ({a.preset} · {a.mode})
                </option>
              ))}
            </select>
          </div>
        </section>
      )}

      {/* Desk Orchestrator Command Bar */}
      <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-3.5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-text-primary">
                Multi-Agent Quantitative Desk
              </h2>
              <span className="font-mono text-[11px] text-accent-primary">
                {isConsolidated ? accounts[0]?.name ?? 'Primary Desk' : selectedAccountName}
              </span>
            </div>
            <p className="text-xs text-text-muted mt-0.5">
              Four specialist agents audit live telemetry, L1 spreads, and risk caps. All parameter changes require explicit operator approval.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-text-muted font-mono tabular-nums">
            <span>Mode {config.mode}</span>
            <span aria-hidden="true">·</span>
            <span>Algo {config.orderMode.replace(/_/g, ' ')}</span>
            <span aria-hidden="true">·</span>
            <span className={pendingProposalCount > 0 ? 'text-semantic-amber font-semibold' : ''}>
              {pendingProposalCount} pending
            </span>
          </div>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void handleRunDesk();
          }}
          className="flex flex-col sm:flex-row gap-2.5"
        >
          <input
            type="text"
            aria-label="Optional desk focus instruction"
            value={focusPrompt}
            onChange={(e) => setFocusPrompt(e.target.value)}
            maxLength={400}
            disabled={running}
            placeholder="Optional focus (e.g., Audit SOL volatility, chase drift cap, and leverage headroom)"
            className="flex-1 rounded-md border border-border-strong bg-surface px-3 py-2 text-xs text-text-primary placeholder:text-text-muted focus:border-accent-primary focus:outline-none min-h-[44px] sm:min-h-[42px]"
          />
          <button
            type="submit"
            disabled={running}
            className="inline-flex items-center justify-center gap-2 rounded-md bg-accent-primary px-4 py-2 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 min-h-[44px] sm:min-h-[42px]"
          >
            {running ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                <span>Running 4-Agent Review...</span>
              </>
            ) : (
              <>
                <Play className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Run Desk Review</span>
              </>
            )}
          </button>
        </form>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] text-text-muted">Quick briefs:</span>
            {FOCUS_PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                disabled={running}
                onClick={() => void handleRunDesk(preset.prompt)}
                className="rounded-md border border-border-subtle bg-surface px-2.5 py-1.5 text-[11px] text-left text-text-secondary hover:border-border-strong hover:text-text-primary disabled:opacity-40 transition-colors whitespace-normal sm:whitespace-nowrap min-h-[36px] sm:min-h-[30px]"
              >
                {preset.label}
              </button>
            ))}
          </div>

          <label className="inline-flex items-center gap-2 text-xs text-text-secondary cursor-pointer select-none whitespace-nowrap">
            <input
              type="checkbox"
              checked={includeUtaInReview}
              onChange={(e) => setIncludeUtaInReview(e.target.checked)}
              className="h-3.5 w-3.5 accent-accent-primary"
            />
            <span>Include UTA 7-Engine telemetry</span>
          </label>
        </div>

        {running && (
          <div
            role="status"
            className="rounded-md border border-accent-primary/40 bg-accent-primary/10 px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
          >
            <div className="flex items-center gap-2 text-text-primary font-medium">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-accent-primary shrink-0" />
              <span>Synthesizing live portfolio snapshot across 4 specialist agents</span>
            </div>
            <span className="font-mono text-[11px] text-text-secondary whitespace-nowrap">
              Research → Validation → Risk → Execution
            </span>
          </div>
        )}

        {runError && (
          <div
            role="alert"
            className="rounded-md border border-semantic-red/40 bg-semantic-red-muted/50 px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-semantic-red"
          >
            <div className="flex items-start gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{runError}</span>
            </div>
            <button
              type="button"
              onClick={() => void handleRunDesk()}
              className="rounded border border-semantic-red/40 px-2.5 py-1 text-[11px] font-semibold hover:bg-semantic-red/20 transition-colors whitespace-nowrap shrink-0 self-start sm:self-center"
            >
              Retry
            </button>
          </div>
        )}
      </section>

      {/* Periodic Scheduled Reviews (Opt-In, Default OFF) */}
      {onUpdateSchedule && (
        <section
          aria-label="Scheduled AI Desk reviews"
          data-testid="ai-desk-schedule-section"
          className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Clock className="h-4 w-4 text-accent-primary shrink-0" aria-hidden="true" />
              <div>
                <h3 className="text-xs font-semibold text-text-primary">
                  Scheduled Periodic Desk Reviews
                </h3>
                <p className="text-[11px] text-text-muted">
                  Opt-in automated AI Desk briefings with optional Discord/Telegram delivery. Proposals always wait for manual approval.
                </p>
              </div>
            </div>
            <span className="font-mono text-[11px] text-text-muted tabular-nums">
              {schedule?.enabled && schedule.nextRunAt
                ? `Next: ${formatDateTime(schedule.nextRunAt)}`
                : 'Schedule Off'}
              {schedule?.lastRunAt ? ` · Last: ${formatDateTime(schedule.lastRunAt)}` : ''}
            </span>
          </div>

          {scheduleNotice && (
            <div
              role="status"
              className={`rounded-md border px-3 py-2 text-xs ${
                scheduleNotice.type === 'ok'
                  ? 'border-semantic-green/40 bg-semantic-green-muted/40 text-semantic-green'
                  : 'border-semantic-red/40 bg-semantic-red-muted/40 text-semantic-red'
              }`}
            >
              {scheduleNotice.text}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5 items-center">
            <label className="flex items-center gap-2 rounded-md border border-border-subtle bg-surface px-3 py-2 text-xs text-text-primary cursor-pointer min-h-[44px] sm:min-h-[38px]">
              <input
                type="checkbox"
                checked={schedEnabled}
                onChange={(e) => setSchedEnabled(e.target.checked)}
                className="h-3.5 w-3.5 accent-accent-primary shrink-0"
              />
              <span className="font-medium">Enable Schedule</span>
            </label>

            <select
              aria-label="Review schedule cadence"
              value={schedCadence}
              onChange={(e) => setSchedCadence(e.target.value as AiDeskScheduleCadence)}
              className="rounded-md border border-border-strong bg-surface px-2.5 py-2 text-xs text-text-primary min-h-[44px] sm:min-h-[38px]"
            >
              <option value="DAILY_UTC">Daily (24h)</option>
              <option value="EVERY_12H">Every 12 Hours</option>
              <option value="EVERY_6H">Every 6 Hours</option>
            </select>

            <select
              aria-label="Review schedule UTC hour"
              value={schedHourUtc}
              onChange={(e) => setSchedHourUtc(Number(e.target.value))}
              className="rounded-md border border-border-strong bg-surface px-2.5 py-2 text-xs font-mono text-text-primary min-h-[44px] sm:min-h-[38px]"
            >
              {Array.from({ length: 24 }, (_, hr) => (
                <option key={hr} value={hr}>
                  Anchor {String(hr).padStart(2, '0')}:00 UTC
                </option>
              ))}
            </select>

            <div className="flex flex-col gap-1.5 text-[11px] text-text-secondary">
              <label className="inline-flex items-center gap-1.5 cursor-pointer min-h-[28px] sm:min-h-0">
                <input
                  type="checkbox"
                  checked={schedIncludeUta}
                  onChange={(e) => setSchedIncludeUta(e.target.checked)}
                  className="h-3.5 w-3.5 accent-accent-primary"
                />
                <span>Include UTA 7-Engine</span>
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer min-h-[28px] sm:min-h-0">
                <input
                  type="checkbox"
                  checked={schedAutoDispatch}
                  onChange={(e) => setSchedAutoDispatch(e.target.checked)}
                  className="h-3.5 w-3.5 accent-accent-primary"
                />
                <span>Auto-send to Discord/Telegram</span>
              </label>
            </div>

            <button
              type="button"
              disabled={savingSchedule}
              onClick={() => void handleSaveSchedule()}
              className="rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-semibold text-text-primary hover:bg-surface-hover disabled:opacity-50 whitespace-nowrap min-h-[44px] sm:min-h-[38px]"
            >
              {savingSchedule ? 'Saving...' : 'Save Schedule'}
            </button>
          </div>
        </section>
      )}

      {/* Empty State before first review */}
      {!activeRun && !running && (
        <section className="rounded-lg border border-border-subtle bg-surface-elevated p-8 text-center space-y-3">
          <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-md border border-border-strong bg-surface text-text-secondary">
            <Bot className="h-5 w-5" aria-hidden="true" />
          </div>
          <div className="space-y-1 max-w-md mx-auto">
            <h3 className="text-sm font-semibold text-text-primary">No desk briefings yet</h3>
            <p className="text-xs text-text-muted leading-relaxed">
              Trigger a 4-agent review to evaluate closed-candle sleeve performance, live L1 spreads,
              {' '}{executionStats.totalFills} recorded fills, and leverage utilization. Proposed adjustments appear with an auditable before/after diff.
            </p>
          </div>
          <div className="pt-1">
            <button
              type="button"
              onClick={() => void handleRunDesk()}
              className="inline-flex items-center gap-2 rounded-md bg-accent-primary px-4 py-2 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover transition-colors min-h-[40px]"
            >
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Run First Desk Briefing</span>
            </button>
          </div>
        </section>
      )}

      {/* Active Briefing Content */}
      {activeRun && (
        <>
          {/* Executive Synthesis Header */}
          <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-2.5">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
              <div className="flex flex-wrap items-center gap-2.5">
                <span
                  className={`rounded border px-2 py-0.5 text-[11px] font-mono font-semibold whitespace-nowrap ${getPostureClasses(
                    activeRun.posture
                  )}`}
                >
                  POSTURE: {activeRun.posture}
                </span>
                <span className="text-xs text-text-muted font-mono">
                  {formatDateTime(activeRun.createdAt)} · {activeRun.trigger} · {activeRun.model}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {onDispatchBriefing && (
                  <button
                    type="button"
                    disabled={dispatchingRun}
                    onClick={() => void handleDispatchActiveRun()}
                    data-testid="ai-desk-dispatch-btn"
                    className="inline-flex items-center gap-1.5 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover disabled:opacity-50 whitespace-nowrap min-h-[40px] sm:min-h-[34px]"
                  >
                    <Send className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{dispatchingRun ? 'Sending...' : 'Send to Alerts'}</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => void handleCopyBriefing()}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover whitespace-nowrap min-h-[40px] sm:min-h-[34px]"
                >
                  {copiedBriefing ? (
                    <Check className="h-3.5 w-3.5 text-semantic-green" aria-hidden="true" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  <span>{copiedBriefing ? 'Copied' : 'Copy Briefing'}</span>
                </button>

                {agentRuns.length > 1 && (
                  <div className="flex items-center gap-1.5 min-w-0 text-xs w-full sm:w-auto">
                    <label htmlFor="desk-history-select" className="text-text-muted whitespace-nowrap sr-only">
                      Briefing History
                    </label>
                    <select
                      id="desk-history-select"
                      value={activeRun.id}
                      onChange={(e) => {
                        setSelectedRunId(e.target.value);
                        setDispatchNotice(null);
                      }}
                      className="w-full sm:max-w-[220px] min-w-0 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-mono text-text-primary min-h-[40px] sm:min-h-[34px]"
                    >
                      {agentRuns.map((run, idx) => (
                        <option key={run.id} value={run.id}>
                          {idx === 0 ? 'Latest · ' : ''}
                          {formatDateTime(run.createdAt)} ({run.posture})
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>
            </div>

            {dispatchNotice && (
              <div
                role="status"
                className={`rounded-md border px-3 py-2 text-xs ${
                  dispatchNotice.type === 'ok'
                    ? 'border-semantic-green/40 bg-semantic-green-muted/40 text-semantic-green'
                    : 'border-semantic-red/40 bg-semantic-red-muted/40 text-semantic-red'
                }`}
              >
                {dispatchNotice.text}
              </div>
            )}

            {activeRun.focusPrompt && (
              <p className="text-xs text-text-muted">
                Focus: <span className="text-text-secondary">{activeRun.focusPrompt}</span>
              </p>
            )}

            <p className="text-sm text-text-primary leading-relaxed">
              {activeRun.executiveSummary}
            </p>
          </section>

          {/* Operator Approval Queue */}
          <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-3.5">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-text-primary">
                  Action Proposals Queue
                </h3>
                <p className="text-xs text-text-muted">
                  Strictly validated parameter diffs — nothing executes until you click Approve & Apply
                </p>
              </div>
              <span className="text-xs font-mono text-text-muted tabular-nums">
                {activeRun.proposals.filter((p) => p.status === 'PENDING').length} pending ·{' '}
                {activeRun.proposals.length} total in briefing
              </span>
            </div>

            {proposalNotice && (
              <div
                role="status"
                className={`rounded-md border px-3 py-2 text-xs ${
                  proposalNotice.type === 'ok'
                    ? 'border-semantic-green/40 bg-semantic-green-muted/40 text-semantic-green'
                    : 'border-semantic-red/40 bg-semantic-red-muted/40 text-semantic-red'
                }`}
              >
                {proposalNotice.text}
              </div>
            )}

            {activeRun.proposals.length === 0 ? (
              <div className="border-t border-border-subtle pt-4 text-xs text-text-muted">
                No configuration or sleeve changes were proposed in this briefing — current parameters align with desk risk and execution targets.
              </div>
            ) : (
              <div className="divide-y divide-border-subtle">
                {activeRun.proposals.map((prop) => {
                  const isBusy = busyProposalId === prop.id;
                  const roleLabel = ROLE_META[prop.agentRole]?.label ?? prop.agentRole;
                  const statusTone =
                    prop.status === 'APPROVED'
                      ? 'text-semantic-green'
                      : prop.status === 'REJECTED'
                        ? 'text-text-muted'
                        : 'text-semantic-amber';
                  const statusText =
                    prop.status === 'APPROVED'
                      ? 'Approved & Applied'
                      : prop.status === 'REJECTED'
                        ? 'Dismissed'
                        : 'Pending Approval';

                  return (
                    <div key={prop.id} className="py-4 first:pt-2 last:pb-1 space-y-3">
                      <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-3">
                        <div className="space-y-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono">
                            <span className="text-text-secondary">{roleLabel}</span>
                            <span className="text-text-muted">·</span>
                            <span className="text-text-muted">
                              {ACTION_TYPE_LABELS[prop.actionType]}
                            </span>
                            <span className="text-text-muted">·</span>
                            <span className={`font-semibold ${statusTone}`}>{statusText}</span>
                          </div>
                          <h4 className="text-sm font-semibold text-text-primary">{prop.title}</h4>
                          <p className="text-xs text-text-secondary leading-relaxed">
                            {prop.rationale}
                          </p>
                          <p className="text-xs text-text-muted">
                            Expected impact:{' '}
                            <span className="text-text-secondary">{prop.expectedImpact}</span>
                          </p>
                        </div>

                        {prop.status === 'PENDING' ? (
                          <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 shrink-0 w-full sm:w-auto">
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleApprove(prop)}
                              className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 rounded-md bg-accent-primary px-3.5 py-2 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover disabled:opacity-50 transition-colors whitespace-nowrap min-h-[44px] sm:min-h-[38px]"
                            >
                              {isBusy ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Check className="h-3.5 w-3.5" aria-hidden="true" />
                              )}
                              <span>Approve & Apply</span>
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleReject(prop)}
                              className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover disabled:opacity-50 transition-colors whitespace-nowrap min-h-[44px] sm:min-h-[38px]"
                            >
                              <X className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>Dismiss</span>
                            </button>
                          </div>
                        ) : (
                          prop.decidedAt && (
                            <span className="text-[11px] font-mono text-text-muted whitespace-nowrap shrink-0">
                              {formatDateTime(prop.decidedAt)}
                            </span>
                          )
                        )}
                      </div>

                      {/* Auditable Before / After Diff Table */}
                      <div className="overflow-x-auto">
                        <table className="w-full text-left border-collapse text-xs">
                          <thead>
                            <tr className="border-b border-border-subtle text-[11px] font-medium text-text-muted">
                              <th className="py-1.5 pr-3">Parameter</th>
                              <th className="py-1.5 px-3 text-right">Current</th>
                              <th className="py-1.5 pl-3 text-right">Proposed</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-border-subtle/60 font-mono tabular-nums">
                            {prop.diffPreview.map((diff) => (
                              <tr key={`${prop.id}-${diff.field}`}>
                                <td className="py-1.5 pr-3 font-sans text-text-secondary">
                                  {diff.label}
                                </td>
                                <td className="py-1.5 px-3 text-right text-text-muted">
                                  {diff.before}
                                </td>
                                <td className="py-1.5 pl-3 text-right font-semibold text-accent-primary">
                                  {diff.after}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* 4 Specialist Agent Briefings (2x2 Grid) */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {activeRun.reports.map((report) => {
              const meta = ROLE_META[report.role];
              const Icon = meta.icon;
              return (
                <section
                  key={report.role}
                  className="rounded-lg border border-border-subtle bg-surface-elevated p-4 flex flex-col justify-between gap-3.5"
                >
                  <div className="space-y-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <Icon
                          className="h-4 w-4 text-accent-primary shrink-0"
                          aria-hidden="true"
                        />
                        <h3 className="text-sm font-semibold text-text-primary truncate">
                          {meta.label}
                        </h3>
                      </div>
                      <span
                        className={`text-[11px] font-mono font-semibold whitespace-nowrap shrink-0 ${getSeverityClasses(
                          report.severity
                        )}`}
                      >
                        {report.severity} · {report.verdict}
                      </span>
                    </div>

                    <p className="text-xs text-text-secondary leading-relaxed">
                      {report.summary}
                    </p>

                    {report.keyMetrics.length > 0 && (
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 border-y border-border-subtle/70 py-2.5">
                        {report.keyMetrics.slice(0, 3).map((metric) => (
                          <div key={metric.label} className="min-w-0">
                            <span className="block text-[10px] text-text-muted truncate">
                              {metric.label}
                            </span>
                            <span className="block text-xs font-mono font-semibold tabular-nums text-text-primary truncate mt-0.5">
                              {metric.value}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}

                    <ul className="space-y-1.5 text-xs text-text-secondary">
                      {report.findings.map((finding, idx) => (
                        <li key={idx} className="flex items-start gap-2 leading-relaxed">
                          <span
                            className="mt-1.5 h-1 w-1 rounded-full bg-text-muted shrink-0"
                            aria-hidden="true"
                          />
                          <span>{finding}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                </section>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
};
