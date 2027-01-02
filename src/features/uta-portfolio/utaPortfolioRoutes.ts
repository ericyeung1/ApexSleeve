import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import {
  BindUtaSubaccountInputSchema,
  buildPortableUtaPortfolioExport,
  formatUtaExportFilename,
  UpdateUtaConfigPatchSchema,
  UtaSleeveIdSchema,
  UtaFlattenRequestSchema,
  UtaLabRunRequestSchema,
  type UtaLabRunDetail,
} from '../../../shared/schemas/utaPortfolioSpec';
import { escapeCsvCell, sanitizeFilename } from '../../../shared/utils/csv';
import type { AuthService } from '../../middleware/auth';
import { UtaCorruptConfigError } from './utaPortfolioRepo';
import { UtaProtectedAccountError, type UtaPortfolioService } from './utaPortfolioService';

const RUN_ID_RE = /^[a-zA-Z0-9_-]{3,80}$/;
const SYMBOL_FILTER_RE = /^[A-Z0-9]{1,24}$/;
const USDT_SYMBOL_RE = /^[A-Z0-9]{2,20}USDT$/i;

const PremFetchRequestSchema = z
  .object({
    symbols: z
      .array(z.string().trim().regex(USDT_SYMBOL_RE, 'Symbol must be a valid USDT perpetual symbol'))
      .max(25)
      .optional(),
  })
  .strict();

function safeIsoTimestamp(ts: number): string {
  return Number.isFinite(ts) ? new Date(ts).toISOString() : '';
}

function sendError(res: Response, status: number, err: unknown, fallback: string): void {
  if (status >= 500) {
    console.error('[UtaPortfolioRoutes]', fallback, err);
    res.status(status).json({ error: fallback });
    return;
  }
  res.status(status).json({ error: err instanceof Error ? err.message : fallback });
}

