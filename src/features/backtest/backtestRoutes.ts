import { Router } from 'express';
import type { BacktestService } from './backtestService';

export function createBacktestRoutes(backtestService: BacktestService): Router {
  const router = Router();

  router.get('/backtests/overview', (_req, res) => {
    res.json(backtestService.getOverview());
  });

  router.get('/backtests/runs/:runId', (req, res) => {
    const detail = backtestService.getRunDetail(req.params.runId);
    if (!detail) {
      res.status(404).json({ error: 'Backtest run not found' });
      return;
    }
    res.json(detail);
  });

  router.get('/backtests/runs/:runId/equity.png', (req, res) => {
    const pngPath = backtestService.getEquityPngPath(req.params.runId);
    if (!pngPath) {
      res.status(404).json({ error: 'Equity chart not found' });
      return;
    }
    res.sendFile(pngPath);
  });

  router.get('/backtests/reports/:filename', (req, res) => {
    const report = backtestService.getReport(req.params.filename);
    if (!report) {
      res.status(404).json({ error: 'Backtest report not found' });
      return;
    }
    res.json(report);
  });

  return router;
}
