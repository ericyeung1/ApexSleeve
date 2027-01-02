import { GoogleGenAI } from '@google/genai';
import crypto from 'crypto';
import { z } from 'zod';
import {
  AgentProposalActionTypeSchema,
  AgentReportSchema,
  AgentRoleSchema,
  DeskPostureSchema,
  UpdateBotConfigInputSchema,
  type AgentProposal,
  type AgentReport,
  type AgentRole,
  type AgentRun,
  type AiDeskSchedule,
  type BotConfig,
  type ProposalDiffItem,
  type SleeveState,
  type UpdateAiDeskScheduleInput,
  type UpdateBotConfigInput,
} from '../../../shared/schemas/trading';
import { UtaSleeveIdSchema, type UtaSleeveId } from '../../../shared/schemas/utaPortfolioSpec';
import type { AlertService } from '../alerts/alertService';
import type { ExecutionRepository } from '../execution/executionRepository';
import type { ExecutionService } from '../execution/executionService';
import type { MarketDataService } from '../market-data/marketDataService';
import type { PortfolioService } from '../portfolio/portfolioService';
import type { AgentRepository } from './agentRepository';

export const AI_DESK_MODEL = 'gemini-helium';

export interface UtaDeskTelemetrySummary {
  mode: string;
  enabled: boolean;
  grossTargetLeverage: number;
  paperEquityUsdt: number;
  paperSpotBtcQty: number;
  latestMmrPct: number | null;
  openPositions: Array<{
    sleeveId: UtaSleeveId;
    symbol: string;
    side: 'LONG' | 'SHORT';
    notionalUsdt: number;
    unrealizedPnlUsdt: number;
    effectiveLeverage: number;
  }>;
  sleeves: Array<{
    sleeveId: UtaSleeveId;
    code: string;
    enabled: boolean;
    weight: number;
    marginMode: string;
  }>;
  recentActions: Array<{
    timestamp: number;
    sleeveId: string;
    category: string;
    outcome: string;
    symbol: string | null;
    summary: string;
  }>;
}

export interface UtaDeskBridge {
  getTelemetrySummary(): UtaDeskTelemetrySummary;
  toggleSleeve(sleeveId: UtaSleeveId, enabled: boolean): void;
  updateSleeveWeight(sleeveId: UtaSleeveId, weight: number): void;
}

const ALLOWED_CONFIG_MUTATION_KEYS = new Set<keyof UpdateBotConfigInput>([
  'riskProfile',
  'riskPerTradePct',
  'maxLeverage',
  'slAtrMultiplier',
  'slMinDistancePct',
  'slMaxDistancePct',
  'tpRMultiple',
  'useTrailingAtrStop',
  'trailingAtrMultiplier',
  'orderMode',
  'postOnlyTimeoutSec',
  'postOnlyFallback',
  'chaseMaxAttempts',
  'chaseIntervalSec',
  'chaseMaxDriftBps',
  'twapSlices',
  'twapIntervalSec',
  'btcTimeframeOverride',
  'maxDailyDrawdownPct',
  'maxGrossLeverageCap',
]);

const CONFIG_FIELD_LABELS: Record<string, string> = {
  riskProfile: 'Risk Profile',
  riskPerTradePct: 'Risk / Trade',
  maxLeverage: 'Max Leverage',
  slAtrMultiplier: 'SL ATR Multiplier',
  slMinDistancePct: 'SL Min Distance',
  slMaxDistancePct: 'SL Max Distance',
  tpRMultiple: 'Take Profit Target',
  useTrailingAtrStop: 'Trailing ATR Stop',
  trailingAtrMultiplier: 'Trailing ATR Mult',
  orderMode: 'Order Execution Algo',
  postOnlyTimeoutSec: 'Post-Only Timeout',
  postOnlyFallback: 'Post-Only Fallback',
  chaseMaxAttempts: 'Chase Max Re-Pegs',
  chaseIntervalSec: 'Chase Interval',
  chaseMaxDriftBps: 'Chase Max Drift',
  twapSlices: 'TWAP Slices',
  twapIntervalSec: 'TWAP Interval',
  btcTimeframeOverride: 'BTC Timeframe',
  maxDailyDrawdownPct: 'Max Daily Drawdown',
  maxGrossLeverageCap: 'Gross Leverage Cap',
};

function formatConfigValue(field: string, value: unknown): string {
  if (typeof value === 'boolean') return value ? 'Enabled' : 'Disabled';
  if (typeof value === 'number') {
    if (field.endsWith('Pct')) return `${value}%`;
    if (field.endsWith('Sec')) return `${value}s`;
    if (field.endsWith('Bps')) return `${value} bps`;
    if (field === 'maxLeverage' || field === 'maxGrossLeverageCap') return `${value}x`;
    if (field === 'tpRMultiple') return `${value}R`;
    if (field.includes('Multiplier')) return `${value}x ATR`;
    return String(value);
  }
  return String(value);
}