function resolveLabRunParam(
  req: Request,
  res: Response,
  utaService: UtaPortfolioService
): { id: string; run: UtaLabRunDetail } | null {
  const id = String(req.params.id ?? '').trim();
  if (!RUN_ID_RE.test(id)) {
    res.status(400).json({ error: 'Invalid run ID format' });
    return null;
  }
  const run = utaService.getLabRun(id);
  if (!run) {
    res.status(404).json({ error: `UTA Lab run "${id}" not found` });
    return null;
  }
  return { id, run };
}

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
      sendError(res, 500, err, 'Failed to load UTA portfolio state');
    }
  });

  router.get('/actions', (req, res) => {
    try {
      const allowedCategories = new Set([
        'SCAN',
        'ENTRY',
        'PYRAMID_ADD',
        'EXIT',
        'SKIPPED',
        'REBALANCE',
        'RISK',
        'CONFIG',
      ]);
      const allowedOutcomes = new Set([
        'EXECUTED',
        'SCANNED',
        'SKIPPED',
        'HOLD',
        'BLOCKED',
        'FAILED',
      ]);
      const allowedSleeveIds = new Set<string>(['ALL', 'PORTFOLIO', ...UtaSleeveIdSchema.options]);

      const rawCat = typeof req.query.category === 'string' ? req.query.category.trim().toUpperCase() : '';
      const rawOutcome = typeof req.query.outcome === 'string' ? req.query.outcome.trim().toUpperCase() : '';
      const sleeveId = typeof req.query.sleeveId === 'string' ? req.query.sleeveId.trim().toUpperCase() : undefined;
      const symbol = typeof req.query.symbol === 'string' ? req.query.symbol.trim().toUpperCase() : undefined;
      const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 120) : undefined;

      const rawLimitStr = typeof req.query.limit === 'string' ? req.query.limit.trim() : '';
      const parsedLimit = rawLimitStr !== '' ? Number(rawLimitStr) : undefined;
      const limit =
        parsedLimit !== undefined && Number.isFinite(parsedLimit)
          ? Math.max(0, Math.min(500, Math.floor(parsedLimit)))
          : 150;

      const rawOffsetStr = typeof req.query.offset === 'string' ? req.query.offset.trim() : '';
      const parsedOffset = rawOffsetStr !== '' ? Number(rawOffsetStr) : undefined;
      const offset =
        parsedOffset !== undefined && Number.isFinite(parsedOffset)
          ? Math.max(0, Math.min(100_000, Math.floor(parsedOffset)))
          : 0;

      if (rawCat && !allowedCategories.has(rawCat)) {
        res.status(400).json({ error: 'Invalid category filter' });
        return;
      }
      if (rawOutcome && !allowedOutcomes.has(rawOutcome)) {
        res.status(400).json({ error: 'Invalid outcome filter' });
        return;
      }
      if (sleeveId && !allowedSleeveIds.has(sleeveId)) {
        res.status(400).json({ error: 'Invalid sleeveId filter' });
        return;
      }
      if (symbol && !SYMBOL_FILTER_RE.test(symbol)) {
        res.status(400).json({ error: 'Invalid symbol filter' });
        return;
      }

      const data = utaService.getActionHistory({
        sleeveId: sleeveId && sleeveId !== 'ALL' ? sleeveId : undefined,
        category: (rawCat || undefined) as
          | 'SCAN'
          | 'ENTRY'
          | 'PYRAMID_ADD'
          | 'EXIT'
          | 'SKIPPED'
          | 'REBALANCE'
          | 'RISK'
          | 'CONFIG'
          | undefined,
        outcome: (rawOutcome || undefined) as
          | 'EXECUTED'
          | 'SCANNED'
          | 'SKIPPED'
          | 'HOLD'
          | 'BLOCKED'
          | 'FAILED'
          | undefined,
        symbol,
        search,
        limit,
        offset,
      });
      res.status(200).json(data);
    } catch (err) {
      sendError(res, 500, err, 'Failed to load UTA portfolio action history');
    }
  });

  router.get('/export', (_req, res) => {
    try {
      const portable = buildPortableUtaPortfolioExport(utaService.getState().spec);
      const filename = sanitizeFilename(formatUtaExportFilename(portable));
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.status(200).send(`${JSON.stringify(portable, null, 2)}\n`);
    } catch (err) {
      sendError(res, 500, err, 'Failed to export UTA portfolio spec');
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
      res.status(200).json(utaService.updateConfig(parsed.data));
    } catch (err) {
      if (err instanceof UtaCorruptConfigError) {
        res.status(409).json({ error: err.message, code: err.code });
        return;
      }
      sendError(res, 400, err, 'Failed to update UTA portfolio config');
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
      res.status(200).json(utaService.bindDedicatedSubaccount(parsed.data));
    } catch (err) {
      if (err instanceof UtaProtectedAccountError) {
        sendError(res, 403, err, 'Dedicated subaccount binding refused');
        return;
      }
      if (err instanceof z.ZodError) {
        res.status(400).json({
          error: 'Invalid dedicated subaccount payload',
          details: err.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`),
        });
        return;
      }
      if (
        err instanceof Error &&
        /required|invalid|must|missing|config|encryption/i.test(err.message)
      ) {
        sendError(res, 400, err, 'Dedicated subaccount configuration error');
        return;
      }
      sendError(res, 500, err, 'Failed to bind dedicated subaccount');
    }
  });

  router.delete('/subaccount', auth.requireAuth, (_req, res) => {
    try {
      res.status(200).json(utaService.unbindDedicatedSubaccount());
    } catch (err) {
      sendError(res, 400, err, 'Failed to unbind subaccount');
    }
  });

  router.post('/evaluate', auth.requireAuth, (_req, res) => {
    try {
      res.status(200).json(utaService.runPaperEvaluationSnapshot());
    } catch (err) {
      if (err instanceof UtaCorruptConfigError) {
        res.status(409).json({ error: err.message, code: err.code });
        return;
      }
      sendError(res, 400, err, 'Failed to evaluate UTA paper snapshot');
    }
  });

  router.post('/run-cycle', auth.requireAuth, async (_req, res) => {
    try {
      const outcome = await utaService.triggerManualRemoteCycle();
      res.status(200).json(outcome);
    } catch (err) {
      if (err instanceof UtaCorruptConfigError) {
        res.status(409).json({ error: err.message, code: err.code });
        return;
      }
      if (err instanceof UtaProtectedAccountError) {
        sendError(res, 403, err, 'UTA execution cycle refused');
        return;
      }
      sendError(res, 400, err, 'Failed to execute UTA remote cycle');
    }
  });

  router.post('/flatten', auth.requireAuth, async (req, res) => {
    const parsed = UtaFlattenRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid flatten request payload' });
      return;
    }
    try {
      const result = await utaService.flattenDedicatedSubaccount({
        includeSpotBtc: parsed.data.includeSpotBtc,
      });
      res.status(result.ok ? 200 : 207).json(result);
    } catch (err) {
      sendError(res, 400, err, 'Failed to flatten dedicated UTA subaccount');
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
      sendError(res, 502, err, 'Failed to fetch Bybit V5 prem_4h data');
    }
  });

  router.get('/runs', (_req, res) => {
    try {
      res.status(200).json({ runs: utaService.listLabRuns(20) });
    } catch (err) {
      sendError(res, 500, err, 'Failed to list UTA lab runs');
    }
  });

  router.get('/runs/:id', (req, res) => {
    try {
      const resolved = resolveLabRunParam(req, res, utaService);
      if (resolved) res.status(200).json(resolved.run);
    } catch (err) {
      sendError(res, 500, err, 'Failed to load UTA lab run');
    }
  });

  router.get('/runs/:id/export-spec', (req, res) => {
    try {
      const resolved = resolveLabRunParam(req, res, utaService);
      if (!resolved) return;

      let portable;
      if (resolved.run.specSnapshot) {
        portable = buildPortableUtaPortfolioExport(resolved.run.specSnapshot);
      } else {
        const toggles: Record<string, boolean> = {};
        const weights: Record<string, number> = {};
        for (const attr of resolved.run.sleeveAttribution) {
          toggles[attr.sleeveId] = attr.enabled;
          weights[attr.sleeveId] = attr.weight;
        }
        portable = buildPortableUtaPortfolioExport(utaService.getState().spec, {
          sleeveToggles: toggles,
          sleeveWeights: weights,
        });
        const warning =
          'Legacy run lacks stored specSnapshot; non-weight parameters reflect current portfolio spec.';
        console.warn(`[UtaPortfolioRoutes] Export spec warning for run ${resolved.id}: ${warning}`);
        res.setHeader('X-UTA-Export-Warning', warning);
      }

      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${sanitizeFilename(resolved.id)}.portfolio.json"`
      );
      res.status(200).send(`${JSON.stringify(portable, null, 2)}\n`);
    } catch (err) {
      sendError(res, 500, err, 'Failed to export UTA Lab run spec');
    }
  });

  const handleExportTradesCsv = (req: Request, res: Response): void => {
    try {
      const resolved = resolveLabRunParam(req, res, utaService);
      if (!resolved) return;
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
      const rows = resolved.run.trades.map((t) =>
        [
          t.id,
          t.sleeveId,
          t.symbol,
          t.side,
          t.marginMode,
          t.units,
          safeIsoTimestamp(t.entryTime),
          safeIsoTimestamp(t.exitTime),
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
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${sanitizeFilename(resolved.id)}.trades.csv"`
      );
      res.status(200).send(`${[headers.join(','), ...rows].join('\n')}\n`);
    } catch (err) {
      sendError(res, 500, err, 'Failed to export UTA Lab trades CSV');
    }
  };

  router.get('/runs/:id/export-trades.csv', handleExportTradesCsv);
  router.get('/runs/:id/trades.csv', handleExportTradesCsv);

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
      res.status(201).json(await utaService.runLabBacktest(parsed.data));
    } catch (err) {
      sendError(res, 400, err, 'UTA Lab backtest failed');
    }
  });

  return router;
}
