import { Router } from 'express';
import { z } from 'zod';
import {
  CopyStrategyInputSchema,
  CreateBybitAccountInputSchema,
  UpdateBybitAccountInputSchema,
} from '../../../shared/schemas/trading';
import type { AuthService } from '../../middleware/auth';
import { CONSOLIDATED_ACCOUNT_ID, type AccountManager } from './accountManager';

const AccountIdParamSchema = z.string().trim().min(1).max(64);
const TogglePauseSchema = z.object({
  paused: z.boolean(),
});
const SyncStrategyInputSchema = z.object({
  executeInitialSpotRebalance: z.boolean().optional(),
});

function resolveViewScope(req: { query?: Record<string, unknown> }): string {
  const raw = req.query?.viewAccountId ?? req.query?.accountId;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : CONSOLIDATED_ACCOUNT_ID;
}

export function createAccountRoutes(deps: {
  accountManager: AccountManager;
  auth: AuthService;
}): Router {
  const router = Router();
  const { accountManager, auth } = deps;

  router.get('/accounts', (_req, res) => {
    res.json({ accounts: accountManager.getAccountSummaries() });
  });

  router.post('/accounts', auth.requireAuth, async (req, res) => {
    const parsed = CreateBybitAccountInputSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? 'Invalid account configuration',
      });
      return;
    }
    try {
      const account = await accountManager.createAccount(parsed.data);
      const scope = resolveViewScope(req);
      res.status(201).json({
        account,
        accounts: accountManager.getAccountSummaries(),
        state: accountManager.getDashboardState(scope),
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to create Bybit account',
      });
    }
  });

  router.patch('/accounts/:accountId', auth.requireAuth, async (req, res) => {
    const idCheck = AccountIdParamSchema.safeParse(req.params.accountId);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid account ID' });
      return;
    }
    const parsed = UpdateBybitAccountInputSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? 'Invalid account update payload',
      });
      return;
    }
    try {
      const account = await accountManager.updateAccount(idCheck.data, parsed.data);
      const scope = resolveViewScope(req);
      res.json({
        account,
        accounts: accountManager.getAccountSummaries(),
        state: accountManager.getDashboardState(scope),
      });
    } catch (err) {
      const status =
        err instanceof Error && 'statusCode' in err && typeof err.statusCode === 'number'
          ? err.statusCode
          : 400;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Failed to update Bybit account',
      });
    }
  });

  router.delete('/accounts/:accountId', auth.requireAuth, (req, res) => {
    const idCheck = AccountIdParamSchema.safeParse(req.params.accountId);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid account ID' });
      return;
    }
    try {
      const result = accountManager.deleteAccount(idCheck.data);
      const rawScope = resolveViewScope(req);
      const nextScope = rawScope === idCheck.data ? CONSOLIDATED_ACCOUNT_ID : rawScope;
      res.json({
        ...result,
        accounts: accountManager.getAccountSummaries(),
        state: accountManager.getDashboardState(nextScope),
      });
    } catch (err) {
      const status =
        err instanceof Error && 'statusCode' in err && typeof err.statusCode === 'number'
          ? err.statusCode
          : 400;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Failed to delete Bybit account',
      });
    }
  });

  router.post('/accounts/refresh-portfolios', auth.requireAuth, async (req, res) => {
    try {
      const bodyAccountId =
        typeof req.body?.accountId === 'string' && req.body.accountId.trim()
          ? req.body.accountId.trim()
          : undefined;
      const scope = resolveViewScope(req);

      if (bodyAccountId && bodyAccountId !== CONSOLIDATED_ACCOUNT_ID) {
        const idCheck = AccountIdParamSchema.safeParse(bodyAccountId);
        if (!idCheck.success) {
          res.status(400).json({ error: 'Invalid account ID' });
          return;
        }
        const result = await accountManager.refreshAccountPortfolio(idCheck.data);
        res.json({
          ok: result.ok,
          refreshedCount: result.ok ? 1 : 0,
          failedCount: result.ok ? 0 : 1,
          result,
          results: [result],
          message: result.message,
          accounts: accountManager.getAccountSummaries(),
          state: accountManager.getDashboardState(scope),
        });
        return;
      }

      const summary = await accountManager.refreshAllAccountPortfolios();
      res.json({
        ...summary,
        accounts: accountManager.getAccountSummaries(),
        state: accountManager.getDashboardState(scope),
      });
    } catch (err) {
      const status =
        err instanceof Error && 'statusCode' in err && typeof err.statusCode === 'number'
          ? err.statusCode
          : 400;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Failed to refresh Bybit portfolios',
      });
    }
  });

  router.post('/accounts/:accountId/refresh-portfolio', auth.requireAuth, async (req, res) => {
    const idCheck = AccountIdParamSchema.safeParse(req.params.accountId);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid account ID' });
      return;
    }
    try {
      const result = await accountManager.refreshAccountPortfolio(idCheck.data);
      const scope = resolveViewScope(req);
      res.json({
        ok: result.ok,
        refreshedCount: result.ok ? 1 : 0,
        failedCount: result.ok ? 0 : 1,
        result,
        results: [result],
        message: result.message,
        accounts: accountManager.getAccountSummaries(),
        state: accountManager.getDashboardState(scope),
      });
    } catch (err) {
      const status =
        err instanceof Error && 'statusCode' in err && typeof err.statusCode === 'number'
          ? err.statusCode
          : 400;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Failed to refresh Bybit account portfolio',
      });
    }
  });

  router.post('/accounts/:accountId/test-connection', auth.requireAuth, async (req, res) => {
    const idCheck = AccountIdParamSchema.safeParse(req.params.accountId);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid account ID' });
      return;
    }
    try {
      const result = await accountManager.testAccountConnection(idCheck.data);
      const scope = resolveViewScope(req);
      res.json({
        ...result,
        accounts: accountManager.getAccountSummaries(),
        state: accountManager.getDashboardState(scope),
      });
    } catch (err) {
      const status =
        err instanceof Error && 'statusCode' in err && typeof err.statusCode === 'number'
          ? err.statusCode
          : 400;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Connection test failed',
      });
    }
  });

  router.post('/accounts/:accountId/toggle-pause', auth.requireAuth, (req, res) => {
    const idCheck = AccountIdParamSchema.safeParse(req.params.accountId);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid account ID' });
      return;
    }
    const parsed = TogglePauseSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid pause payload' });
      return;
    }
    try {
      const account = accountManager.toggleAccountPause(idCheck.data, parsed.data.paused);
      const scope = resolveViewScope(req);
      res.json({
        account,
        accounts: accountManager.getAccountSummaries(),
        state: accountManager.getDashboardState(scope),
      });
    } catch (err) {
      const status =
        err instanceof Error && 'statusCode' in err && typeof err.statusCode === 'number'
          ? err.statusCode
          : 400;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Failed to toggle account pause state',
      });
    }
  });

  router.post('/accounts/:accountId/copy-strategy', auth.requireAuth, (req, res) => {
    const idCheck = AccountIdParamSchema.safeParse(req.params.accountId);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid account ID' });
      return;
    }
    const parsed = CopyStrategyInputSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Source account ID is required' });
      return;
    }
    try {
      const account = accountManager.copyStrategyBetweenAccounts(
        idCheck.data,
        parsed.data.sourceAccountId
      );
      const scope = resolveViewScope(req);
      res.json({
        account,
        accounts: accountManager.getAccountSummaries(),
        state: accountManager.getDashboardState(scope),
      });
    } catch (err) {
      const status =
        err instanceof Error && 'statusCode' in err && typeof err.statusCode === 'number'
          ? err.statusCode
          : 400;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Failed to copy strategy configuration',
      });
    }
  });

  router.post('/accounts/:accountId/reset-paper', auth.requireAuth, (req, res) => {
    const idCheck = AccountIdParamSchema.safeParse(req.params.accountId);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid account ID' });
      return;
    }
    try {
      const account = accountManager.resetPaperAccount(idCheck.data);
      const scope = resolveViewScope(req);
      res.json({
        account,
        accounts: accountManager.getAccountSummaries(),
        state: accountManager.getDashboardState(scope),
      });
    } catch (err) {
      const status =
        err instanceof Error && 'statusCode' in err && typeof err.statusCode === 'number'
          ? err.statusCode
          : 400;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Failed to reset PAPER account',
      });
    }
  });

  router.post('/accounts/:accountId/sync-strategy', auth.requireAuth, async (req, res) => {
    const idCheck = AccountIdParamSchema.safeParse(req.params.accountId);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid account ID' });
      return;
    }
    const parsed = SyncStrategyInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid sync strategy payload' });
      return;
    }
    try {
      const result = await accountManager.syncAccountToStrategy(idCheck.data, {
        executeInitialSpotRebalance: parsed.data.executeInitialSpotRebalance,
      });
      const scope = resolveViewScope(req);
      res.json({
        ok: true,
        accountId: result.accountId,
        provisioning: result.provisioning,
        state: accountManager.getDashboardState(scope),
      });
    } catch (err) {
      const status =
        err instanceof Error && 'statusCode' in err && typeof err.statusCode === 'number'
          ? err.statusCode
          : 400;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Failed to sync account to active strategy',
      });
    }
  });

  return router;
}
