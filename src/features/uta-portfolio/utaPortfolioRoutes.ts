import { Router } from 'express';
import { z } from 'zod';
import {
  BindUtaSubaccountInputSchema,
  buildPortableUtaPortfolioExport,
  formatUtaExportFilename,
  UpdateUtaConfigPatchSchema,
  UtaLabRunRequestSchema,
} from '../../../shared/schemas/utaPortfolioSpec';
import type { AuthService } from '../../middleware/auth';
import type { UtaPortfolioService } from './utaPortfolioService';

function escapeCsvCell(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

const PremFetchRequestSchema = z
  .object({
    symbols: z.array(z.string().trim().min(4).max(24)).max(25).optional(),
  })
  .strict();

export interface UtaPortfolioRoutesDeps {
  utaService: UtaPortfolioService;
  auth: AuthService;
}

/**
 * Isolated Express router mounted strictly under `/api/uta-portfolio/*`.
 * Zero overlap with existing `/api/strategies/*`, `/api/lab/*`, or `/api/portfolio/*` routes.
 */
export function createUtaPortfolioRoutes({
  utaService,
  auth,
}: UtaPortfolioRoutesDeps): Router {
  const router = Router();

  router.get('/state', (_req, res) => {
    try {
      res.status(200).json(utaService.getState());
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to load UTA portfolio state',
      });
    }
  });

  router.get('/export', (_req, res) => {
    try {
      const state = utaService.getState();
      const portable = buildPortableUtaPortfolioExport(state.spec);
      const filename = formatUtaExportFilename(portable);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.status(200).send(`${JSON.stringify(portable, null, 2)}\n`);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to export UTA portfolio spec',
      });
    }
  });

  router.patch('/config', auth.requireAuth, (req, res) => {
    const parsed = UpdateUtaConfigPatchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid UTA portfolio configuration update',
        details: parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`),
      });
      return;
    }
    try {
      const state = utaService.updateConfig(parsed.data);
      res.status(200).json(state);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to update UTA portfolio config',
      });
    }
  });

  router.post('/subaccount', auth.requireAuth, (req, res) => {
    const parsed = BindUtaSubaccountInputSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid dedicated subaccount payload',
        details: parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`),
      });
      return;
    }
    try {
      const state = utaService.bindDedicatedSubaccount(parsed.data);
      res.status(200).json(state);
    } catch (err) {
      res.status(403).json({
        error: err instanceof Error ? err.message : 'Dedicated subaccount binding refused',
      });
    }
  });

  router.delete('/subaccount', auth.requireAuth, (_req, res) => {
    try {
      const state = utaService.unbindDedicatedSubaccount();
      res.status(200).json(state);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to unbind subaccount',
      });
    }
  });

  router.post('/evaluate', auth.requireAuth, (_req, res) => {
    try {
      const state = utaService.runPaperEvaluationSnapshot();
      res.status(200).json(state);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to evaluate UTA paper snapshot',
      });
    }
  });

  router.post('/prem/fetch', auth.requireAuth, async (req, res) => {
    const parsed = PremFetchRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid prem_4h fetch request' });
      return;
    }
    try {
      const result = await utaService.refreshPrem4hData(parsed.data.symbols);
      res.status(200).json({ ok: true, ...result });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed to fetch Bybit V5 prem_4h data',
      });
    }
  });

  router.get('/runs', (_req, res) => {
    try {
      res.status(200).json({ runs: utaService.listLabRuns(20) });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to list UTA lab runs',
      });
    }
  });

  router.get('/runs/:id', (req, res) => {
    const id = String(req.params.id ?? '').trim();
    if (!id || !/^[a-zA-Z0-9_-]{3,80}$/.test(id)) {
      res.status(400).json({ error: 'Invalid run ID format' });
      return;
    }
    try {
      const run = utaService.getLabRun(id);
      if (!run) {
        res.status(404).json({ error: `UTA Lab run "${id}" not found` });
        return;
      }
      res.status(200).json(run);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to load UTA lab run',
      });
    }
  });

  router.get('/runs/:id/export-spec', (req, res) => {
    const id = String(req.params.id ?? '').trim();
    if (!id || !/^[a-zA-Z0-9_-]{3,80}$/.test(id)) {
      res.status(400).json({ error: 'Invalid run ID format' });
      return;
    }
    try {
      const run = utaService.getLabRun(id);
      if (!run) {
        res.status(404).json({ error: `UTA Lab run "${id}" not found` });
        return;
      }
      const state = utaService.getState();
      const toggles: Record<string, boolean> = {};
      const weights: Record<string, number> = {};
      for (const attr of run.sleeveAttribution) {
        toggles[attr.sleeveId] = attr.enabled;
        weights[attr.sleeveId] = attr.weight;
      }
      const portable = buildPortableUtaPortfolioExport(state.spec, {
        sleeveToggles: toggles,
        sleeveWeights: weights,
      });
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${id}.portfolio.json"`);
      res.status(200).send(`${JSON.stringify(portable, null, 2)}\n`);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to export UTA Lab run spec',
      });
    }
  });

  router.get('/runs/:id/export-trades.csv', (req, res) => {
    const id = String(req.params.id ?? '').trim();
    if (!id || !/^[a-zA-Z0-9_-]{3,80}$/.test(id)) {
      res.status(400).json({ error: 'Invalid run ID format' });
      return;
    }
    try {
      const run = utaService.getLabRun(id);
      if (!run) {
        res.status(404).json({ error: `UTA Lab run "${id}" not found` });
        return;
      }
      const headers = [
        'id',
        'sleeveId',
        'symbol',
        'side',
        'marginMode',
        'units',
        'entryTimeUtc',
        'exitTimeUtc',
        'entryPrice',
        'exitPrice',
        'notionalUsdt',
        'effectiveLeverage',
        'grossPnlUsdt',
        'feesUsdt',
        'fundingUsdt',
        'netPnlUsdt',
        'exitReason',
      ];
      const rows = run.trades.map((t) =>
        [
          t.id,
          t.sleeveId,
          t.symbol,
          t.side,
          t.marginMode,
          t.units,
          new Date(t.entryTime).toISOString(),
          new Date(t.exitTime).toISOString(),
          t.entryPrice,
          t.exitPrice,
          t.notionalUsdt,
          t.effectiveLeverage,
          t.grossPnlUsdt,
          t.feesUsdt,
          t.fundingUsdt,
          t.netPnlUsdt,
          t.exitReason,
        ]
          .map(escapeCsvCell)
          .join(',')
      );
      const csv = [headers.join(','), ...rows].join('\n') + '\n';
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${id}.trades.csv"`);
      res.status(200).send(csv);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to export UTA Lab trades CSV',
      });
    }
  });

  router.post('/lab/run', auth.requireAuth, async (req, res) => {
    const parsed = UtaLabRunRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid UTA Lab run parameters',
        details: parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`),
      });
      return;
    }
    try {
      const detail = await utaService.runLabBacktest(parsed.data);
      res.status(201).json(detail);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'UTA Lab backtest failed',
      });
    }
  });

  return router;
}
