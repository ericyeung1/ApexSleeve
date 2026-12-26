import type Database from 'better-sqlite3';
import type {
  AgentProposal,
  AgentProposalActionType,
  AgentProposalStatus,
  AgentReport,
  AgentRole,
  AgentRun,
  DeskPosture,
  ProposalDiffItem,
} from '../../../shared/schemas/trading';

interface AgentRunRow {
  id: string;
  trigger: 'MANUAL' | 'CUSTOM_QUERY';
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
}
