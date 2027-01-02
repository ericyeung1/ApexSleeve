import type Database from 'better-sqlite3';
import type {
  AgentProposal,
  AgentProposalActionType,
  AgentProposalStatus,
  AgentReport,
  AgentRole,
  AgentRun,
  AiDeskSchedule,
  AiDeskScheduleCadence,
  DeskPosture,
  ProposalDiffItem,
  UpdateAiDeskScheduleInput,
} from '../../../shared/schemas/trading';

interface AgentRunRow {
  id: string;
  trigger: 'MANUAL' | 'CUSTOM_QUERY' | 'SCHEDULED';
  focus_prompt: string | null;
  posture: DeskPosture;
  executive_summary: string;
  model: string;
  reports_json: string;
  created_at: number;
}

interface AgentProposalRow {
  id: string;
  run_id: string;
  agent_role: AgentRole;
  action_type: AgentProposalActionType;
  title: string;
  rationale: string;
  expected_impact: string;
  payload_json: string;
  diff_preview_json: string;
  status: AgentProposalStatus;
  decided_at: number | null;
  created_at: number;
}

interface AiDeskScheduleRow {
  account_id: string;
  enabled: number;
  cadence: AiDeskScheduleCadence;
  utc_hour: number;
  include_uta: number;
  auto_dispatch_alerts: number;
  last_run_at: number | null;
  next_run_at: number | null;
  updated_at: number;
}

export function computeNextScheduleRunAt(
  cadence: AiDeskScheduleCadence,
  utcHour: number,
  nowMs: number = Date.now()
): number {
  const safeHour = Math.max(0, Math.min(23, Math.floor(utcHour)));
  if (cadence === 'DAILY_UTC') {
    const d = new Date(nowMs);
    const candidate = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), safeHour, 5, 0, 0);
    return candidate > nowMs ? candidate : candidate + 86_400_000;
  }
  const stepMs = cadence === 'EVERY_6H' ? 6 * 3_600_000 : 12 * 3_600_000;
  return nowMs + stepMs;
}

function mapProposalRow(row: AgentProposalRow): AgentProposal {
  return {
    id: row.id,
    runId: row.run_id,
    agentRole: row.agent_role,
    actionType: row.action_type,
    title: row.title,
    rationale: row.rationale,
    expectedImpact: row.expected_impact,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    diffPreview: JSON.parse(row.diff_preview_json) as ProposalDiffItem[],
    status: row.status,
    decidedAt: row.decided_at,
    createdAt: row.created_at,
  };
}

export class AgentRepository {
  constructor(
    private readonly db: Database.Database,
    private readonly accountId: string = 'default'
  ) {}

