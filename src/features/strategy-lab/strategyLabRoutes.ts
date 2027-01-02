import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { Router, type Request, type Response } from 'express';
import {
  parseAndValidateStrategySpec,
  type StrategySpec,
} from '../../../shared/schemas/strategySpec';
import {
  LabBulkImportInputSchema,
  LabDeployInputSchema,
  LabExitReasonSchema,
  LabImportCsvInputSchema,
  LabParameterSweepInputSchema,
  LabPortfolioCombineInputSchema,
  LabRunConfigSchema,
  LabStressTestInputSchema,
  LabSyncDatasetsInputSchema,
  LabWalkForwardInputSchema,
  type Candle,
  type LabRunConfig,
  type TradingSymbol,
} from '../../../shared/schemas/trading';
import type { AuthService } from '../../middleware/auth';
import { CONSOLIDATED_ACCOUNT_ID, type AccountManager } from '../accounts/accountManager';
import { collectPhase2Notices } from '../strategy-engine/strategyRoutes';
import { isAccountBoundToUta } from '../uta-portfolio/utaPortfolioService';
import {
  LabDataService,
  type SyncDatasetsResult,
  type SyncProgressEvent,
} from './labDataService';
import { LabRepository, type LabFundingRate } from './labRepository';
import {
  combineLabPortfolios,
  computeLiveParityAttribution,
  runParameterSweep2D,
  runStressTestSuite,
  runWalkForwardAnalysis,
  type LabResearchDataset,
} from './labResearch';
import { runIsolatedLabBacktest } from './labRunner';

const WARMUP_BARS_BEFORE_START = 260;

interface ActiveRunState {
  runId: string;
  abortController: AbortController;
  progressPct: number;
  stage: string;
  startedAt: number;
}

interface ActiveSyncState {
  abortController: AbortController;
  progress: SyncProgressEvent | null;
  startedAt: number;
}

function escapeCsvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  let str = String(value);
  // Neutralize spreadsheet formula injection on string cells
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function sanitizeDownloadFilename(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'strategy';
}

