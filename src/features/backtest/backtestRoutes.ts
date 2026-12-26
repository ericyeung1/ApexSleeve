import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { parseAndValidateStrategySpec } from '../../../shared/schemas/strategySpec';
import {
  BacktestRequestSchema,
  OptimizeBacktestRequestSchema,
  type Candle,
  type InstrumentInfo,
  type Timeframe,
  type TradingSymbol,
} from '../../../shared/schemas/trading';
import { TRACKED_SYMBOLS, type MarketDataService } from '../market-data/marketDataService';
import { runMultiSleeveBacktest, type BacktestDataBundle } from './backtestEngine';
import { runParameterOptimization } from './backtestOptimizer';

const SAFE_RUN_ID_REGEX = /^[a-zA-Z0-9._-]{1,80}$/;

function resolveBacktestRunsDir(): string {
  const configured = process.env.BACKTEST_RUNS_DIR?.trim();
  return configured ? path.resolve(configured) : path.resolve(process.cwd(), 'data/backtest_runs');
}

function loadBacktestBundle(
  marketData: MarketDataService,
  btcTimeframeOverride: Timeframe,
  requestedSymbols?: readonly TradingSymbol[]
): BacktestDataBundle {
  const symbols =
    requestedSymbols && requestedSymbols.length > 0 ? requestedSymbols : TRACKED_SYMBOLS;
  marketData.ensureSymbolsLoaded(symbols);

  const candlesByKey: Record<string, Candle[]> = {};
  const instruments = {} as Record<TradingSymbol, InstrumentInfo>;

  for (const symbol of symbols) {
    instruments[symbol] = marketData.getInstrument(symbol);
    const tf = symbol === 'BTCUSDT' ? btcTimeframeOverride : '4H';
    const key = `${symbol}:${tf}`;
    candlesByKey[key] = marketData.getCandles(symbol, tf, 350);
  }

  return { candlesByKey, instruments };
}

export function createBacktestRoutes(deps: { marketData: MarketDataService }): Router {
  const router = Router();
  const { marketData } = deps;

  router.post('/backtest', (req, res) => {
    const parsed = BacktestRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? 'Invalid backtest parameters',
      });
      return;
    }

    const params = parsed.data;
    if (params.slMinDistancePct >= params.slMaxDistancePct) {
      res.status(400).json({ error: 'SL Clamp Min (%) must be strictly less than SL Clamp Max (%)' });
      return;
    }

    try {
      const bundle = loadBacktestBundle(marketData, params.btcTimeframeOverride, params.symbols);
      const result = runMultiSleeveBacktest(params, bundle);
      res.json({ result });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Backtest simulation failed',
      });
    }
  });

  router.post('/backtest/optimize', (req, res) => {
    const parsed = OptimizeBacktestRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? 'Invalid optimization parameters',
      });
      return;
    }

    const params = parsed.data;
    if (params.slMinDistancePct >= params.slMaxDistancePct) {
      res.status(400).json({ error: 'SL Clamp Min (%) must be strictly less than SL Clamp Max (%)' });
      return;
    }

    try {
      const bundle = loadBacktestBundle(marketData, params.btcTimeframeOverride, params.symbols);
      const result = runParameterOptimization(params, bundle);
      res.json({ result });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Parameter optimization failed',
      });
    }
  });

  router.get('/backtests/runs/:runId/strategy-spec', (req, res) => {
    const runId = req.params.runId?.trim() ?? '';
    if (!SAFE_RUN_ID_REGEX.test(runId) || runId.includes('..')) {
      res.status(400).json({ error: 'Invalid backtest runId format' });
      return;
    }

    const baseDir = resolveBacktestRunsDir();
    const specFilePath = path.resolve(baseDir, runId, 'strategy_spec.json');
    const normalizedBase = baseDir.endsWith(path.sep) ? baseDir : `${baseDir}${path.sep}`;
    if (!specFilePath.startsWith(normalizedBase)) {
      res.status(400).json({ error: 'Invalid backtest run path' });
      return;
    }

    if (!fs.existsSync(specFilePath)) {
      res.status(404).json({
        error: `No strategy_spec.json found for backtest run "${runId}"`,
      });
      return;
    }

    try {
      const stat = fs.statSync(specFilePath);
      if (stat.size > 256 * 1024) {
        res.status(413).json({ error: 'strategy_spec.json exceeds 256KB limit' });
        return;
      }
      const raw = JSON.parse(fs.readFileSync(specFilePath, 'utf8')) as unknown;
      const validation = parseAndValidateStrategySpec(raw);
      res.json({
        runId,
        valid: validation.valid,
        errors: validation.errors,
        spec: validation.spec ?? raw,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to parse strategy_spec.json',
      });
    }
  });

  return router;
}
