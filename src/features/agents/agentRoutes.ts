import { Router } from 'express';
import { z } from 'zod';
import { UpdateAiDeskScheduleInputSchema } from '../../../shared/schemas/trading';
import type { AuthService } from '../../middleware/auth';
import { CONSOLIDATED_ACCOUNT_ID, type AccountManager } from '../accounts/accountManager';

const RunReviewInputSchema = z.object({
  focusPrompt: z.string().max(400).optional(),
  accountId: z.string().trim().max(64).optional(),
  includeUta: z.boolean().optional().default(true),
});

const IdParamSchema = z.string().min(4).max(100);

function readAccountId(req: {
  query?: Record<string, unknown>;
  body?: Record<string, unknown>;
}): string | undefined {
  const fromQuery = typeof req.query?.accountId === 'string' ? req.query.accountId.trim() : '';
  const fromBody = typeof req.body?.accountId === 'string' ? req.body.accountId.trim() : '';
  return fromQuery || fromBody || undefined;
}

function readViewScope(req: {
  query?: Record<string, unknown>;
  body?: Record<string, unknown>;
}): string {
  const view = typeof req.query?.viewAccountId === 'string' ? req.query.viewAccountId.trim() : '';
  return view || readAccountId(req) || CONSOLIDATED_ACCOUNT_ID;
}

export interface AgentRouteDeps {
  accountManager: AccountManager;
  auth: AuthService;
}

export function createAgentRoutes(deps: AgentRouteDeps): Router {
  const router = Router();
  const { accountManager, auth } = deps;

  router.get('/agents/runs', (req, res) => {
    try {
      const rt = accountManager.getRuntime(readAccountId(req));
      res.json({
        accountId: rt.record.id,
        runs: rt.agentDeskService.getRecentRuns(12),
        pendingProposalCount: rt.agentDeskService.getPendingProposalCount(),
        schedule: rt.agentDeskService.getSchedule(),
      });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Account not found' });
    }
  });

  router.get('/agents/schedule', (req, res) => {
    try {
      const rt = accountManager.getRuntime(readAccountId(req));
      res.json({ schedule: rt.agentDeskService.getSchedule() });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Account not found' });
    }
  });

  router.put('/agents/schedule', auth.requireAuth, (req, res) => {
    const parsed = UpdateAiDeskScheduleInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid schedule payload' });
      return;
    }
    try {
      const rt = accountManager.getRuntime(readAccountId(req));
      const schedule = rt.agentDeskService.updateSchedule(parsed.data);
      res.json({ schedule });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to update AI Desk schedule' });
    }
  });

  router.post('/agents/review', auth.requireAuth, async (req, res) => {
    const parsed = RunReviewInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid review input' });
      return;
    }

    try {
      const rt = accountManager.getRuntime(readAccountId(req));
      const run = await rt.agentDeskService.runDeskReview(parsed.data.focusPrompt, {
        includeUta: parsed.data.includeUta,
      });
      const viewScope = readViewScope(req);
      res.status(201).json({
        run,
        state: accountManager.getDashboardState(viewScope),
      });
    } catch (err) {
      const statusCode =
        err instanceof Error && 'statusCode' in err && typeof err.statusCode === 'number'
          ? err.statusCode
          : 500;
      res.status(statusCode).json({
        error: err instanceof Error ? err.message : 'Failed to run AI Desk review',
      });
    }
  });

  router.post('/agents/runs/:id/dispatch', auth.requireAuth, async (req, res) => {
    const idCheck = IdParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid run ID' });
      return;
    }
    try {
      const rt = accountManager.getRuntime(readAccountId(req));
      const result = await rt.agentDeskService.dispatchRunBriefing(
        idCheck.data,
        rt.alertService,
        rt.record.name
      );
      res.json(result);
    } catch (err) {
      const statusCode =
        err instanceof Error && 'statusCode' in err && typeof err.statusCode === 'number'
          ? err.statusCode
          : 400;
      res.status(statusCode).json({
        error: err instanceof Error ? err.message : 'Failed to dispatch AI Desk briefing',
      });
    }
  });

  router.post('/agents/proposals/:id/approve', auth.requireAuth, (req, res) => {
    const idCheck = IdParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid proposal ID' });
      return;
    }

    try {
      const rt = accountManager.getRuntime(readAccountId(req));
      const proposal = rt.agentDeskService.approveProposal(idCheck.data);
      const viewScope = readViewScope(req);
      res.json({
        proposal,
        state: accountManager.getDashboardState(viewScope),
      });
    } catch (err) {
      const statusCode =
        err instanceof Error && 'statusCode' in err && typeof err.statusCode === 'number'
          ? err.statusCode
          : 400;
      res.status(statusCode).json({
        error: err instanceof Error ? err.message : 'Failed to approve proposal',
      });
    }
  });

  router.post('/agents/proposals/:id/reject', auth.requireAuth, (req, res) => {
    const idCheck = IdParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid proposal ID' });
      return;
    }

    try {
      const rt = accountManager.getRuntime(readAccountId(req));
      const proposal = rt.agentDeskService.rejectProposal(idCheck.data);
      const viewScope = readViewScope(req);
      res.json({
        proposal,
        state: accountManager.getDashboardState(viewScope),
      });
    } catch (err) {
      const statusCode =
        err instanceof Error && 'statusCode' in err && typeof err.statusCode === 'number'
          ? err.statusCode
          : 400;
      res.status(statusCode).json({
        error: err instanceof Error ? err.message : 'Failed to reject proposal',
      });
    }
  });

  return router;
}
