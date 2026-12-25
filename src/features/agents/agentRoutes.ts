import { Router } from 'express';
import { z } from 'zod';
import type { AuthService } from '../../middleware/auth';
import type { PortfolioService } from '../portfolio/portfolioService';
import type { MultiAgentDeskService } from './agentDeskService';

const RunReviewInputSchema = z.object({
  focusPrompt: z.string().max(400).optional(),
});

const ProposalIdParamSchema = z.string().min(4).max(100);

export interface AgentRouteDeps {
  agentDesk: MultiAgentDeskService;
  portfolio: PortfolioService;
  auth: AuthService;
}

export function createAgentRoutes(deps: AgentRouteDeps): Router {
  const router = Router();

  router.get('/agents/runs', (_req, res) => {
    res.json({
      runs: deps.agentDesk.getRecentRuns(12),
      pendingProposalCount: deps.agentDesk.getPendingProposalCount(),
    });
  });

  router.post('/agents/review', deps.auth.requireAuth, async (req, res) => {
    const parsed = RunReviewInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid review input' });
      return;
    }

    try {
      const run = await deps.agentDesk.runDeskReview(parsed.data.focusPrompt);
      res.status(201).json({
        run,
        state: deps.portfolio.getDashboardState(),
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

  router.post('/agents/proposals/:id/approve', deps.auth.requireAuth, (req, res) => {
    const idCheck = ProposalIdParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid proposal ID' });
      return;
    }

    try {
      const proposal = deps.agentDesk.approveProposal(idCheck.data);
      res.json({
        proposal,
        state: deps.portfolio.getDashboardState(),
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

  router.post('/agents/proposals/:id/reject', deps.auth.requireAuth, (req, res) => {
    const idCheck = ProposalIdParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid proposal ID' });
      return;
    }

    try {
      const proposal = deps.agentDesk.rejectProposal(idCheck.data);
      res.json({
        proposal,
        state: deps.portfolio.getDashboardState(),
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
