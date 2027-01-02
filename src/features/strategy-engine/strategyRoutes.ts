import { Router } from 'express';
import {
  buildD34St34Iso1PctExampleSpec,
  buildIdlsV2FullNeutralExampleSpec,
  buildIdlsV2FullNeutralQuarterlyExampleSpec,
  getStrategySpecJsonSchema,
  parseAndValidateStrategySpec,
  STRATEGY_SPEC_SCHEMA_VERSION,
  type StrategySpec,
} from '../../../shared/schemas/strategySpec';
import {
  SUPPORTED_TRADING_SYMBOLS,
  SymbolSchema,
  type TradingSymbol,
} from '../../../shared/schemas/trading';
import { CONSOLIDATED_ACCOUNT_ID, type AccountManager } from '../accounts/accountManager';
import type { AuthService } from '../../middleware/auth';
import type { MarketDataService } from '../market-data/marketDataService';
import { compileStrategySpec, evaluateCustomStrategySpec } from './specEngine';

function extractRawSpecPayload(body: unknown): unknown {
  if (!body || typeof body !== 'object') {
    return body;
  }
  const obj = body as Record<string, unknown>;
  if ('spec' in obj && obj.spec !== undefined) {
    return obj.spec;
  }
  if ('strategy_spec' in obj && obj.strategy_spec !== undefined) {
    return obj.strategy_spec;
  }
  if ('specJson' in obj && typeof obj.specJson === 'string') {
    return JSON.parse(obj.specJson) as unknown;
  }
  return body;
}

export function collectPhase2Notices(spec: StrategySpec): {
  supportedSymbols: TradingSymbol[];
  unsupportedSymbols: string[];
  notices: string[];
  previewNote: string | null;
} {
  const notices: string[] = [];
  let supportedSymbols: TradingSymbol[] = [];
  const unsupportedSymbols: string[] = [];
  let previewNote: string | null = null;

  if (spec.universe.symbolMode === 'FIXED') {
    for (const sym of spec.universe.symbols) {
      if (SymbolSchema.safeParse(sym).success) {
        supportedSymbols.push(sym as TradingSymbol);
      } else {
        unsupportedSymbols.push(sym);
      }
    }
    if (unsupportedSymbols.length > 0) {
      notices.push(
        `Unsupported symbols (${unsupportedSymbols.join(', ')}) are not valid USDT linear pairs and will be skipped.`
      );
    }
  } else {
    const cap = Math.max(1, spec.universe.topN ?? 10);
    const seedFromSpec = spec.universe.symbols.filter((sym) => SymbolSchema.safeParse(sym).success) as TradingSymbol[];
    supportedSymbols =
      seedFromSpec.length > 0
        ? seedFromSpec.slice(0, cap)
        : (SUPPORTED_TRADING_SYMBOLS.slice(0, Math.min(cap, SUPPORTED_TRADING_SYMBOLS.length)) as TradingSymbol[]);
    previewNote = `DYNAMIC_TOP_N (rankBy=${spec.universe.rankBy}, topN=${cap}): dry-run preview evaluates ${supportedSymbols.length} seed pairs; live & Strategy Lab scan all active/synced linear USDT perpetuals.`;
  }

  if (spec.risk.pyramiding.enabled) {
    notices.push(
      `Pyramiding combinedPlannedSlCapPct (${spec.risk.pyramiding.combinedPlannedSlCapPct ?? 'none'}%) is enforced in risk sizing; automated multi-unit scale-in entries are Phase-2.`
    );
  }

  return { supportedSymbols, unsupportedSymbols, notices, previewNote };
}

