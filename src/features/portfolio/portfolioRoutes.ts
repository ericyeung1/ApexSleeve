import { Router } from 'express';
import { z } from 'zod';
import {
  CreateAlertRuleInputSchema,
  ManualOrderInputSchema,
  PartialCloseInputSchema,
  PositionSideSchema,
  StrategyActionCategorySchema,
  StrategyActionOutcomeSchema,
  SwitchModeInputSchema,
  SymbolSchema,
  TestAlertInputSchema,
  ToggleSleeveInputSchema,
  UpdateAlertRuleInputSchema,
  UpdateBotConfigInputSchema,
  UpdatePositionStopsInputSchema,
} from '../../../shared/schemas/trading';
import type { AuthService } from '../../middleware/auth';
import { CONSOLIDATED_ACCOUNT_ID, type AccountManager } from '../accounts/accountManager';
import type { MarketDataService } from '../market-data/marketDataService';

const PasscodeSchema = z.object({
  passcode: z.string().min(6, 'Passcode must be at least 6 characters').max(128),
});

const TradesQuerySchema = z.object({
  accountId: z.string().trim().max(64).optional(),
  symbol: SymbolSchema.optional(),
  side: PositionSideSchema.optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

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
  if (view) return view;
  const acct = readAccountId(req);
  return acct || CONSOLIDATED_ACCOUNT_ID;
}

export function createPortfolioRoutes(deps: {
  accountManager: AccountManager;
  marketData: MarketDataService;
  auth: AuthService;
}): Router {
  const router = Router();
  const { accountManager, marketData, auth } = deps;

  // Auth status & session routes
  router.get('/auth/status', (req, res) => {
    res.json(auth.getStatus(req.header('authorization')));
  });

  router.post('/auth/setup', (req, res) => {
    const parsed = PasscodeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid passcode' });
      return;
    }
    try {
      const result = auth.claimInitialPasscode(parsed.data.passcode);
      accountManager.logToDefault('INFO', 'Auth', 'Operator passcode claimed and session started');
      res.json({ token: result.token, status: auth.getStatus(`Bearer ${result.token}`) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Setup failed' });
    }
  });

  router.post('/auth/login', (req, res) => {
    const clientKey = req.ip || 'unknown';
    const rateCheck = auth.checkLoginRateLimit(clientKey);
    if (!rateCheck.allowed) {
      res.setHeader('Retry-After', String(rateCheck.retryAfterSec));
      res.status(429).json({
        error: `Too many failed sign-in attempts. Try again in ${rateCheck.retryAfterSec}s.`,
      });
      return;
    }

    const parsed = PasscodeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid passcode' });
      return;
    }
    const result = auth.login(parsed.data.passcode, clientKey);
    if (!result) {
      res.status(401).json({ error: 'Invalid operator passcode' });
      return;
    }
    accountManager.logToDefault('INFO', 'Auth', 'Operator authenticated for dashboard write actions');
    res.json({ token: result.token, status: auth.getStatus(`Bearer ${result.token}`) });
  });

  // Read-only state endpoints (supports accountId=ALL or specific accountId)
  router.get('/state', (req, res) => {
    const scope = readAccountId(req) ?? CONSOLIDATED_ACCOUNT_ID;
    res.json(accountManager.getDashboardState(scope));
  });

  router.get('/trades', (req, res) => {
    const parsed = TradesQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid trades filter parameters' });
      return;
    }
    try {
      res.json({ trades: accountManager.getTrades(parsed.data) });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Account not found' });
    }
  });

  router.get('/logs', (req, res) => {
    try {
      res.json({ logs: accountManager.getLogs(readAccountId(req), 150) });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Account not found' });
    }
  });

  router.get('/orders', (req, res) => {
    try {
      const data = accountManager.getOrdersAndFills(readAccountId(req), 100);
      res.json({ orders: data.orders, fills: data.fills, executionStats: data.executionStats });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Account not found' });
    }
  });

  router.get('/funding', (req, res) => {
    try {
      const data = accountManager.getFunding(readAccountId(req), 100);
      res.json({
        events: data.fundingEvents,
        cumulativeFundingUsdt: data.cumulativeFundingUsdt,
      });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Account not found' });
    }
  });

  // Protected write endpoints (scoped to target accountId)
  router.patch('/config', auth.requireAuth, (req, res) => {
    const parsed = UpdateBotConfigInputSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid config payload' });
      return;
    }
    try {
      const rt = accountManager.getRuntime(readAccountId(req));
      const config = rt.portfolioService.updateConfig(parsed.data);
      const viewScope = readViewScope(req);
      res.json({ config, state: accountManager.getDashboardState(viewScope) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Update failed' });
    }
  });

  router.post('/mode', auth.requireAuth, async (req, res) => {
    const parsed = SwitchModeInputSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid mode request' });
      return;
    }
    try {
      const rt = accountManager.getRuntime(readAccountId(req));
      const config = await rt.portfolioService.switchMode(
        parsed.data.mode,
        parsed.data.confirmationText
      );
      const viewScope = readViewScope(req);
      res.json({ config, state: accountManager.getDashboardState(viewScope) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Mode switch failed' });
    }
  });

  router.patch('/sleeves/:id', auth.requireAuth, (req, res) => {
    const parsed = ToggleSleeveInputSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid toggle payload' });
      return;
    }
    try {
      const rt = accountManager.getRuntime(readAccountId(req));
      const sleeve = rt.portfolioService.toggleSleeve(req.params.id, parsed.data.enabled);
      const viewScope = readViewScope(req);
      res.json({ sleeve, state: accountManager.getDashboardState(viewScope) });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Sleeve not found' });
    }
  });

  router.post('/rebalance', auth.requireAuth, (req, res) => {
    try {
      const rt = accountManager.getRuntime(readAccountId(req));
      const result = rt.portfolioService.rebalanceSleeves('MANUAL');
      const viewScope = readViewScope(req);
      res.json({ result, state: accountManager.getDashboardState(viewScope) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Rebalance failed' });
    }
  });

  router.get('/portfolio/rebalance-preview', async (req, res) => {
    try {
      const reqAcct = readAccountId(req);
      const rt =
        !reqAcct || reqAcct === CONSOLIDATED_ACCOUNT_ID
          ? accountManager.getRuntime()
          : accountManager.getRuntime(reqAcct);
      const preview = await rt.portfolioService.previewNextRebalance();
      res.json(preview);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to build rebalance preview',
      });
    }
  });

  router.post('/portfolio/send-digest', auth.requireAuth, async (req, res) => {
    try {
      const reqAcct = readAccountId(req);
      const rt =
        !reqAcct || reqAcct === CONSOLIDATED_ACCOUNT_ID
          ? accountManager.getRuntime()
          : accountManager.getRuntime(reqAcct);
      const result = await rt.portfolioService.sendDailyDeskDigest('MANUAL');
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to send daily digest',
      });
    }
  });

  router.get('/portfolio/rebalance-preview', async (req, res) => {
    try {
      const reqAcct = readAccountId(req);
      const rt =
        !reqAcct || reqAcct === CONSOLIDATED_ACCOUNT_ID
          ? accountManager.getRuntime()
          : accountManager.getRuntime(reqAcct);
      const preview = await rt.portfolioService.previewNextRebalance();
      res.json(preview);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to build rebalance preview',
      });
    }
  });

  router.post('/portfolio/send-digest', auth.requireAuth, async (req, res) => {
    try {
      const reqAcct = readAccountId(req);
      const rt =
        !reqAcct || reqAcct === CONSOLIDATED_ACCOUNT_ID
          ? accountManager.getRuntime()
          : accountManager.getRuntime(reqAcct);
      const result = await rt.portfolioService.sendDailyDeskDigest('MANUAL');
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to send daily digest',
      });
    }
  });

  router.post('/sync', auth.requireAuth, async (req, res) => {
    try {
      const reqAcct = readAccountId(req);
      const targets =
        !reqAcct || reqAcct === CONSOLIDATED_ACCOUNT_ID
          ? accountManager.getAllRuntimes()
          : [accountManager.getRuntime(reqAcct)];

      await marketData.bootstrap(targets[0]?.portfolioService.getConfig().mode ?? 'PAPER');
      const results = [];
      for (const rt of targets) {
        const reconciled = await rt.executionService.reconcileWithExchange();
        rt.portfolioService.refreshAllSleeveIndicators();
        rt.portfolioService.recordEquitySnapshot();
        results.push({ accountId: rt.record.id, ...reconciled });
      }
      const viewScope = readViewScope(req);
      res.json({
        reconciled: results[0] ?? null,
        results,
        state: accountManager.getDashboardState(viewScope),
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Sync failed' });
    }
  });

  router.post('/risk/reset-breaker', auth.requireAuth, (req, res) => {
    try {
      const rt = accountManager.getRuntime(readAccountId(req));
      const config = rt.portfolioService.resetDrawdownBreaker();
      const viewScope = readViewScope(req);
      res.json({ config, state: accountManager.getDashboardState(viewScope) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Reset failed' });
    }
  });

  router.post('/bot/resume', auth.requireAuth, (req, res) => {
    try {
      const reqAcct = readAccountId(req);
      const targets =
        reqAcct === CONSOLIDATED_ACCOUNT_ID
          ? accountManager.getAllRuntimes()
          : [accountManager.getRuntime(reqAcct)];
      let latestConfig = targets[0]?.portfolioService.getConfig();
      for (const rt of targets) {
        rt.execRepo.setAllSleevesEnabled(true);
        latestConfig = rt.portfolioService.updateConfig({ botPaused: false });
      }
      const viewScope = readViewScope(req);
      res.json({ config: latestConfig, state: accountManager.getDashboardState(viewScope) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Resume failed' });
    }
  });

  router.post('/positions/:sleeveId/close', auth.requireAuth, async (req, res) => {
    try {
      const rt = accountManager.getRuntime(readAccountId(req));
      const pos = rt.execRepo.getPositionBySleeveId(req.params.sleeveId);
      if (!pos) {
        res.status(404).json({ error: 'No active position found for this sleeve' });
        return;
      }
      const price = marketData.getPrice(pos.symbol);
      const trade = await rt.executionService.closeSleevePosition({
        position: pos,
        exitPrice: price,
        reason: 'MANUAL_CLOSE',
        timestamp: Date.now(),
      });
      rt.portfolioService.recordEquitySnapshot();
      const viewScope = readViewScope(req);
      res.json({ trade, state: accountManager.getDashboardState(viewScope) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Close position failed' });
    }
  });

  router.patch('/positions/:sleeveId/stops', auth.requireAuth, async (req, res) => {
    const parsed = UpdatePositionStopsInputSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid SL/TP payload' });
      return;
    }
    try {
      const rt = accountManager.getRuntime(readAccountId(req));
      const position = await rt.executionService.updatePositionStops({
        sleeveId: req.params.sleeveId,
        stopLoss: parsed.data.stopLoss,
        takeProfit: parsed.data.takeProfit,
      });
      const viewScope = readViewScope(req);
      res.json({ position, state: accountManager.getDashboardState(viewScope) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to update SL/TP' });
    }
  });

  router.post('/positions/:sleeveId/partial-close', auth.requireAuth, async (req, res) => {
    const parsed = PartialCloseInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid partial close payload' });
      return;
    }
    try {
      const rt = accountManager.getRuntime(readAccountId(req));
      const result = await rt.executionService.partialCloseSleevePosition({
        sleeveId: req.params.sleeveId,
        closePct: parsed.data.closePct,
        timestamp: Date.now(),
      });
      rt.portfolioService.recordEquitySnapshot();
      const viewScope = readViewScope(req);
      res.json({ ...result, state: accountManager.getDashboardState(viewScope) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Partial close failed' });
    }
  });

  router.post('/orders/manual', auth.requireAuth, async (req, res) => {
    const parsed = ManualOrderInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid manual order payload' });
      return;
    }
    try {
      const rt = accountManager.getRuntime(readAccountId(req));
      const position = await rt.executionService.placeManualSleeveOrder({
        sleeveId: parsed.data.sleeveId,
        side: parsed.data.side,
        riskPctOverride: parsed.data.riskPctOverride,
        stopLoss: parsed.data.stopLoss,
        takeProfit: parsed.data.takeProfit,
        timestamp: Date.now(),
      });
      rt.portfolioService.recordEquitySnapshot();
      const viewScope = readViewScope(req);
      res.status(201).json({ position, state: accountManager.getDashboardState(viewScope) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Manual order failed' });
    }
  });

  router.post('/alerts/test', auth.requireAuth, async (req, res) => {
    const parsed = TestAlertInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid alert payload' });
      return;
    }
    try {
      const rt = accountManager.getRuntime(readAccountId(req));
      const result = await rt.alertService.sendTestAlert(
        rt.record.name,
        parsed.data.discordWebhookUrl
      );
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Alert test failed' });
    }
  });

  router.get('/alert-rules', (req, res) => {
    try {
      res.json({ rules: accountManager.listAlertRules(readAccountId(req)) });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Account not found' });
    }
  });

  router.post('/alert-rules', auth.requireAuth, (req, res) => {
    const parsed = CreateAlertRuleInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid alert rule payload' });
      return;
    }
    try {
      const rule = accountManager.createAlertRule(readAccountId(req), parsed.data);
      const viewScope = readViewScope(req);
      res.status(201).json({ rule, state: accountManager.getDashboardState(viewScope) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to create alert rule' });
    }
  });

  router.patch('/alert-rules/:id', auth.requireAuth, (req, res) => {
    const parsed = UpdateAlertRuleInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid alert rule update' });
      return;
    }
    try {
      const rule = accountManager.updateAlertRule(req.params.id, parsed.data);
      const viewScope = readViewScope(req);
      res.json({ rule, state: accountManager.getDashboardState(viewScope) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to update alert rule' });
    }
  });

  router.delete('/alert-rules/:id', auth.requireAuth, (req, res) => {
    try {
      const result = accountManager.deleteAlertRule(req.params.id);
      const viewScope = readViewScope(req);
      res.json({ ...result, state: accountManager.getDashboardState(viewScope) });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Alert rule not found' });
    }
  });

  router.post('/orders/:orderId/cancel', auth.requireAuth, async (req, res) => {
    try {
      const rt = accountManager.getRuntime(readAccountId(req));
      const order = await rt.executionService.cancelPendingOrder(req.params.orderId);
      const viewScope = readViewScope(req);
      res.json({ order, state: accountManager.getDashboardState(viewScope) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Cancel order failed' });
    }
  });

  router.get('/strategy-actions', (req, res) => {
    try {
      const accountId = readAccountId(req) ?? CONSOLIDATED_ACCOUNT_ID;
      const rawCategory = typeof req.query.category === 'string' ? req.query.category.trim().toUpperCase() : '';
      const rawOutcome = typeof req.query.outcome === 'string' ? req.query.outcome.trim().toUpperCase() : '';
      const symbol = typeof req.query.symbol === 'string' ? req.query.symbol.trim().toUpperCase() : undefined;
      const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 120) : undefined;
      const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 150));
      const offset = Math.max(0, Number(req.query.offset) || 0);

      const categoryParsed = rawCategory ? StrategyActionCategorySchema.safeParse(rawCategory) : null;
      if (categoryParsed && !categoryParsed.success) {
        res.status(400).json({ error: 'Invalid category filter' });
        return;
      }
      const outcomeParsed = rawOutcome ? StrategyActionOutcomeSchema.safeParse(rawOutcome) : null;
      if (outcomeParsed && !outcomeParsed.success) {
        res.status(400).json({ error: 'Invalid outcome filter' });
        return;
      }

      const data = accountManager.getStrategyActions({
        accountId,
        category: categoryParsed?.success ? categoryParsed.data : undefined,
        outcome: outcomeParsed?.success ? outcomeParsed.data : undefined,
        symbol,
        search,
        limit,
        offset,
      });
      res.json(data);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to load strategy action history',
      });
    }
  });

  router.post('/strategy-actions/scan-now', auth.requireAuth, async (req, res) => {
    try {
      const scope = readAccountId(req) ?? CONSOLIDATED_ACCOUNT_ID;
      const records = await accountManager.runStrategyScanSnapshot(scope);
      res.json({ ok: true, count: records.length, actions: records });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to run strategy scan snapshot',
      });
    }
  });

  router.post('/kill-switch', auth.requireAuth, async (req, res) => {
    try {
      const scope = readAccountId(req) ?? CONSOLIDATED_ACCOUNT_ID;
      const report = await accountManager.triggerKillSwitch(scope);
      const viewScope = readViewScope(req);
      res.json({ report, state: accountManager.getDashboardState(viewScope) });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Kill switch failed' });
    }
  });

  return router;
}
