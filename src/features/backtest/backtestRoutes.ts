import { Router } from 'express';
import { env } from '../../config/env';
import type { BacktestService } from './backtestService';

export function createBacktestRoutes(backtestService: BacktestService): Router {
  const router = Router();

  router.get('/backtests/overview', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(backtestService.getOverview());
  });

  router.post('/backtests/scan', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    let syncNote: string | undefined;
    if (env.BACKTEST_SYNC_URL) {
      try {
        const resp = await fetch(env.BACKTEST_SYNC_URL, {
          method: 'POST',
          signal: AbortSignal.timeout(15000),
        });
        if (!resp.ok) {
          syncNote = `Host sync returned HTTP ${resp.status}`;
        }
      } catch (err) {
        syncNote =
          err instanceof Error
            ? `Host sync unreachable: ${err.message}`
            : 'Host sync unreachable';
      }
    }
    const overview = backtestService.getOverview();
    res.json(syncNote ? { ...overview, sync_warning: syncNote } : overview);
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