export function createStrategyRoutes(deps: {
  accountManager: AccountManager;
  marketData: MarketDataService;
  auth: AuthService;
}): Router {
  const router = Router();
  const { accountManager, marketData, auth } = deps;
  const strategyRepo = accountManager.getStrategyRepository();

  router.get('/strategies/schema', (_req, res) => {
    res.json({
      version: STRATEGY_SPEC_SCHEMA_VERSION,
      schema: getStrategySpecJsonSchema(),
    });
  });

  router.get('/strategies/example', (req, res) => {
    const template = String(req.query.template ?? '').trim().toLowerCase();
    const spec =
      template === 'idls-v2-quarterly' || template === 'idls-v2-q' || template === 'idls_v2_q'
        ? buildIdlsV2FullNeutralQuarterlyExampleSpec()
        : template === 'idls-v2' || template === 'idls_v2' || template === 'idls'
          ? buildIdlsV2FullNeutralExampleSpec()
          : buildD34St34Iso1PctExampleSpec();
    res.json({
      version: STRATEGY_SPEC_SCHEMA_VERSION,
      spec,
    });
  });

  router.get('/strategies', (_req, res) => {
    res.json({
      strategies: strategyRepo.listSummaries(),
    });
  });

  router.get('/strategies/:id', (req, res) => {
    const id = req.params.id?.trim();
    if (!id) {
      res.status(400).json({ error: 'Strategy id is required' });
      return;
    }
    const found = strategyRepo.getById(id);
    if (!found) {
      res.status(404).json({ error: `Strategy "${id}" not found` });
      return;
    }
    res.json({
      strategy: strategyRepo.toSummary(found),
      spec: found.spec,
      rawSpecJson: found.rawSpecJson,
    });
  });

  router.get('/strategies/:id/export', (req, res) => {
    const id = req.params.id?.trim();
    if (!id) {
      res.status(400).json({ error: 'Strategy id is required' });
      return;
    }
    const found = strategyRepo.getById(id);
    if (!found) {
      res.status(404).json({ error: `Strategy "${id}" not found` });
      return;
    }
    const safeFilename = id.replace(/[^a-zA-Z0-9._-]/g, '_');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${safeFilename}.strategy.json"`
    );
    res.send(found.spec ? JSON.stringify(found.spec, null, 2) : found.rawSpecJson);
  });

  router.post('/strategies/validate', auth.requireAuth, (req, res) => {
    let rawPayload: unknown;
    try {
      rawPayload = extractRawSpecPayload(req.body);
    } catch (err) {
      res.status(200).json({
        valid: false,
        errors: [
          {
            path: 'json',
            message: err instanceof Error ? err.message : 'Invalid JSON syntax',
          },
        ],
        previews: [],
      });
      return;
    }

    const validation = parseAndValidateStrategySpec(rawPayload);
    if (!validation.valid || !validation.spec) {
      res.status(200).json({
        valid: false,
        errors: validation.errors,
        previews: [],
      });
      return;
    }

    const spec = validation.spec;
    const compiled = compileStrategySpec(spec);
    const { supportedSymbols, unsupportedSymbols, notices } = collectPhase2Notices(spec);

    const symbolsToEnsure: TradingSymbol[] = [...supportedSymbols];
    if (
      SymbolSchema.safeParse(spec.universe.benchmarkSymbol).success &&
      !symbolsToEnsure.includes(spec.universe.benchmarkSymbol as TradingSymbol)
    ) {
      symbolsToEnsure.push(spec.universe.benchmarkSymbol as TradingSymbol);
    }
    if (symbolsToEnsure.length > 0) {
      marketData.ensureSymbolsLoaded(symbolsToEnsure, spec.universe.timeframe);
    }

    const benchmarkSymbol = SymbolSchema.safeParse(spec.universe.benchmarkSymbol).success
      ? (spec.universe.benchmarkSymbol as TradingSymbol)
      : 'BTCUSDT';
    const benchmarkCandles = marketData.getCandles(
      benchmarkSymbol,
      spec.universe.timeframe,
      Math.max(300, spec.universe.minHistoryBars + 40)
    );

    const previews = supportedSymbols.map((symbol) => {
      const candles = marketData.getCandles(
        symbol,
        spec.universe.timeframe,
        Math.max(300, spec.universe.minHistoryBars + 40)
      );
      const fundingSnap = marketData.getFundingSnapshot(symbol);
      const evaluation = evaluateCustomStrategySpec({
        spec: compiled,
        candles,
        benchmarkCandles,
        currentSide: null,
        lockoutDirection: null,
        fundingRate8h: fundingSnap ? fundingSnap.latestRate * 100 : null,
        sumFunding24h: fundingSnap?.sumFunding24h ?? null,
        fundingIntervalHour: fundingSnap?.fundingIntervalHour ?? null,
      });

      return {
        symbol,
        timeframe: spec.universe.timeframe,
        close: evaluation.diagnostics.close,
        rawSignal: evaluation.rawSignal,
        action: evaluation.action,
        reason: evaluation.reason,
        slPct: evaluation.slPct,
        score: evaluation.score,
        indicators: evaluation.indicators,
        diagnostics: evaluation.diagnostics,
      };
    });

    res.json({
      valid: true,
      errors: [],
      resolved: {
        id: spec.id,
        name: spec.name,
        schemaVersion: spec.schemaVersion,
        timeframe: spec.universe.timeframe,
        symbolMode: spec.universe.symbolMode,
        activeSymbols: supportedSymbols,
        unsupportedSymbols,
        maxConcurrentPositions: spec.universe.maxConcurrentPositions,
        rankBy: spec.universe.rankBy,
        sizingMode: spec.risk.sizingMode,
        slotNotionalPct: spec.risk.slotNotionalPct ?? null,
        maxHoldBars: spec.risk.maxHoldBars ?? null,
        riskPerTradePct: spec.risk.riskPerTradePct,
        maxLeverage: spec.risk.maxLeverage,
        maxGrossLeverageCap: spec.risk.maxGrossLeverageCap,
        slMode: spec.risk.slMode,
        marginMode: spec.risk.marginMode,
        isolatedMarginCapPct: spec.risk.isolatedMarginCapPct,
        spotCollateralOverlay: spec.spotCollateralOverlay ?? null,
        indicatorCount: Object.keys(spec.indicators).length,
        phase2Notices: notices,
      },
      previews,
    });
  });

  router.post('/strategies', auth.requireAuth, (req, res) => {
    let rawPayload: unknown;
    try {
      rawPayload = extractRawSpecPayload(req.body);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Invalid JSON payload',
      });
      return;
    }

    const validation = parseAndValidateStrategySpec(rawPayload);
    if (!validation.valid || !validation.spec) {
      res.status(400).json({
        error: validation.errors[0]
          ? `${validation.errors[0].path}: ${validation.errors[0].message}`
          : 'Strategy specification failed validation',
        errors: validation.errors,
      });
      return;
    }

    try {
      const created = strategyRepo.create(validation.spec);
      accountManager.logToDefault(
        'INFO',
        'StrategyEngine',
        `Uploaded custom strategy "${validation.spec.name}" (${validation.spec.id}, ${validation.spec.universe.timeframe})`
      );
      accountManager.notifyStrategiesChanged();
      res.status(201).json({
        strategy: strategyRepo.toSummary(created),
        spec: created.spec,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to save strategy';
      const status = message.includes('already exists') ? 409 : 400;
      res.status(status).json({ error: message });
    }
  });

  router.put('/strategies/:id', auth.requireAuth, (req, res) => {
    const id = req.params.id?.trim();
    if (!id) {
      res.status(400).json({ error: 'Strategy id is required' });
      return;
    }
    let rawPayload: unknown;
    try {
      rawPayload = extractRawSpecPayload(req.body);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Invalid JSON payload',
      });
      return;
    }

    const validation = parseAndValidateStrategySpec(rawPayload);
    if (!validation.valid || !validation.spec) {
      res.status(400).json({
        error: validation.errors[0]
          ? `${validation.errors[0].path}: ${validation.errors[0].message}`
          : 'Strategy specification failed validation',
        errors: validation.errors,
      });
      return;
    }

    try {
      const updated = strategyRepo.update(id, validation.spec);
      if (updated.active && updated.spec) {
        accountManager.refreshActiveCustomStrategy(updated.spec);
      }
      accountManager.logToDefault(
        'INFO',
        'StrategyEngine',
        `Updated custom strategy "${updated.name}" (${updated.id})`
      );
      accountManager.notifyStrategiesChanged();
      res.json({
        strategy: strategyRepo.toSummary(updated),
        spec: updated.spec,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to update strategy';
      const status = message.includes('not found') ? 404 : 400;
      res.status(status).json({ error: message });
    }
  });

  router.post('/strategies/:id/activate', auth.requireAuth, async (req, res) => {
    const id = req.params.id?.trim();
    if (!id) {
      res.status(400).json({ error: 'Strategy id is required' });
      return;
    }
    const accountId =
      typeof req.body?.accountId === 'string' && req.body.accountId.trim().length > 0
        ? req.body.accountId.trim()
        : typeof req.query.accountId === 'string' && req.query.accountId.trim().length > 0
          ? req.query.accountId.trim()
          : undefined;
    const executeInitialSpotRebalance =
      typeof req.body?.executeInitialSpotRebalance === 'boolean'
        ? req.body.executeInitialSpotRebalance
        : undefined;

    try {
      const result = await accountManager.activateCustomStrategy(id, accountId, {
        executeInitialSpotRebalance,
      });
      const rawViewScope =
        typeof req.query.viewAccountId === 'string' ? req.query.viewAccountId.trim() : '';
      const viewScope =
        rawViewScope === CONSOLIDATED_ACCOUNT_ID ||
        (rawViewScope.length > 0 && accountManager.hasAccount(rawViewScope))
          ? rawViewScope
          : result.accountId;
      res.json({
        ok: true,
        strategy: result.strategy,
        notices: result.notices,
        provisioning: result.provisioning,
        state: accountManager.getDashboardState(viewScope),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to activate strategy';
      const status = message.includes('not found') ? 404 : 400;
      res.status(status).json({ error: message });
    }
  });

  router.post('/strategies/:id/deactivate', auth.requireAuth, (req, res) => {
    const id = req.params.id?.trim();
    if (!id) {
      res.status(400).json({ error: 'Strategy id is required' });
      return;
    }
    const accountId =
      typeof req.body?.accountId === 'string' && req.body.accountId.trim().length > 0
        ? req.body.accountId.trim()
        : typeof req.query.accountId === 'string' && req.query.accountId.trim().length > 0
          ? req.query.accountId.trim()
          : undefined;

    try {
      const targetAccountId = accountManager.deactivateCustomStrategy(id, accountId);
      const rawViewScope =
        typeof req.query.viewAccountId === 'string' ? req.query.viewAccountId.trim() : '';
      const viewScope =
        rawViewScope === CONSOLIDATED_ACCOUNT_ID ||
        (rawViewScope.length > 0 && accountManager.hasAccount(rawViewScope))
          ? rawViewScope
          : targetAccountId;
      res.json({
        ok: true,
        state: accountManager.getDashboardState(viewScope),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to deactivate strategy';
      res.status(400).json({ error: message });
    }
  });

  router.delete('/strategies/:id', auth.requireAuth, (req, res) => {
    const id = req.params.id?.trim();
    if (!id) {
      res.status(400).json({ error: 'Strategy id is required' });
      return;
    }
    try {
      strategyRepo.delete(id);
      accountManager.logToDefault('INFO', 'StrategyEngine', `Deleted custom strategy "${id}"`);
      accountManager.notifyStrategiesChanged();
      res.json({ ok: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to delete strategy';
      const status = message.includes('not found')
        ? 404
        : message.includes('currently active')
          ? 409
          : 400;
      res.status(status).json({ error: message });
    }
  });

  return router;
}
