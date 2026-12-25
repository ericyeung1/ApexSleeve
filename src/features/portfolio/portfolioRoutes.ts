import { Router } from 'express';
import { z } from 'zod';
import {
  PositionSideSchema,
  SwitchModeInputSchema,
  SymbolSchema,
  ToggleSleeveInputSchema,
  UpdateBotConfigInputSchema,
} from '../../../shared/schemas/trading';
import type { AuthService } from '../../middleware/auth';
import type { ExecutionRepository } from '../execution/executionRepository';
import type { ExecutionService } from '../execution/executionService';
import type { MarketDataService } from '../market-data/marketDataService';
import type { PortfolioRepository } from './portfolioRepository';
import type { PortfolioService } from './portfolioService';

const PasscodeSchema = z.object({
  passcode: z.string().min(6, 'Passcode must be at least 6 characters').max(128),
});

const TradesQuerySchema = z.object({
  symbol: SymbolSchema.optional(),
  side: PositionSideSchema.optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

export function createPortfolioRoutes(deps: {
  portfolio: PortfolioService;
  execution: ExecutionService;
  execRepo: ExecutionRepository;
  portfolioRepo: PortfolioRepository;
  marketData: MarketDataService;
  auth: AuthService;
}): Router {
  const router = Router();
  const { portfolio, execution, execRepo, portfolioRepo, marketData, auth } = deps;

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
      portfolio.log('INFO', 'Auth', 'Operator passcode claimed and session started');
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
    portfolio.log('INFO', 'Auth', 'Operator authenticated for dashboard write actions');
    res.json({ token: result.token, status: auth.getStatus(`Bearer ${result.token}`) });
  });

  // Read-only state endpoints
  router.get('/state', (_req, res) => {
    res.json(portfolio.getDashboardState());
  });

  router.get('/trades', (req, res) => {
    const parsed = TradesQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid trades filter parameters' });
      return;
    }
    res.json({ trades: execRepo.getTrades(parsed.data) });
  });

  router.get('/logs', (_req, res) => {
    res.json({ logs: portfolioRepo.getRecentLogs(150) });
  });

  router.get('/orders', (_req, res) => {
    res.json({ orders: execRepo.getRecentOrders(100) });
  });

  router.get('/funding', (_req, res) => {
    res.json({
      events: execRepo.getFundingEvents(100),
      cumulativeFundingUsdt: execRepo.getCumulativeFundingUsdt(),
    });
  });

  // Protected write endpoints
  router.patch('/config', auth.requireAuth, (req, res) => {
    const parsed = UpdateBotConfigInputSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid config payload' });
      return;
    }
    try {
      const config = portfolio.updateConfig(parsed.data);
      res.json({ config, state: portfolio.getDashboardState() });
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
      const config = await portfolio.switchMode(parsed.data.mode, parsed.data.confirmationText);
      res.json({ config, state: portfolio.getDashboardState() });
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
      const sleeve = portfolio.toggleSleeve(req.params.id, parsed.data.enabled);
      res.json({ sleeve, state: portfolio.getDashboardState() });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Sleeve not found' });
    }
  });

  router.post('/rebalance', auth.requireAuth, (_req, res) => {
    const result = portfolio.rebalanceSleeves('MANUAL');
    res.json({ result, state: portfolio.getDashboardState() });
  });

  router.post('/sync', auth.requireAuth, async (_req, res) => {
    try {
      await marketData.bootstrap(portfolio.getConfig().mode);
      const reconciled = await execution.reconcileWithExchange();
      portfolio.refreshAllSleeveIndicators();
      portfolio.recordEquitySnapshot();
      res.json({ reconciled, state: portfolio.getDashboardState() });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Sync failed' });
    }
  });

  router.post('/risk/reset-breaker', auth.requireAuth, (_req, res) => {
    const config = portfolio.resetDrawdownBreaker();
    res.json({ config, state: portfolio.getDashboardState() });
  });

  router.post('/bot/resume', auth.requireAuth, (_req, res) => {
    execRepo.setAllSleevesEnabled(true);
    const config = portfolio.updateConfig({ botPaused: false });
    res.json({ config, state: portfolio.getDashboardState() });
  });

  router.post('/positions/:sleeveId/close', auth.requireAuth, async (req, res) => {
    const pos = execRepo.getPositionBySleeveId(req.params.sleeveId);
    if (!pos) {
      res.status(404).json({ error: 'No active position found for this sleeve' });
      return;
    }
    const price = marketData.getPrice(pos.symbol);
    const trade = await execution.closeSleevePosition({
      position: pos,
      exitPrice: price,
      reason: 'MANUAL_CLOSE',
      timestamp: Date.now(),
    });
    portfolio.recordEquitySnapshot();
    res.json({ trade, state: portfolio.getDashboardState() });
  });

  router.post('/orders/:orderId/cancel', auth.requireAuth, async (req, res) => {
    try {
      const order = await execution.cancelPendingOrder(req.params.orderId);
      res.json({ order, state: portfolio.getDashboardState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Cancel order failed' });
    }
  });

  router.post('/kill-switch', auth.requireAuth, async (_req, res) => {
    const report = await execution.triggerGlobalKillSwitch(() => {
      portfolio.markBotPaused();
    });
    portfolio.recordEquitySnapshot();
    res.json({ report, state: portfolio.getDashboardState() });
  });

  return router;
}