const RawGeminiProposalSchema = z.object({
  agentRole: AgentRoleSchema,
  actionType: AgentProposalActionTypeSchema,
  title: z.string().min(4).max(140),
  rationale: z.string().min(8).max(600),
  expectedImpact: z.string().min(4).max(260),
  configPatch: z.record(z.string(), z.unknown()).optional(),
  sleeveId: z.string().optional(),
  enabled: z.boolean().optional(),
  utaSleeveId: z.string().optional(),
  utaWeight: z.number().optional(),
});

export type RawGeminiProposal = z.infer<typeof RawGeminiProposalSchema>;

const RawGeminiDeskResponseSchema = z.object({
  posture: DeskPostureSchema,
  executiveSummary: z.string().min(10).max(800),
  reports: z.array(AgentReportSchema).min(4).max(4),
  proposals: z.array(RawGeminiProposalSchema).max(5).default([]),
});

export interface ValidatedProposalResult {
  valid: boolean;
  reason?: string;
  normalizedPayload?: Record<string, unknown>;
  diffPreview?: ProposalDiffItem[];
}

/**
 * Strictly validates an AI-proposed mutation against allowlisted action schemas
 * and live bot state, producing a human-auditable before/after diff preview.
 */
export function validateAndBuildProposalDiff(
  raw: RawGeminiProposal,
  currentConfig: BotConfig,
  sleeves: SleeveState[],
  utaSummary?: UtaDeskTelemetrySummary | null
): ValidatedProposalResult {
  if (raw.actionType === 'UPDATE_CONFIG') {
    const rawPatch = raw.configPatch;
    if (!rawPatch || typeof rawPatch !== 'object') {
      return { valid: false, reason: 'UPDATE_CONFIG proposal missing configPatch' };
    }

    const filtered: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(rawPatch)) {
      if (val === undefined || val === null) continue;
      if (ALLOWED_CONFIG_MUTATION_KEYS.has(key as keyof UpdateBotConfigInput)) {
        filtered[key] = val;
      }
    }

    // Never allow riskProfile preset override to silently clobber explicit custom riskPerTradePct/maxLeverage
    if (
      (filtered.riskPerTradePct !== undefined || filtered.maxLeverage !== undefined) &&
      filtered.riskProfile === undefined &&
      currentConfig.riskProfile !== 'CUSTOM'
    ) {
      filtered.riskProfile = 'CUSTOM';
    }

    const parsed = UpdateBotConfigInputSchema.safeParse(filtered);
    if (!parsed.success) {
      return {
        valid: false,
        reason: `Config patch failed schema validation: ${parsed.error.issues
          .map((i) => `${i.path.join('.')}: ${i.message}`)
          .join('; ')}`,
      };
    }

    const patch = parsed.data;
    const effectiveMinSl = patch.slMinDistancePct ?? currentConfig.slMinDistancePct;
    const effectiveMaxSl = patch.slMaxDistancePct ?? currentConfig.slMaxDistancePct;
    if (effectiveMinSl >= effectiveMaxSl) {
      return { valid: false, reason: 'SL min distance must remain below SL max distance' };
    }

    const diffPreview: ProposalDiffItem[] = [];
    const normalizedPayload: Record<string, unknown> = {};

    for (const [field, nextVal] of Object.entries(patch)) {
      if (nextVal === undefined) continue;
      const currVal = currentConfig[field as keyof BotConfig];
      if (currVal === nextVal) continue;
      normalizedPayload[field] = nextVal;
      diffPreview.push({
        field,
        label: CONFIG_FIELD_LABELS[field] ?? field,
        before: formatConfigValue(field, currVal),
        after: formatConfigValue(field, nextVal),
      });
    }

    if (diffPreview.length === 0) {
      return { valid: false, reason: 'Proposed config values match current configuration' };
    }

    return { valid: true, normalizedPayload, diffPreview };
  }

  if (raw.actionType === 'TOGGLE_SLEEVE') {
    if (!raw.sleeveId || typeof raw.enabled !== 'boolean') {
      return { valid: false, reason: 'TOGGLE_SLEEVE requires sleeveId and boolean enabled' };
    }
    const sleeve = sleeves.find((s) => s.id === raw.sleeveId);
    if (!sleeve) {
      return { valid: false, reason: `Unknown sleeve ${raw.sleeveId}` };
    }
    if (sleeve.enabled === raw.enabled) {
      return { valid: false, reason: `Sleeve ${sleeve.id} is already ${raw.enabled ? 'enabled' : 'paused'}` };
    }

    const engineLabel = sleeve.engine === 'KELTNER_BREAKOUT' ? 'Keltner' : 'Supertrend';
    return {
      valid: true,
      normalizedPayload: { sleeveId: sleeve.id, enabled: raw.enabled },
      diffPreview: [
        {
          field: sleeve.id,
          label: `${sleeve.symbol} (${engineLabel})`,
          before: sleeve.enabled ? 'Enabled' : 'Paused',
          after: raw.enabled ? 'Enabled' : 'Paused',
        },
      ],
    };
  }

  if (raw.actionType === 'REBALANCE_SLEEVES') {
    if (sleeves.length === 0) {
      return { valid: false, reason: 'No sleeves available to rebalance' };
    }
    const total = sleeves.reduce((sum, s) => sum + s.allocatedEquity, 0);
    const target = Number((total / sleeves.length).toFixed(2));
    const minAlloc = Math.min(...sleeves.map((s) => s.allocatedEquity));
    const maxAlloc = Math.max(...sleeves.map((s) => s.allocatedEquity));
    if (maxAlloc - minAlloc < 2) {
      return { valid: false, reason: 'Sleeves are already balanced within $2' };
    }

    return {
      valid: true,
      normalizedPayload: { source: 'MANUAL' },
      diffPreview: [
        {
          field: 'allocatedEquity',
          label: `Equalize ${sleeves.length} Sleeves`,
          before: `$${minAlloc.toFixed(0)} – $${maxAlloc.toFixed(0)}`,
          after: `$${target.toFixed(2)} each`,
        },
      ],
    };
  }

  if (raw.actionType === 'PAUSE_BOT') {
    if (currentConfig.botPaused) {
      return { valid: false, reason: 'Bot entries are already paused' };
    }
    return {
      valid: true,
      normalizedPayload: { botPaused: true },
      diffPreview: [
        {
          field: 'botPaused',
          label: 'Automated New Entries',
          before: 'Active',
          after: 'Paused',
        },
      ],
    };
  }

  if (raw.actionType === 'UTA_TOGGLE_SLEEVE') {
    const parsedId = UtaSleeveIdSchema.safeParse(raw.utaSleeveId ?? raw.sleeveId);
    if (!parsedId.success || typeof raw.enabled !== 'boolean') {
      return { valid: false, reason: 'UTA_TOGGLE_SLEEVE requires valid utaSleeveId and boolean enabled' };
    }
    if (!utaSummary) {
      return { valid: false, reason: 'UTA portfolio telemetry unavailable' };
    }
    const sleeve = utaSummary.sleeves.find((s) => s.sleeveId === parsedId.data);
    if (!sleeve) {
      return { valid: false, reason: `Unknown UTA sleeve ${parsedId.data}` };
    }
    if (sleeve.enabled === raw.enabled) {
      return { valid: false, reason: `UTA sleeve ${sleeve.code} is already ${raw.enabled ? 'enabled' : 'disabled'}` };
    }
    return {
      valid: true,
      normalizedPayload: { utaSleeveId: sleeve.sleeveId, enabled: raw.enabled },
      diffPreview: [
        {
          field: `UTA:${sleeve.sleeveId}`,
          label: `UTA Sleeve ${sleeve.code}`,
          before: sleeve.enabled ? 'Enabled' : 'Disabled',
          after: raw.enabled ? 'Enabled' : 'Disabled',
        },
      ],
    };
  }

  if (raw.actionType === 'UTA_UPDATE_SLEEVE_WEIGHT') {
    const parsedId = UtaSleeveIdSchema.safeParse(raw.utaSleeveId ?? raw.sleeveId);
    if (!parsedId.success || typeof raw.utaWeight !== 'number' || !Number.isFinite(raw.utaWeight)) {
      return { valid: false, reason: 'UTA_UPDATE_SLEEVE_WEIGHT requires valid utaSleeveId and numeric utaWeight' };
    }
    const nextWeight = Number(raw.utaWeight.toFixed(2));
    if (nextWeight < 0 || nextWeight > 3.0) {
      return { valid: false, reason: 'UTA sleeve weight must be between 0.0 and 3.0' };
    }
    if (!utaSummary) {
      return { valid: false, reason: 'UTA portfolio telemetry unavailable' };
    }
    const sleeve = utaSummary.sleeves.find((s) => s.sleeveId === parsedId.data);
    if (!sleeve) {
      return { valid: false, reason: `Unknown UTA sleeve ${parsedId.data}` };
    }
    if (Math.abs(sleeve.weight - nextWeight) < 0.01) {
      return { valid: false, reason: `UTA sleeve ${sleeve.code} weight is already ${sleeve.weight}x` };
    }
    return {
      valid: true,
      normalizedPayload: { utaSleeveId: sleeve.sleeveId, weight: nextWeight },
      diffPreview: [
        {
          field: `UTA:${sleeve.sleeveId}.weight`,
          label: `UTA ${sleeve.code} Target Weight`,
          before: `${sleeve.weight.toFixed(2)}x`,
          after: `${nextWeight.toFixed(2)}x`,
        },
      ],
    };
  }

  return { valid: false, reason: `Unsupported action type` };
}