export function createStrategyLabRoutes(deps: {
  db: Database.Database;
  accountManager: AccountManager;
  auth: AuthService;
}): Router {
  const router = Router();
  const { db, accountManager, auth } = deps;
  const repo = new LabRepository(db);
  const dataService = new LabDataService(repo);
  const strategyRepo = accountManager.getStrategyRepository();

  // Clean up any stale RUNNING records left from an unclean shutdown
  repo.markStaleRunningJobsFailed();

  let activeRun: ActiveRunState | null = null;
  let activeSync: ActiveSyncState | null = null;
  let lastSyncResult: SyncDatasetsResult | null = null;
  let lastSyncError: string | null = null;

  const getActiveRunPayload = () =>
    activeRun
      ? {
          runId: activeRun.runId,
          progressPct: activeRun.progressPct,
          stage: activeRun.stage,
          startedAt: activeRun.startedAt,
        }
      : null;

  // --------------------------------------------------------------------------
  // Datasets: Coverage, Public Bybit Sync (Selected or All Active Perps), CSV & Bulk Import
  // --------------------------------------------------------------------------
  router.get('/lab/datasets', (_req, res) => {
    res.json({
      coverage: repo.getDatasetCoverage(),
      syncing: activeSync !== null,
      syncProgress: activeSync?.progress ?? null,
      lastSyncResult,
      lastSyncError,
    });
  });

  router.post('/lab/datasets/sync/cancel', auth.requireAuth, (_req, res) => {
    if (!activeSync) {
      res.status(404).json({ error: 'No active dataset sync to cancel' });
      return;
    }
    activeSync.abortController.abort();
    res.json({ ok: true, cancelling: true });
  });

  router.post('/lab/datasets/sync', auth.requireAuth, async (req, res) => {
    if (activeSync) {
      res.status(409).json({ error: 'A Strategy Lab dataset sync is already in progress' });
      return;
    }
    const parsed = LabSyncDatasetsInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid sync parameters', details: parsed.error.flatten() });
      return;
    }

    const abortController = new AbortController();
    activeSync = {
      abortController,
      progress: null,
      startedAt: Date.now(),
    };
    lastSyncError = null;

    // Large exchange-wide syncs run asynchronously so HTTP never times out; client polls GET /lab/datasets
    if (parsed.data.syncAllActiveLinearPerps || parsed.data.symbols.length > 20) {
      void dataService
        .syncFromBybitPublic({
          ...parsed.data,
          signal: abortController.signal,
          onProgress: (ev) => {
            if (activeSync) {
              activeSync.progress = ev;
            }
          },
        })
        .then((result) => {
          lastSyncResult = result;
          lastSyncError = null;
        })
        .catch((err) => {
          lastSyncError = err instanceof Error ? err.message : 'Failed to sync Bybit public data';
        })
        .finally(() => {
          activeSync = null;
        });

      res.status(202).json({
        ok: true,
        async: true,
        syncing: true,
        coverage: repo.getDatasetCoverage(),
      });
      return;
    }

    try {
      const result = await dataService.syncFromBybitPublic({
        ...parsed.data,
        signal: abortController.signal,
        onProgress: (ev) => {
          if (activeSync) {
            activeSync.progress = ev;
          }
        },
      });
      lastSyncResult = result;
      lastSyncError = null;

      res.json({
        ok: true,
        result,
        coverage: repo.getDatasetCoverage(),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to sync Bybit public data';
      lastSyncError = message;
      res.status(502).json({ error: message });
    } finally {
      activeSync = null;
    }
  });

  router.post('/lab/datasets/import-csv', auth.requireAuth, (req, res) => {
    const parsed = LabImportCsvInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid CSV import payload', details: parsed.error.flatten() });
      return;
    }
    try {
      const result = dataService.importCsvToLab(parsed.data);
      res.json({
        ok: true,
        result,
        coverage: repo.getDatasetCoverage(),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to import CSV dataset';
      res.status(400).json({ error: message });
    }
  });

  router.post('/lab/datasets/import-bulk', auth.requireAuth, (req, res) => {
    const parsed = LabBulkImportInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid bulk import payload', details: parsed.error.flatten() });
      return;
    }
    try {
      const result = dataService.importBulkToLab(parsed.data);
      res.json({
        ok: true,
        result,
        coverage: repo.getDatasetCoverage(),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to bulk import CSV datasets';
      res.status(400).json({ error: message });
    }
  });

  // --------------------------------------------------------------------------
  // Runs: List, Launch (single-active-run lock), Cancel, Detail, Delete
  // --------------------------------------------------------------------------
  router.get('/lab/runs', (_req, res) => {
    res.json({
      runs: repo.listRunSummaries(100),
      activeRun: getActiveRunPayload(),
    });
  });

  router.post('/lab/runs', auth.requireAuth, async (req, res) => {
    if (activeRun) {
      res.status(409).json({
        error: `Another Strategy Lab backtest (${activeRun.runId}) is currently running. Cancel it or wait for completion.`,
        activeRun: getActiveRunPayload(),
      });
      return;
    }

    const parsed = LabRunConfigSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid backtest run config', details: parsed.error.flatten() });
      return;
    }

    const config: LabRunConfig = parsed.data;
    let customSpec: StrategySpec | null = null;
    let resolvedStrategyId: string | null = config.strategyId;

    if (config.sourceType === 'CUSTOM_SPEC') {
      if (config.inlineSpecJson && config.inlineSpecJson.trim().length > 0) {
        let rawObj: unknown;
        try {
          rawObj = JSON.parse(config.inlineSpecJson);
        } catch (err) {
          res.status(400).json({
            error: `Invalid inline strategy JSON: ${err instanceof Error ? err.message : 'parse error'}`,
          });
          return;
        }
        const validated = parseAndValidateStrategySpec(rawObj);
        if (!validated.valid || !validated.spec) {
          res.status(400).json({
            error: 'Custom strategy spec failed validation',
            details: validated.errors,
          });
          return;
        }
        customSpec = validated.spec;
        resolvedStrategyId = customSpec.id;
      } else if (config.strategyId) {
        const stored = strategyRepo.getById(config.strategyId);
        if (!stored) {
          res.status(404).json({ error: `Saved strategy "${config.strategyId}" not found` });
          return;
        }
        if (!stored.valid || !stored.spec) {
          res.status(400).json({
            error: `Saved strategy "${config.strategyId}" is invalid: ${stored.lastError ?? 'validation error'}`,
          });
          return;
        }
        customSpec = stored.spec;
        resolvedStrategyId = stored.id;
      } else {
        res.status(400).json({
          error: 'Select a saved strategy from the library or provide valid apexsleeve.strategy.v1 JSON',
        });
        return;
      }
    }

    // Resolve effective universe symbols (support ALL_SYNCED / DYNAMIC_EXCHANGE_WIDE without 12-coin cap)
    let resolvedSymbols: TradingSymbol[] = [...config.symbols];
    if (
      config.universeMode === 'ALL_SYNCED' ||
      config.universeMode === 'DYNAMIC_EXCHANGE_WIDE' ||
      resolvedSymbols.length === 0
    ) {
      if (
        customSpec &&
        customSpec.universe.symbolMode === 'FIXED' &&
        config.universeMode !== 'ALL_SYNCED' &&
        customSpec.universe.symbols.length > 0
      ) {
        resolvedSymbols = customSpec.universe.symbols as TradingSymbol[];
      } else {
        resolvedSymbols = repo.listAllSyncedSymbols(config.timeframe, 1500);
      }
    }

    if (resolvedSymbols.length === 0) {
      res.status(400).json({
        error: `No Strategy Lab symbols synced for timeframe ${config.timeframe}. Sync Bybit Data or Import CSV first.`,
      });
      return;
    }

    const effectiveConfig: LabRunConfig = {
      ...config,
      symbols: resolvedSymbols,
    };

    // Load isolated candles (+ warmup bars prior to startTs) and funding from lab_* tables ONLY
    const symbolsToLoad = Array.from(
      new Set<TradingSymbol>([...effectiveConfig.symbols, effectiveConfig.benchmarkSymbol])
    );
    const candlesBySymbol: Partial<Record<TradingSymbol, Candle[]>> = {};
    const fundingBySymbol: Partial<Record<TradingSymbol, LabFundingRate[]>> = {};
    const symbolMetaMap = repo.getSymbolMetadataMap();
    const listingTimeBySymbol: Partial<Record<TradingSymbol, number>> = {};
    let totalTargetBars = 0;

    for (const symbol of symbolsToLoad) {
      const mainCandles = repo.getCandles(
        symbol,
        effectiveConfig.timeframe,
        effectiveConfig.startTs,
        effectiveConfig.endTs
      );
      const warmup =
        effectiveConfig.startTs !== null
          ? repo.getWarmupCandlesBefore(
              symbol,
              effectiveConfig.timeframe,
              effectiveConfig.startTs,
              WARMUP_BARS_BEFORE_START
            )
          : [];
      const merged = [...warmup, ...mainCandles];
      candlesBySymbol[symbol] = merged;

      const meta = symbolMetaMap.get(symbol);
      if (meta?.listingTime) {
        listingTimeBySymbol[symbol] = meta.listingTime;
      }

      if (effectiveConfig.symbols.includes(symbol)) {
        totalTargetBars += mainCandles.length;
      }

      if (effectiveConfig.includeFunding) {
        fundingBySymbol[symbol] = repo.getFundingRates(
          symbol,
          warmup[0]?.openTime ?? effectiveConfig.startTs,
          effectiveConfig.endTs
        );
      }
    }

    if (totalTargetBars === 0) {
      const previewSyms =
        effectiveConfig.symbols.length <= 8
          ? effectiveConfig.symbols.join(', ')
          : `${effectiveConfig.symbols.slice(0, 6).join(', ')} + ${effectiveConfig.symbols.length - 6} more`;
      res.status(400).json({
        error: `No Strategy Lab candles found for ${previewSyms} (${effectiveConfig.timeframe}) in the selected date range. Sync Bybit Data or Import CSV first.`,
      });
      return;
    }

    const runId = `lab-${crypto.randomUUID().slice(0, 12)}`;
    const runConfigToPersist: LabRunConfig = {
      ...effectiveConfig,
      // Avoid duplicating huge raw inline JSON inside config_json; frozen spec is stored in strategy_spec_json
      inlineSpecJson: null,
      strategyId: resolvedStrategyId,
    };

    const createdRun = repo.createRun({
      id: runId,
      name: effectiveConfig.name,
      strategyId: resolvedStrategyId,
      sourceType: effectiveConfig.sourceType,
      preset: effectiveConfig.sourceType === 'PRESET' ? effectiveConfig.preset : null,
      timeframe: effectiveConfig.timeframe,
      config: runConfigToPersist,
    });

    const abortController = new AbortController();
    activeRun = {
      runId,
      abortController,
      progressPct: 1,
      stage: 'Preparing indicators',
      startedAt: Date.now(),
    };

    const executeRun = async (): Promise<void> => {
      try {
        const result = await runIsolatedLabBacktest({
          runId,
          config: runConfigToPersist,
          candlesBySymbol,
          fundingBySymbol,
          customSpec,
          listingTimeBySymbol,
          abortSignal: abortController.signal,
          onProgress: (prog) => {
            if (activeRun && activeRun.runId === runId) {
              activeRun.progressPct = prog.progressPct;
              activeRun.stage = prog.stage;
            }
          },
        });

        if (result.status === 'CANCELLED') {
          repo.completeRun(runId, {
            status: 'CANCELLED',
            strategySpecJson: result.strategySpecJson,
            metrics: null,
            equityCurve: result.equityCurve,
            errorText: 'Cancelled by operator',
          });
        } else {
          repo.insertTrades(result.trades);
          repo.completeRun(runId, {
            status: 'COMPLETED',
            strategySpecJson: result.strategySpecJson,
            metrics: result.metrics,
            equityCurve: result.equityCurve,
            errorText: null,
          });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Backtest simulation failed';
        repo.completeRun(runId, {
          status: 'FAILED',
          strategySpecJson: null,
          metrics: null,
          equityCurve: [],
          errorText: message,
        });
      } finally {
        if (activeRun && activeRun.runId === runId) {
          activeRun = null;
        }
      }
    };

    if (req.query.sync === 'true') {
      await executeRun();
      const detail = repo.getRunDetail(runId, 1, 50);
      res.status(201).json({
        ok: true,
        run: detail,
        activeRun: getActiveRunPayload(),
      });
      return;
    }

    // Launch asynchronously on next tick so POST returns promptly and UI can poll/cancel
    setImmediate(() => {
      void executeRun();
    });

    res.status(202).json({
      ok: true,
      run: createdRun,
      activeRun: getActiveRunPayload(),
    });
  });

  router.post('/lab/runs/:id/cancel', auth.requireAuth, (req, res) => {
    const id = String(req.params.id ?? '').trim();
    if (!activeRun || activeRun.runId !== id) {
      res.status(404).json({ error: 'No active backtest run matches that ID' });
      return;
    }
    activeRun.abortController.abort();
    activeRun.stage = 'Cancelling...';
    res.json({ ok: true, runId: id, cancelling: true });
  });

  router.get('/lab/runs/:id', (req, res) => {
    const id = String(req.params.id ?? '').trim();
    const rawPage = req.query.page ?? req.query.tradesPage ?? 1;
    const rawPageSize = req.query.pageSize ?? req.query.tradesPageSize ?? 50;
    const page = Number(rawPage) || 1;
    const pageSize = Number(rawPageSize) || 50;
    const includeTradeSummary = String(req.query.includeSummary ?? 'true') !== 'false';

    const symbolRaw = typeof req.query.symbol === 'string' ? req.query.symbol.trim() : undefined;
    const sideRaw = typeof req.query.side === 'string' ? req.query.side.toUpperCase() : undefined;
    const side = sideRaw === 'LONG' || sideRaw === 'SHORT' ? sideRaw : undefined;
    const exitReasonParsed =
      typeof req.query.exitReason === 'string'
        ? LabExitReasonSchema.safeParse(req.query.exitReason.toUpperCase())
        : null;
    const exitReason = exitReasonParsed?.success ? exitReasonParsed.data : undefined;
    const outcomeRaw =
      typeof req.query.outcome === 'string' ? req.query.outcome.toUpperCase() : undefined;
    const outcome = outcomeRaw === 'WIN' || outcomeRaw === 'LOSS' ? outcomeRaw : undefined;
    const sortByRaw =
      typeof req.query.sortBy === 'string' ? req.query.sortBy.toUpperCase() : undefined;
    const sortBy =
      sortByRaw === 'EXIT_DESC' ||
      sortByRaw === 'EXIT_ASC' ||
      sortByRaw === 'PNL_DESC' ||
      sortByRaw === 'PNL_ASC' ||
      sortByRaw === 'R_DESC' ||
      sortByRaw === 'R_ASC'
        ? sortByRaw
        : undefined;

    const detail = repo.getRunDetail(id, page, pageSize, {
      includeTradeSummary,
      symbol: symbolRaw,
      side,
      exitReason,
      outcome,
      sortBy,
    });
    if (!detail) {
      res.status(404).json({ error: `Strategy Lab run "${id}" not found` });
      return;
    }

    let notices: string[] = [];
    if (detail.strategySpecJson) {
      try {
        const parsed = parseAndValidateStrategySpec(JSON.parse(detail.strategySpecJson));
        if (parsed.valid && parsed.spec) {
          notices = collectPhase2Notices(parsed.spec).notices;
        }
      } catch {
        // ignore parse issues for historical detail response
      }
    }

    res.json({
      run: detail,
      notices,
      activeRun: activeRun?.runId === id ? getActiveRunPayload() : null,
    });
  });

  const handleExportTradesCsv = (req: Request, res: Response) => {
    const id = String(req.params.id ?? '').trim();
    const summary = repo.getRunSummary(id);
    if (!summary) {
      res.status(404).json({ error: `Strategy Lab run "${id}" not found` });
      return;
    }

    const trades = repo.getAllTradesForRun(id);
    const headers = [
      'id',
      'symbol',
      'engine',
      'side',
      'qty',
      'entry_price',
      'exit_price',
      'entry_time_iso',
      'exit_time_iso',
      'stop_loss',
      'exit_reason',
      'unit_index',
      'gross_pnl',
      'fees_usdt',
      'funding_usdt',
      'net_pnl',
      'pnl_pct_equity',
      'r_multiple',
    ];

    const rows = trades.map((t) =>
      [
        escapeCsvCell(t.id),
        escapeCsvCell(t.symbol),
        escapeCsvCell(t.engine),
        escapeCsvCell(t.side),
        escapeCsvCell(t.qty),
        escapeCsvCell(t.entryPrice),
        escapeCsvCell(t.exitPrice),
        escapeCsvCell(new Date(t.entryTime).toISOString()),
        escapeCsvCell(new Date(t.exitTime).toISOString()),
        escapeCsvCell(t.stopLoss),
        escapeCsvCell(t.exitReason),
        escapeCsvCell(t.unitIndex),
        escapeCsvCell(t.grossPnl),
        escapeCsvCell(t.feesUsdt),
        escapeCsvCell(t.fundingUsdt),
        escapeCsvCell(t.netPnl),
        escapeCsvCell(t.pnlPctEquity),
        escapeCsvCell(t.rMultiple),
      ].join(',')
    );

    const csv = [headers.join(','), ...rows].join('\n');
    const filename = `lab-trades-${sanitizeDownloadFilename(summary.id)}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csv);
  };

  router.get('/lab/runs/:id/trades.csv', handleExportTradesCsv);
  router.get('/lab/runs/:id/export-trades.csv', handleExportTradesCsv);

  router.get('/lab/runs/:id/export-spec', (req, res) => {
    const id = String(req.params.id ?? '').trim();
    const detail = repo.getRunDetail(id, 1, 1);
    if (!detail) {
      res.status(404).json({ error: `Strategy Lab run "${id}" not found` });
      return;
    }
    if (!detail.strategySpecJson) {
      res.status(400).json({ error: 'This run does not have a frozen strategy spec to export' });
      return;
    }

    let specId = detail.id;
    try {
      const parsed = JSON.parse(detail.strategySpecJson) as { id?: string };
      if (parsed.id) specId = parsed.id;
    } catch {
      // fallback to run id
    }

    const filename = `${sanitizeDownloadFilename(specId)}.strategy.json`;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(detail.strategySpecJson);
  });

  // --------------------------------------------------------------------------
  // Save to Strategy Library & Deploy to Account
  // --------------------------------------------------------------------------
  router.post('/lab/runs/:id/save-to-library', auth.requireAuth, (req, res) => {
    const id = String(req.params.id ?? '').trim();
    const detail = repo.getRunDetail(id, 1, 1);
    if (!detail) {
      res.status(404).json({ error: `Strategy Lab run "${id}" not found` });
      return;
    }
    if (detail.status !== 'COMPLETED' || !detail.strategySpecJson) {
      res.status(400).json({ error: 'Only completed runs with a frozen spec can be saved to the Strategy Library' });
      return;
    }

    let rawSpec: Record<string, unknown>;
    try {
      rawSpec = JSON.parse(detail.strategySpecJson) as Record<string, unknown>;
    } catch {
      res.status(500).json({ error: 'Stored strategy spec JSON is corrupted' });
      return;
    }

    const customName =
      typeof req.body?.strategyName === 'string' && req.body.strategyName.trim().length >= 2
        ? req.body.strategyName.trim().slice(0, 100)
        : undefined;
    const customId =
      typeof req.body?.strategyId === 'string' && /^[a-zA-Z0-9._-]{2,80}$/.test(req.body.strategyId.trim())
        ? req.body.strategyId.trim()
        : undefined;

    if (customName) rawSpec.name = customName;
    if (customId) rawSpec.id = customId;

    const validated = parseAndValidateStrategySpec(rawSpec);
    if (!validated.valid || !validated.spec) {
      res.status(400).json({
        error: 'Strategy spec failed validation',
        details: validated.errors,
      });
      return;
    }

    const spec = validated.spec;
    const existing = strategyRepo.getById(spec.id);
    const saved = existing ? strategyRepo.update(spec.id, spec) : strategyRepo.create(spec);
    if (existing) {
      accountManager.refreshActiveCustomStrategy(spec);
    }

    repo.markPromoted(detail.id, saved.id);
    accountManager.logToDefault(
      'INFO',
      'StrategyLab',
      `Saved Strategy Lab run "${detail.name}" (${detail.id}) to Strategy Library as "${saved.name}" (${saved.id})`
    );
    accountManager.notifyStrategiesChanged();

    const { notices } = collectPhase2Notices(spec);
    res.json({
      ok: true,
      strategy: strategyRepo.toSummary(saved),
      notices,
      run: repo.getRunSummary(detail.id),
    });
  });

  router.post('/lab/runs/:id/deploy', auth.requireAuth, async (req, res) => {
    const id = String(req.params.id ?? '').trim();
    const parsedBody = LabDeployInputSchema.safeParse(req.body ?? {});
    if (!parsedBody.success) {
      res.status(400).json({ error: 'Invalid deploy request', details: parsedBody.error.flatten() });
      return;
    }

    const { accountId, strategyName, strategyId, executeInitialSpotRebalance } = parsedBody.data;
    if (accountId === CONSOLIDATED_ACCOUNT_ID) {
      res.status(400).json({ error: 'Select a specific Bybit account before deploying a strategy' });
      return;
    }

    const detail = repo.getRunDetail(id, 1, 1);
    if (!detail) {
      res.status(404).json({ error: `Strategy Lab run "${id}" not found` });
      return;
    }
    if (detail.status !== 'COMPLETED' || !detail.strategySpecJson) {
      res.status(400).json({ error: 'Only completed Strategy Lab runs can be deployed' });
      return;
    }

    let runtime;
    try {
      runtime = accountManager.getRuntime(accountId);
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Target account not found' });
      return;
    }

    if (isAccountBoundToUta(accountId)) {
      res.status(409).json({
        error: `Account "${runtime.record.name}" is currently bound to the isolated UTA 7-Engine Portfolio. Unbind it in Multi-Sleeve Portfolios before deploying a single strategy.`,
      });
      return;
    }

    // Safety invariant: capture existing trading mode and NEVER switch it (especially never auto-switch to MAINNET)
    const preservedMode = runtime.portfolioService.getConfig().mode;

    let parsedSpecObj: Record<string, unknown>;
    try {
      parsedSpecObj = JSON.parse(detail.strategySpecJson) as Record<string, unknown>;
    } catch {
      res.status(500).json({ error: 'Stored strategy spec JSON is corrupted' });
      return;
    }

    if (strategyName) parsedSpecObj.name = strategyName;
    if (strategyId) parsedSpecObj.id = strategyId;

    const validatedSpec = parseAndValidateStrategySpec(parsedSpecObj);
    if (!validatedSpec.valid || !validatedSpec.spec) {
      res.status(400).json({
        error: 'Frozen run spec failed validation',
        details: validatedSpec.errors,
      });
      return;
    }

    const spec = validatedSpec.spec;
    let notices: string[] = collectPhase2Notices(spec).notices;
    let provisioning;

    if (detail.sourceType === 'CUSTOM_SPEC') {
      const existing = strategyRepo.getById(spec.id);
      const saved = existing ? strategyRepo.update(spec.id, spec) : strategyRepo.create(spec);
      repo.markPromoted(detail.id, saved.id);
      const activated = await accountManager.activateCustomStrategy(saved.id, accountId, {
        executeInitialSpotRebalance,
      });
      notices = activated.notices;
      provisioning = activated.provisioning;

      runtime.portfolioService.log(
        'INFO',
        'StrategyLab',
        `Deployed custom strategy "${saved.name}" (${saved.id}) from Lab run ${detail.id} to account "${runtime.record.name}" (mode preserved: ${preservedMode})`
      );
    } else {
      const targetPreset = detail.preset ?? 'D34_ST34_ISO1Pct';
      const cfg = detail.config;

      // Apply exact tested preset, symbols & risk parameters via updateConfig (schema omits mode; trading mode never changes)
      runtime.portfolioService.updateConfig({
        preset: targetPreset,
        riskProfile: 'CUSTOM',
        tradingSymbols: cfg.symbols.length > 0 ? cfg.symbols : undefined,
        riskPerTradePct: cfg.riskPerTradePct,
        maxLeverage: cfg.maxLeverage,
        maxGrossLeverageCap: cfg.maxGrossLeverageCap,
        slAtrMultiplier: cfg.slAtrMultiplier,
        slMinDistancePct: cfg.slMinDistancePct,
        slMaxDistancePct: cfg.slMaxDistancePct,
        tpRMultiple: cfg.tpRMultiple ?? 3.0,
        useTrailingAtrStop: cfg.useTrailingAtrStop,
        trailingAtrMultiplier: cfg.trailingAtrMultiplier,
        orderMode: cfg.orderMode,
        btcTimeframeOverride: cfg.timeframe,
      });

      provisioning = await runtime.portfolioService.provisionAccountForStrategy(spec, {
        executeInitialSpotRebalance,
      });

      runtime.portfolioService.log(
        'INFO',
        'StrategyLab',
        `Deployed preset ${targetPreset} from Lab run "${detail.name}" (${detail.id}) to account "${runtime.record.name}" (mode preserved: ${preservedMode}, ${cfg.symbols.length} symbols, risk=${cfg.riskPerTradePct}%, maxLev=${cfg.maxLeverage}x)`
      );
    }

    repo.markDeployed(detail.id, accountId);
    accountManager.notifyStrategiesChanged();

    res.json({
      ok: true,
      accountId,
      mode: runtime.portfolioService.getConfig().mode,
      notices,
      provisioning,
      run: repo.getRunSummary(detail.id),
      state: accountManager.getDashboardState(accountId),
    });
  });

  router.delete('/lab/runs/:id', auth.requireAuth, (req, res) => {
    const id = String(req.params.id ?? '').trim();
    if (activeRun && activeRun.runId === id) {
      res.status(409).json({ error: 'Cannot delete a running backtest. Cancel it first.' });
      return;
    }
    const deleted = repo.deleteRun(id);
    if (!deleted) {
      res.status(404).json({ error: `Strategy Lab run "${id}" not found` });
      return;
    }
    res.json({ ok: true, deletedRunId: id });
  });

  // --------------------------------------------------------------------------
  // Helper: Load isolated candles, funding, and frozen spec for a completed run
  // --------------------------------------------------------------------------
  const loadRunResearchDataset = (
    runId: string
  ): {
    detail: NonNullable<ReturnType<LabRepository['getRunDetail']>>;
    dataset: LabResearchDataset;
  } => {
    const detail = repo.getRunDetail(runId, 1, 1, { includeTradeSummary: false });
    if (!detail) {
      throw new Error(`Strategy Lab run "${runId}" not found`);
    }
    if (detail.status !== 'COMPLETED' || !detail.metrics) {
      throw new Error('Research tools require a COMPLETED Strategy Lab run');
    }

    let customSpec: StrategySpec | null = null;
    if (detail.sourceType === 'CUSTOM_SPEC' && detail.strategySpecJson) {
      const parsedSpec = parseAndValidateStrategySpec(JSON.parse(detail.strategySpecJson));
      if (parsedSpec.valid && parsedSpec.spec) {
        customSpec = parsedSpec.spec;
      }
    }

    const cfg = detail.config;
    const symbolsToLoad = Array.from(
      new Set<TradingSymbol>([...cfg.symbols, cfg.benchmarkSymbol])
    );
    const candlesBySymbol: Partial<Record<TradingSymbol, Candle[]>> = {};
    const fundingBySymbol: Partial<Record<TradingSymbol, LabFundingRate[]>> = {};
    const symbolMetaMap = repo.getSymbolMetadataMap();
    const listingTimeBySymbol: Partial<Record<TradingSymbol, number>> = {};

    for (const symbol of symbolsToLoad) {
      const mainCandles = repo.getCandles(symbol, cfg.timeframe, cfg.startTs, cfg.endTs);
      const warmup =
        cfg.startTs !== null
          ? repo.getWarmupCandlesBefore(symbol, cfg.timeframe, cfg.startTs, WARMUP_BARS_BEFORE_START)
          : [];
      candlesBySymbol[symbol] = [...warmup, ...mainCandles];
      const meta = symbolMetaMap.get(symbol);
      if (meta?.listingTime) {
        listingTimeBySymbol[symbol] = meta.listingTime;
      }
      if (cfg.includeFunding) {
        fundingBySymbol[symbol] = repo.getFundingRates(
          symbol,
          warmup[0]?.openTime ?? cfg.startTs,
          cfg.endTs
        );
      }
    }

    return {
      detail,
      dataset: {
        runId: detail.id,
        runName: detail.name,
        config: cfg,
        customSpec,
        candlesBySymbol,
        fundingBySymbol,
        listingTimeBySymbol,
      },
    };
  };

  // --------------------------------------------------------------------------
  // Live vs. Strategy Lab Parity & Drift Attribution
  // --------------------------------------------------------------------------
  router.get('/lab/parity', (req, res) => {
    const accountIdRaw =
      typeof req.query.accountId === 'string' ? req.query.accountId.trim() : '';
    const runIdRaw = typeof req.query.runId === 'string' ? req.query.runId.trim() : '';

    let targetRunId = runIdRaw;
    if (!targetRunId) {
      const latestCompleted = repo
        .listRunSummaries(50)
        .find((r) => r.status === 'COMPLETED' && r.metrics !== null);
      if (!latestCompleted) {
        res.status(404).json({
          error: 'No completed Strategy Lab runs found. Run a backtest in Strategy Lab first.',
        });
        return;
      }
      targetRunId = latestCompleted.id;
    }

    const labRun = repo.getRunDetail(targetRunId, 1, 1, { includeTradeSummary: false });
    if (!labRun || labRun.status !== 'COMPLETED') {
      res.status(404).json({ error: `Completed Strategy Lab run "${targetRunId}" not found` });
      return;
    }

    try {
      const resolvedAccountId =
        accountIdRaw && accountIdRaw !== CONSOLIDATED_ACCOUNT_ID ? accountIdRaw : undefined;
      const runtime = accountManager.getRuntime(resolvedAccountId);
      const state = accountManager.getDashboardState(runtime.record.id);
      const trades = accountManager.getTrades({ accountId: runtime.record.id, limit: 500 });
      const fundingData = accountManager.getFunding(runtime.record.id, 500);
      const labTrades = repo.getAllTradesForRun(labRun.id);

      const attribution = computeLiveParityAttribution({
        accountId: runtime.record.id,
        accountName: runtime.record.name,
        mode: state.config.mode,
        wallet: state.wallet,
        trades,
        fundingEvents: fundingData.fundingEvents,
        equityHistory: state.equityHistory,
        executionStats: state.executionStats,
        labRun,
        labTrades,
      });

      res.json(attribution);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to compute live-vs-Lab parity',
      });
    }
  });

  // --------------------------------------------------------------------------
  // Strategy Lab Research Suite: Walk-Forward, 2D Sweep, Stress Tests, Combiner
  // --------------------------------------------------------------------------
  router.post('/lab/research/walk-forward', auth.requireAuth, async (req, res) => {
    const parsed = LabWalkForwardInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid walk-forward request',
        details: parsed.error.flatten(),
      });
      return;
    }
    try {
      const { dataset } = loadRunResearchDataset(parsed.data.runId);
      const result = await runWalkForwardAnalysis(dataset, {
        folds: parsed.data.folds,
        inSampleRatio: parsed.data.inSampleRatio,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Walk-forward analysis failed',
      });
    }
  });

  router.post('/lab/research/sweep', auth.requireAuth, async (req, res) => {
    const parsed = LabParameterSweepInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid parameter sweep request',
        details: parsed.error.flatten(),
      });
      return;
    }
    if (parsed.data.paramX === parsed.data.paramY) {
      res.status(400).json({ error: 'Select two different parameters for the 2D sweep axes' });
      return;
    }
    try {
      const { dataset } = loadRunResearchDataset(parsed.data.runId);
      const result = await runParameterSweep2D(dataset, {
        paramX: parsed.data.paramX,
        valuesX: parsed.data.valuesX,
        paramY: parsed.data.paramY,
        valuesY: parsed.data.valuesY,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Parameter sweep failed',
      });
    }
  });

  router.post('/lab/research/stress-test', auth.requireAuth, async (req, res) => {
    const parsed = LabStressTestInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid stress test request',
        details: parsed.error.flatten(),
      });
      return;
    }
    try {
      const { detail, dataset } = loadRunResearchDataset(parsed.data.runId);
      const trades = repo.getAllTradesForRun(detail.id);
      const result = await runStressTestSuite(
        dataset,
        {
          metrics: {
            retPct: detail.metrics!.retPct,
            maxDdPct: detail.metrics!.maxDdPct,
            sharpe: detail.metrics!.sharpe,
          },
          trades,
        },
        {
          iterations: parsed.data.iterations,
          btcCrashPct: parsed.data.btcCrashPct,
        }
      );
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Stress test failed',
      });
    }
  });

  router.post('/lab/research/combine', auth.requireAuth, (req, res) => {
    const parsed = LabPortfolioCombineInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid portfolio combine request',
        details: parsed.error.flatten(),
      });
      return;
    }
    try {
      const components = parsed.data.items.map((item) => {
        const detail = repo.getRunDetail(item.runId, 1, 1, { includeTradeSummary: false });
        if (!detail || detail.status !== 'COMPLETED' || !detail.metrics) {
          throw new Error(`Completed Strategy Lab run "${item.runId}" not found`);
        }
        return { run: detail, weight: item.weight };
      });

      const btcCandles = repo.getCandles('BTCUSDT', '1D', null, null);
      const result = combineLabPortfolios(
        components,
        parsed.data.initialEquity,
        btcCandles.length >= 2 ? btcCandles : undefined
      );
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Portfolio combination failed',
      });
    }
  });

  return router;
}