  public saveRunWithProposals(run: AgentRun): void {
    const insertRun = this.db.prepare(`
      INSERT INTO agent_runs (
        id, account_id, trigger, focus_prompt, posture, executive_summary, model, reports_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertProposal = this.db.prepare(`
      INSERT INTO agent_proposals (
        id, account_id, run_id, agent_role, action_type, title, rationale, expected_impact,
        payload_json, diff_preview_json, status, decided_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const tx = this.db.transaction(() => {
      insertRun.run(
        run.id,
        this.accountId,
        run.trigger,
        run.focusPrompt,
        run.posture,
        run.executiveSummary,
        run.model,
        JSON.stringify(run.reports),
        run.createdAt
      );

      for (const proposal of run.proposals) {
        insertProposal.run(
          proposal.id,
          this.accountId,
          run.id,
          proposal.agentRole,
          proposal.actionType,
          proposal.title,
          proposal.rationale,
          proposal.expectedImpact,
          JSON.stringify(proposal.payload),
          JSON.stringify(proposal.diffPreview),
          proposal.status,
          proposal.decidedAt,
          proposal.createdAt
        );
      }
    });

    tx();
  }

  public getRunById(runId: string): AgentRun | null {
    const row = this.db
      .prepare(
        `
        SELECT id, trigger, focus_prompt, posture, executive_summary, model, reports_json, created_at
        FROM agent_runs
        WHERE account_id = ? AND id = ?
      `
      )
      .get(this.accountId, runId) as AgentRunRow | undefined;

    if (!row) return null;

    const proposalRows = this.db
      .prepare(
        `
        SELECT id, run_id, agent_role, action_type, title, rationale, expected_impact,
               payload_json, diff_preview_json, status, decided_at, created_at
        FROM agent_proposals
        WHERE account_id = ? AND run_id = ?
        ORDER BY created_at ASC
      `
      )
      .all(this.accountId, row.id) as AgentProposalRow[];

    return {
      id: row.id,
      trigger: row.trigger,
      focusPrompt: row.focus_prompt,
      posture: row.posture,
      executiveSummary: row.executive_summary,
      model: row.model,
      reports: JSON.parse(row.reports_json) as AgentReport[],
      proposals: proposalRows.map(mapProposalRow),
      createdAt: row.created_at,
    };
  }

  public getRecentRuns(limit: number = 12): AgentRun[] {
    const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
    const runRows = this.db
      .prepare(
        `
        SELECT id, trigger, focus_prompt, posture, executive_summary, model, reports_json, created_at
        FROM agent_runs
        WHERE account_id = ?
        ORDER BY created_at DESC
        LIMIT ?
      `
      )
      .all(this.accountId, safeLimit) as AgentRunRow[];

    if (runRows.length === 0) {
      return [];
    }

    const proposalStmt = this.db.prepare(`
      SELECT id, run_id, agent_role, action_type, title, rationale, expected_impact,
             payload_json, diff_preview_json, status, decided_at, created_at
      FROM agent_proposals
      WHERE account_id = ? AND run_id = ?
      ORDER BY created_at ASC
    `);

    return runRows.map((row) => {
      const proposalRows = proposalStmt.all(this.accountId, row.id) as AgentProposalRow[];
      return {
        id: row.id,
        trigger: row.trigger,
        focusPrompt: row.focus_prompt,
        posture: row.posture,
        executiveSummary: row.executive_summary,
        model: row.model,
        reports: JSON.parse(row.reports_json) as AgentReport[],
        proposals: proposalRows.map(mapProposalRow),
        createdAt: row.created_at,
      };
    });
  }

  public getProposalById(id: string): AgentProposal | null {
    const row = this.db
      .prepare(
        `
        SELECT id, run_id, agent_role, action_type, title, rationale, expected_impact,
               payload_json, diff_preview_json, status, decided_at, created_at
        FROM agent_proposals
        WHERE account_id = ? AND id = ?
      `
      )
      .get(this.accountId, id) as AgentProposalRow | undefined;

    return row ? mapProposalRow(row) : null;
  }

  public updateProposalStatus(
    id: string,
    status: AgentProposalStatus,
    decidedAt: number
  ): AgentProposal | null {
    this.db
      .prepare(
        `
        UPDATE agent_proposals
        SET status = ?, decided_at = ?
        WHERE account_id = ? AND id = ?
      `
      )
      .run(status, decidedAt, this.accountId, id);

    return this.getProposalById(id);
  }

  public getPendingProposalCount(): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM agent_proposals WHERE account_id = ? AND status = 'PENDING'`
      )
      .get(this.accountId) as { cnt: number };
    return row.cnt;
  }

  public getSchedule(): AiDeskSchedule {
    const row = this.db
      .prepare('SELECT * FROM ai_desk_schedules WHERE account_id = ?')
      .get(this.accountId) as AiDeskScheduleRow | undefined;

    if (!row) {
      return {
        accountId: this.accountId,
        enabled: false,
        cadence: 'DAILY_UTC',
        utcHour: 0,
        includeUta: true,
        autoDispatchAlerts: false,
        lastRunAt: null,
        nextRunAt: null,
        updatedAt: Date.now(),
      };
    }

    return {
      accountId: row.account_id,
      enabled: row.enabled === 1,
      cadence: row.cadence,
      utcHour: row.utc_hour,
      includeUta: row.include_uta === 1,
      autoDispatchAlerts: row.auto_dispatch_alerts === 1,
      lastRunAt: row.last_run_at,
      nextRunAt: row.next_run_at,
      updatedAt: row.updated_at,
    };
  }

  public upsertSchedule(patch: UpdateAiDeskScheduleInput, nowMs: number = Date.now()): AiDeskSchedule {
    const existing = this.getSchedule();
    const enabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;
    const cadence = patch.cadence ?? existing.cadence;
    const utcHour = patch.utcHour !== undefined ? patch.utcHour : existing.utcHour;
    const includeUta = patch.includeUta !== undefined ? patch.includeUta : existing.includeUta;
    const autoDispatchAlerts =
      patch.autoDispatchAlerts !== undefined ? patch.autoDispatchAlerts : existing.autoDispatchAlerts;
    const nextRunAt = enabled ? computeNextScheduleRunAt(cadence, utcHour, nowMs) : null;

    this.db
      .prepare(
        `
        INSERT INTO ai_desk_schedules (
          account_id, enabled, cadence, utc_hour, include_uta, auto_dispatch_alerts,
          last_run_at, next_run_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id) DO UPDATE SET
          enabled = excluded.enabled,
          cadence = excluded.cadence,
          utc_hour = excluded.utc_hour,
          include_uta = excluded.include_uta,
          auto_dispatch_alerts = excluded.auto_dispatch_alerts,
          next_run_at = excluded.next_run_at,
          updated_at = excluded.updated_at
      `
      )
      .run(
        this.accountId,
        enabled ? 1 : 0,
        cadence,
        utcHour,
        includeUta ? 1 : 0,
        autoDispatchAlerts ? 1 : 0,
        existing.lastRunAt,
        nextRunAt,
        nowMs
      );

    return this.getSchedule();
  }

  public markScheduleRun(nowMs: number = Date.now()): AiDeskSchedule {
    const existing = this.getSchedule();
    const nextRunAt = existing.enabled
      ? computeNextScheduleRunAt(existing.cadence, existing.utcHour, nowMs)
      : null;
    this.db
      .prepare(
        `
        UPDATE ai_desk_schedules
        SET last_run_at = ?, next_run_at = ?, updated_at = ?
        WHERE account_id = ?
      `
      )
      .run(nowMs, nextRunAt, nowMs, this.accountId);
    return this.getSchedule();
  }
}