const DESK_JSON_SCHEMA = {
  type: 'object',
  properties: {
    posture: {
      type: 'string',
      enum: ['CONSTRUCTIVE', 'CAUTIOUS', 'DEFENSIVE'],
    },
    executiveSummary: {
      type: 'string',
      description: 'Concise 2-3 sentence synthesis of the 4 specialist agents.',
    },
    reports: {
      type: 'array',
      minItems: 4,
      maxItems: 4,
      items: {
        type: 'object',
        properties: {
          role: {
            type: 'string',
            enum: [
              'MARKET_RESEARCH',
              'STRATEGY_VALIDATION',
              'RISK_MANAGEMENT',
              'EXECUTION_AUDIT',
            ],
          },
          title: { type: 'string' },
          verdict: { type: 'string' },
          severity: { type: 'string', enum: ['NORMAL', 'WATCH', 'ELEVATED'] },
          summary: { type: 'string' },
          findings: {
            type: 'array',
            items: { type: 'string' },
          },
          keyMetrics: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string' },
                value: { type: 'string' },
              },
              required: ['label', 'value'],
            },
          },
        },
        required: ['role', 'title', 'verdict', 'severity', 'summary', 'findings', 'keyMetrics'],
      },
    },
    proposals: {
      type: 'array',
      description: '1 to 4 concrete, strictly bounded configuration or sleeve proposals that improve risk-adjusted performance or execution quality.',
      items: {
        type: 'object',
        properties: {
          agentRole: {
            type: 'string',
            enum: [
              'MARKET_RESEARCH',
              'STRATEGY_VALIDATION',
              'RISK_MANAGEMENT',
              'EXECUTION_AUDIT',
            ],
          },
          actionType: {
            type: 'string',
            enum: [
              'UPDATE_CONFIG',
              'TOGGLE_SLEEVE',
              'REBALANCE_SLEEVES',
              'PAUSE_BOT',
              'UTA_TOGGLE_SLEEVE',
              'UTA_UPDATE_SLEEVE_WEIGHT',
            ],
          },
          title: { type: 'string' },
          rationale: { type: 'string' },
          expectedImpact: { type: 'string' },
          configPatch: {
            type: 'object',
            description: 'Required when actionType is UPDATE_CONFIG. Only include keys that differ from current config.',
            properties: {
              riskProfile: { type: 'string', enum: ['BALANCED', 'AGGRESSIVE', 'CUSTOM'] },
              riskPerTradePct: { type: 'number' },
              maxLeverage: { type: 'number' },
              slAtrMultiplier: { type: 'number' },
              slMinDistancePct: { type: 'number' },
              slMaxDistancePct: { type: 'number' },
              tpRMultiple: { type: 'number' },
              useTrailingAtrStop: { type: 'boolean' },
              trailingAtrMultiplier: { type: 'number' },
              orderMode: {
                type: 'string',
                enum: ['MARKET', 'POST_ONLY_LIMIT', 'POST_ONLY_CHASE', 'TWAP_SLICE'],
              },
              postOnlyTimeoutSec: { type: 'integer' },
              postOnlyFallback: { type: 'string', enum: ['MARKET', 'CANCEL'] },
              chaseMaxAttempts: { type: 'integer' },
              chaseIntervalSec: { type: 'integer' },
              chaseMaxDriftBps: { type: 'number' },
              twapSlices: { type: 'integer' },
              twapIntervalSec: { type: 'integer' },
              btcTimeframeOverride: { type: 'string', enum: ['4H', '12H'] },
              maxDailyDrawdownPct: { type: 'number' },
              maxGrossLeverageCap: { type: 'number' },
            },
          },
          sleeveId: {
            type: 'string',
            description: 'Required when actionType is TOGGLE_SLEEVE. Must exactly match an existing sleeve ID.',
          },
          enabled: {
            type: 'boolean',
            description: 'Required when actionType is TOGGLE_SLEEVE or UTA_TOGGLE_SLEEVE.',
          },
          utaSleeveId: {
            type: 'string',
            enum: ['SPOT_BTC', 'TREND_L', 'FLSH_R2', 'FLSH_Z25', 'IDLS_V3', 'PFADE', 'XS_14D'],
            description: 'Required when actionType is UTA_TOGGLE_SLEEVE or UTA_UPDATE_SLEEVE_WEIGHT.',
          },
          utaWeight: {
            type: 'number',
            description: 'Required when actionType is UTA_UPDATE_SLEEVE_WEIGHT (0.0 to 3.0).',
          },
        },
        required: ['agentRole', 'actionType', 'title', 'rationale', 'expectedImpact'],
      },
    },
  },
  required: ['posture', 'executiveSummary', 'reports', 'proposals'],
};

