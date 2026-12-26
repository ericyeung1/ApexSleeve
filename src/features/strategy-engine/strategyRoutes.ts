import { Router } from 'express';
import {
  buildD34St34Iso1PctExampleSpec,
  getStrategySpecJsonSchema,
  parseAndValidateStrategySpec,
  STRATEGY_SPEC_SCHEMA_VERSION,
  type StrategySpec,
} from '../../../shared/schemas/strategySpec';
import {
  SUPPORTED_TRADING_SYMBOLS,
  type TradingSymbol,
} from '../../../shared/schemas/trading';
import type { AccountManager } from '../accounts/accountManager';
import type { AuthService } from '../../middleware/auth';
import type { MarketDataService } from '../market-data/marketDataService';
import { compileStrategySpec, evaluateCustomStrategySpec } from './specEngine';

const SUPPORTED_SYMBOL_SET = new Set<string>(SUPPORTED_TRADING_SYMBOLS);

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
} {
  const notices: string[] = [];
  let supportedSymbols: TradingSymbol[] = [];
  const unsupportedSymbols: string[] = [];

  if (spec.universe.symbolMode === 'FIXED') {
    for (const sym of spec.universe.symbols) {
      if (SUPPORTED_SYMBOL_SET.has(sym)) {
        supportedSymbols.push(sym as TradingSymbol);
      } else {
        unsupportedSymbols.push(sym);
      }
    }
    if (unsupportedSymbols.length > 0) {
      notices.push(
        `Unsupported symbols (${unsupportedSymbols.join(', ')}) are not in ApexSleeve's tracked market-data universe (${SUPPORTED_TRADING_SYMBOLS.length} USDT pairs) and will be skipped.`
      );
    }
  } else {
    const cap = Math.min(spec.universe.topN ?? 4, SUPPORTED_TRADING_SYMBOLS.length);
    supportedSymbols = SUPPORTED_TRADING_SYMBOLS.slice(0, cap) as TradingSymbol[];
    if ((spec.universe.topN ?? 4) > SUPPORTED_TRADING_SYMBOLS.length) {
      notices.push(
        `DYNAMIC_TOP_N requested topN=${spec.universe.topN}, running in tracked-universe fallback mode (capped to ${SUPPORTED_TRADING_SYMBOLS.length} tracked pairs).`
      );
    } else {
      notices.push(
        `DYNAMIC_TOP_N scanning runs across ApexSleeve's ${SUPPORTED_TRADING_SYMBOLS.length} tracked USDT pairs ranked by ${spec.universe.rankBy} (full exchange-wide scanner is Phase-2).`
      );
    }
  }

  if (spec.risk.marginMode === 'ISOLATED') {
    notices.push(
      `ISOLATED margin hard-cap (${spec.risk.isolatedMarginCapPct ?? 'unbounded'}% equity) is enforced in risk sizing; Bybit v5 live switchIsolated API call runs in paper/fallback mode until Phase-2.`
    );
  }

  if (spec.risk.pyramiding.enabled) {
    notices.push(
      `Pyramiding combinedPlannedSlCapPct (${spec.risk.pyramiding.combinedPlannedSlCapPct ?? 'none'}%) is enforced in risk sizing; automated multi-unit scale-in entries are Phase-2.`
    );
  }

  const usesFunding =
    spec.rules.filters.fundingCap8h !== undefined && spec.rules.filters.fundingCap8h !== null
      ? true
      : Object.values(spec.indicators).some((i) => i.type === 'FUNDING_AVG');
  if (usesFunding) {
    notices.push(
      '8h funding rate filter/indicator uses 0.0% fallback in paper/preview mode (live Bybit 8h funding rate feed integration is Phase-2).'
    );
  }

  return { supportedSymbols, unsupportedSymbols, notices };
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

  router.get('/strategies/example', (_req, res) => {
    res.json({
      version: STRATEGY_SPEC_SCHEMA_VERSION,
      spec: buildD34St34Iso1PctExampleSpec(),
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
      SUPPORTED_SYMBOL_SET.has(spec.universe.benchmarkSymbol) &&
      !symbolsToEnsure.includes(spec.universe.benchmarkSymbol as TradingSymbol)
    ) {
      symbolsToEnsure.push(spec.universe.benchmarkSymbol as TradingSymbol);
    }
    if (symbolsToEnsure.length > 0) {
      marketData.ensureSymbolsLoaded(symbolsToEnsure, spec.universe.timeframe);
    }

    const benchmarkSymbol = SUPPORTED_SYMBOL_SET.has(spec.universe.benchmarkSymbol)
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
      const evaluation = evaluateCustomStrategySpec({
        spec: compiled,
        candles,
        benchmarkCandles,
        currentSide: null,
        lockoutDirection: null,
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
        riskPerTradePct: spec.risk.riskPerTradePct,
        maxLeverage: spec.risk.maxLeverage,
        maxGrossLeverageCap: spec.risk.maxGrossLeverageCap,
        slMode: spec.risk.slMode,
        marginMode: spec.risk.marginMode,
        isolatedMarginCapPct: spec.risk.isolatedMarginCapPct,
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

  router.post('/strategies/:id/activate', auth.requireAuth, (req, res) => {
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
      const result = accountManager.activateCustomStrategy(id, accountId);
      res.json({
        ok: true,
        strategy: result.strategy,
        notices: result.notices,
        state: accountManager.getDashboardState(result.accountId),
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
      res.json({
        ok: true,
        state: accountManager.getDashboardState(targetAccountId),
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