const SYSTEM_INSTRUCTION = `You are the Chief Quantitative Desk Orchestrator for ApexSleeve, a Bybit V5 USDT Perpetual multi-sleeve automated trading platform with an integrated UTA 7-Engine Portfolio.
Coordinate four specialized institutional desk agents in one structured JSON review using ONLY the provided live telemetry snapshot:
1. MARKET_RESEARCH ("Market Research"): Analyze BTC/ETH/SOL/DOGE 24h momentum, EMA20 vs EMA200 trend regime, ATR volatility regime, and L1 orderbook spread & bid/ask imbalance.
2. STRATEGY_VALIDATION ("Strategy Validation"): Audit Engine A (Keltner Breakout) vs Engine B (Supertrend + EMA200) signal alignment, plus UTA 7-Engine sleeves (SPOT_BTC, TREND_L, FLSH_R2, FLSH_Z25, IDLS_V3, PFADE, XS_14D) when UTA telemetry is present, closed-trade win rate, profit factor, R-multiples, and lockout states.
3. RISK_MANAGEMENT ("Risk Management"): Audit active gross leverage vs cap, UTA maintenance margin rate (MMR) and gross target leverage when present, daily drawdown proximity, net symbol exposure drift, sleeve allocation dispersion, and stop-loss ATR sizing.
4. EXECUTION_AUDIT ("Execution Audit"): Audit current execution algorithm (MARKET, POST_ONLY_LIMIT, POST_ONLY_CHASE, TWAP_SLICE), maker fill ratio, average slippage in bps/USDT, estimated maker fee savings, chase attempts, and L1 spread tightness.

Rules:
- Never fabricate numbers not present in the telemetry. Cite concrete values from the snapshot.
- Produce exactly 4 reports — one for each role: MARKET_RESEARCH, STRATEGY_VALIDATION, RISK_MANAGEMENT, EXECUTION_AUDIT.
- Each report must have 2-4 crisp bullet findings and 2-3 keyMetrics with concise labels and numeric/status values.
- Produce 1-4 actionable, high-conviction proposals that actually CHANGE current values (never propose no-op changes that equal current config or current sleeve status).
- When uta7EnginePortfolio telemetry is present, you may propose UTA_TOGGLE_SLEEVE (utaSleeveId + enabled) or UTA_UPDATE_SLEEVE_WEIGHT (utaSleeveId + utaWeight between 0.0 and 3.0).
- Respect strict config bounds: riskPerTradePct (0.5-25), maxLeverage (1-25), slAtrMultiplier (0.5-6), slMinDistancePct (0.5-10, must be < slMaxDistancePct), slMaxDistancePct (2-25), tpRMultiple (1-10), trailingAtrMultiplier (1-6), postOnlyTimeoutSec (5-120), chaseMaxAttempts (1-10), chaseIntervalSec (2-30), chaseMaxDriftBps (5-100), twapSlices (2-8), twapIntervalSec (5-60), maxDailyDrawdownPct (1-50), maxGrossLeverageCap (1-25).
- Operators manually review and click Approve on every proposal. Keep rationales crisp and institutional.`;

export function formatAiDeskBriefing(run: AgentRun, accountName: string): string {
  const lines: string[] = [
    `ApexSleeve AI Desk Briefing — ${accountName}`,
    `Posture: ${run.posture} | Trigger: ${run.trigger} | ${new Date(run.createdAt).toISOString()}`,
    '',
    run.executiveSummary,
    '',
    'Specialist Verdicts:',
    ...run.reports.map((r) => `• ${r.title} [${r.severity}]: ${r.verdict}`),
  ];
  if (run.proposals.length > 0) {
    lines.push('', `Governance Proposals (${run.proposals.length}):`);
    for (const p of run.proposals) {
      const diff = p.diffPreview.map((d) => `${d.label}: ${d.before} -> ${d.after}`).join('; ');
      lines.push(`• [${p.status}] ${p.title}${diff ? ` (${diff})` : ''}`);
    }
  }
  return lines.join('\n');
}

export class MultiAgentDeskService {
  private onStateChanged?: () => void;
  private utaBridge?: UtaDeskBridge;

  constructor(
    private readonly agentRepo: AgentRepository,
    private readonly portfolio: PortfolioService,
    private readonly execution: ExecutionService,
    private readonly execRepo: ExecutionRepository,
    private readonly marketData: MarketDataService
  ) {}

  public setStateChangeListener(listener: () => void): void {
    this.onStateChanged = listener;
  }

  public setUtaBridge(bridge: UtaDeskBridge): void {
    this.utaBridge = bridge;
  }

  public getRecentRuns(limit: number = 12): AgentRun[] {
    return this.agentRepo.getRecentRuns(limit);
  }

  public getRunById(runId: string): AgentRun | null {
    return this.agentRepo.getRunById(runId);
  }

  public getPendingProposalCount(): number {
    return this.agentRepo.getPendingProposalCount();
  }

  public getSchedule(): AiDeskSchedule {
    return this.agentRepo.getSchedule();
  }

  public updateSchedule(patch: UpdateAiDeskScheduleInput): AiDeskSchedule {
    const updated = this.agentRepo.upsertSchedule(patch);
    this.portfolio.log(
      'INFO',
      'AIDesk',
      `Updated AI Desk schedule: enabled=${String(updated.enabled)}, cadence=${updated.cadence}, utcHour=${updated.utcHour}, includeUta=${String(updated.includeUta)}`
    );
    this.onStateChanged?.();
    return updated;
  }

  public markScheduleExecuted(nowMs: number = Date.now()): AiDeskSchedule {
    return this.agentRepo.markScheduleRun(nowMs);
  }

  public async dispatchRunBriefing(
    runId: string,
    alertService: AlertService,
    accountName: string,
    options?: { recordLocalNotification?: boolean }
  ): Promise<{
    ok: boolean;
    sent: boolean;
    message: string;
    channels: Array<{ channel: 'DISCORD' | 'TELEGRAM'; sent: boolean; message: string }>;
  }> {
    const run = this.agentRepo.getRunById(runId);
    if (!run) {
      const err = new Error(`AI Desk run ${runId} not found`);
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }
    const text = formatAiDeskBriefing(run, accountName);
    const title = `AI Desk ${run.posture} Review (${accountName})`;
    const res = await alertService.sendBriefing(title, text, options);
    this.portfolio.log(
      res.ok ? 'INFO' : 'WARN',
      'AIDesk',
      `Dispatched AI Desk briefing (${run.id.slice(0, 8)}): ${res.message}`
    );
    return res;
  }

  private buildTelemetrySnapshot(includeUta: boolean): {
    snapshot: Record<string, unknown>;
    utaSummary: UtaDeskTelemetrySummary | null;
  } {
    const config = this.portfolio.getConfig();
    const kpis = this.portfolio.computeKpis();
    const tickers = this.marketData.getTickers();
    const orderbooks = this.marketData.getOrderbooks();
    const positions = this.execRepo.getPositions((sym) => this.marketData.getPrice(sym));
    const posBySleeve = new Map(positions.map((p) => [p.sleeveId, p]));
    const sleeves = this.execRepo.getSleeves().map((s) => ({
      id: s.id,
      symbol: s.symbol,
      engine: s.engine,
      timeframe: s.timeframe,
      enabled: s.enabled,
      allocatedEquity: s.allocatedEquity,
      realizedPnl: s.realizedPnl,
      unrealizedPnl: posBySleeve.get(s.id)?.unrealizedPnl ?? 0,
      currentSide: s.currentSide,
      rawSignal: s.rawSignal,
      lockoutDirection: s.lockoutDirection,
      lockoutReason: s.lockoutReason,
      ema20: s.ema20,
      ema200: s.ema200,
      atr14: s.atr14,
      supertrendDir: s.supertrendDir,
    }));

    const netExposures = this.execution.getNetSymbolExposures().map((e) => ({
      symbol: e.symbol,
      virtualNetSide: e.virtualNetSide,
      virtualNetQty: e.virtualNetQty,
      exchangeSide: e.exchangeSide,
      exchangeQty: e.exchangeQty,
      driftQty: e.driftQty,
      status: e.status,
    }));

    const recentTrades = this.execRepo.getTrades({ limit: 25 }).map((t) => ({
      sleeveId: t.sleeveId,
      symbol: t.symbol,
      engine: t.engine,
      side: t.side,
      rMultiple: t.rMultiple,
      netPnl: t.netPnl,
      fees: t.fees,
      exitReason: t.exitReason,
      orderType: t.orderType,
    }));

    const executionStats = this.execution.getExecutionStats();
    const recentFills = this.execRepo.getRecentFills(15).map((f) => ({
      sleeveId: f.sleeveId,
      symbol: f.symbol,
      side: f.side,
      algoType: f.algoType,
      isMaker: f.isMaker,
      slippageBps: f.slippageBps,
      slippageUsdt: f.slippageUsdt,
      chaseAttempts: f.chaseAttempts,
    }));

    const utaSummary = includeUta && this.utaBridge ? this.utaBridge.getTelemetrySummary() : null;

    return {
      utaSummary,
      snapshot: {
        capturedAtUtc: new Date().toISOString(),
        config: {
          mode: config.mode,
          preset: config.preset,
          riskProfile: config.riskProfile,
          riskPerTradePct: config.riskPerTradePct,
          maxLeverage: config.maxLeverage,
          slAtrMultiplier: config.slAtrMultiplier,
          slMinDistancePct: config.slMinDistancePct,
          slMaxDistancePct: config.slMaxDistancePct,
          tpRMultiple: config.tpRMultiple,
          useTrailingAtrStop: config.useTrailingAtrStop,
          trailingAtrMultiplier: config.trailingAtrMultiplier,
          orderMode: config.orderMode,
          postOnlyTimeoutSec: config.postOnlyTimeoutSec,
          postOnlyFallback: config.postOnlyFallback,
          chaseMaxAttempts: config.chaseMaxAttempts,
          chaseIntervalSec: config.chaseIntervalSec,
          chaseMaxDriftBps: config.chaseMaxDriftBps,
          twapSlices: config.twapSlices,
          twapIntervalSec: config.twapIntervalSec,
          btcTimeframeOverride: config.btcTimeframeOverride,
          maxDailyDrawdownPct: config.maxDailyDrawdownPct,
          maxGrossLeverageCap: config.maxGrossLeverageCap,
          botPaused: config.botPaused,
          dailyDrawdownTripped: config.dailyDrawdownTripped,
        },
        kpis,
        tickers,
        orderbooks,
        sleeves,
        openPositions: positions.map((p) => ({
          sleeveId: p.sleeveId,
          symbol: p.symbol,
          side: p.side,
          qty: p.qty,
          entryPrice: p.entryPrice,
          markPrice: p.markPrice,
          stopLoss: p.stopLoss,
          takeProfit: p.takeProfit,
          leverage: p.leverage,
          notionalUsdt: p.notionalUsdt,
          unrealizedPnl: p.unrealizedPnl,
          slDistancePct: p.slDistancePct,
        })),
        netExposures,
        executionStats,
        recentFills,
        recentTrades,
        ...(utaSummary ? { uta7EnginePortfolio: utaSummary } : {}),
      },
    };
  }

  public async runDeskReview(
    focusPrompt?: string,
    options?: {
      includeUta?: boolean;
      trigger?: 'MANUAL' | 'CUSTOM_QUERY' | 'SCHEDULED';
    }
  ): Promise<AgentRun> {
    const apiKey = process.env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      const err = new Error(
        'GEMINI_API_KEY is not configured on the server. Add GEMINI_API_KEY to your server environment to enable the Multi-Agent AI Desk.'
      );
      (err as Error & { statusCode?: number }).statusCode = 503;
      throw err;
    }

    const sanitizedPrompt = focusPrompt?.trim().slice(0, 400) || null;
    const includeUta = options?.includeUta !== false;
    const { snapshot, utaSummary } = this.buildTelemetrySnapshot(includeUta);
    const currentConfig = this.portfolio.getConfig();
    const currentSleeves = this.execRepo.getSleeves();

    const userInput = [
      sanitizedPrompt
        ? `Operator Focus Request: "${sanitizedPrompt}"`
        : includeUta && utaSummary
          ? 'Operator Focus Request: Full 4-agent institutional desk review covering both active account sleeves and the UTA 7-Engine Portfolio (market regime, strategy edge, portfolio risk/MMR, and execution slippage).'
          : 'Operator Focus Request: Full 4-agent institutional desk review of market regime, strategy edge, portfolio risk, and execution slippage.',
      '',
      'Live ApexSleeve Telemetry Snapshot (JSON):',
      JSON.stringify(snapshot),
    ].join('\n');

    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });

    let rawText: string | undefined;
    try {
      const interaction = await ai.interactions.create({
        model: AI_DESK_MODEL,
        system_instruction: SYSTEM_INSTRUCTION,
        input: userInput,
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: DESK_JSON_SCHEMA,
        },
        store: false,
      });
      rawText = interaction.output_text;
    } catch (upstreamErr) {
      const msg =
        upstreamErr instanceof Error ? upstreamErr.message : 'Gemini API request failed';
      this.portfolio.log('ERROR', 'AIDesk', `Gemini desk review failed: ${msg}`);
      const err = new Error(`AI Desk request failed: ${msg}`);
      (err as Error & { statusCode?: number }).statusCode = 502;
      throw err;
    }

    if (!rawText) {
      const err = new Error('AI Desk returned an empty response from Gemini.');
      (err as Error & { statusCode?: number }).statusCode = 502;
      throw err;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      const err = new Error('AI Desk returned malformed JSON output.');
      (err as Error & { statusCode?: number }).statusCode = 502;
      throw err;
    }

    const validated = RawGeminiDeskResponseSchema.safeParse(parsedJson);
    if (!validated.success) {
      const err = new Error(
        `AI Desk output failed schema validation: ${validated.error.issues
          .map((i) => `${i.path.join('.')}: ${i.message}`)
          .join('; ')}`
      );
      (err as Error & { statusCode?: number }).statusCode = 502;
      throw err;
    }

    const now = Date.now();
    const runId = crypto.randomUUID();

    // Ensure canonical ordering of the 4 specialist reports
    const roleOrder: AgentRole[] = [
      'MARKET_RESEARCH',
      'STRATEGY_VALIDATION',
      'RISK_MANAGEMENT',
      'EXECUTION_AUDIT',
    ];
    const reportByRole = new Map<AgentRole, AgentReport>();
    for (const rep of validated.data.reports) {
      reportByRole.set(rep.role, rep);
    }
    const orderedReports: AgentReport[] = roleOrder
      .map((r) => reportByRole.get(r))
      .filter((r): r is AgentReport => Boolean(r));

    if (orderedReports.length !== 4) {
      const err = new Error('AI Desk response did not include all 4 required specialist reports.');
      (err as Error & { statusCode?: number }).statusCode = 502;
      throw err;
    }

    const validatedProposals: AgentProposal[] = [];
    for (const rawProp of validated.data.proposals) {
      const check = validateAndBuildProposalDiff(rawProp, currentConfig, currentSleeves, utaSummary);
      if (!check.valid || !check.normalizedPayload || !check.diffPreview) {
        continue;
      }
      validatedProposals.push({
        id: crypto.randomUUID(),
        runId,
        agentRole: rawProp.agentRole,
        actionType: rawProp.actionType,
        title: rawProp.title,
        rationale: rawProp.rationale,
        expectedImpact: rawProp.expectedImpact,
        payload: check.normalizedPayload,
        diffPreview: check.diffPreview,
        status: 'PENDING',
        decidedAt: null,
        createdAt: now,
      });
    }

    const run: AgentRun = {
      id: runId,
      trigger: options?.trigger ?? (sanitizedPrompt ? 'CUSTOM_QUERY' : 'MANUAL'),
      focusPrompt: sanitizedPrompt,
      posture: validated.data.posture,
      executiveSummary: validated.data.executiveSummary,
      model: AI_DESK_MODEL,
      reports: orderedReports,
      proposals: validatedProposals,
      createdAt: now,
    };

    this.agentRepo.saveRunWithProposals(run);
    this.portfolio.log(
      'INFO',
      'AIDesk',
      `4-Agent Desk Review complete (posture=${run.posture}, proposals=${run.proposals.length})`,
      { runId: run.id, posture: run.posture, proposalCount: run.proposals.length }
    );
    this.onStateChanged?.();
    return run;
  }

  public approveProposal(proposalId: string): AgentProposal {
    const proposal = this.agentRepo.getProposalById(proposalId);
    if (!proposal) {
      const err = new Error(`Proposal ${proposalId} not found`);
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }
    if (proposal.status !== 'PENDING') {
      const err = new Error(`Proposal has already been ${proposal.status.toLowerCase()}`);
      (err as Error & { statusCode?: number }).statusCode = 409;
      throw err;
    }

    if (proposal.actionType === 'UPDATE_CONFIG') {
      const parsed = UpdateBotConfigInputSchema.safeParse(proposal.payload);
      if (!parsed.success) {
        throw new Error('Stored proposal config payload is invalid');
      }
      this.portfolio.updateConfig(parsed.data);
    } else if (proposal.actionType === 'TOGGLE_SLEEVE') {
      const sleeveId = String(proposal.payload.sleeveId ?? '');
      const enabled = Boolean(proposal.payload.enabled);
      this.portfolio.toggleSleeve(sleeveId, enabled);
    } else if (proposal.actionType === 'REBALANCE_SLEEVES') {
      this.portfolio.rebalanceSleeves('MANUAL');
    } else if (proposal.actionType === 'PAUSE_BOT') {
      this.portfolio.markBotPaused();
    } else if (proposal.actionType === 'UTA_TOGGLE_SLEEVE') {
      if (!this.utaBridge) {
        throw new Error('UTA 7-Engine Portfolio bridge is unavailable');
      }
      const parsedId = UtaSleeveIdSchema.safeParse(proposal.payload.utaSleeveId);
      if (!parsedId.success) {
        throw new Error('Stored UTA sleeve proposal payload is invalid');
      }
      this.utaBridge.toggleSleeve(parsedId.data, Boolean(proposal.payload.enabled));
    } else if (proposal.actionType === 'UTA_UPDATE_SLEEVE_WEIGHT') {
      if (!this.utaBridge) {
        throw new Error('UTA 7-Engine Portfolio bridge is unavailable');
      }
      const parsedId = UtaSleeveIdSchema.safeParse(proposal.payload.utaSleeveId);
      const weight = Number(proposal.payload.weight);
      if (!parsedId.success || !Number.isFinite(weight) || weight < 0 || weight > 3.0) {
        throw new Error('Stored UTA weight proposal payload is invalid');
      }
      this.utaBridge.updateSleeveWeight(parsedId.data, weight);
    }

    const updated = this.agentRepo.updateProposalStatus(proposalId, 'APPROVED', Date.now());
    this.portfolio.log(
      'TRADE',
      'AIDesk',
      `Operator approved AI proposal: ${proposal.title} (${proposal.actionType})`,
      { proposalId, actionType: proposal.actionType, agentRole: proposal.agentRole }
    );
    this.onStateChanged?.();
    return updated ?? { ...proposal, status: 'APPROVED', decidedAt: Date.now() };
  }

  public rejectProposal(proposalId: string): AgentProposal {
    const proposal = this.agentRepo.getProposalById(proposalId);
    if (!proposal) {
      const err = new Error(`Proposal ${proposalId} not found`);
      (err as Error & { statusCode?: number }).statusCode = 404;
      throw err;
    }
    if (proposal.status !== 'PENDING') {
      const err = new Error(`Proposal has already been ${proposal.status.toLowerCase()}`);
      (err as Error & { statusCode?: number }).statusCode = 409;
      throw err;
    }

    const updated = this.agentRepo.updateProposalStatus(proposalId, 'REJECTED', Date.now());
    this.portfolio.log('INFO', 'AIDesk', `Operator dismissed AI proposal: ${proposal.title}`, {
      proposalId,
      actionType: proposal.actionType,
    });
    this.onStateChanged?.();
    return updated ?? { ...proposal, status: 'REJECTED', decidedAt: Date.now() };
  }
}
