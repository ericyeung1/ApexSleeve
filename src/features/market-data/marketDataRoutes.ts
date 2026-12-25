import { Router } from 'express';
import { z } from 'zod';
import { SymbolSchema, TimeframeSchema } from '../../../shared/schemas/trading';
import type { PortfolioService } from '../portfolio/portfolioService';
import type { MarketDataService } from './marketDataService';

const ChartQuerySchema = z.object({
  timeframe: TimeframeSchema.optional(),
});

export function createMarketDataRoutes(
  marketData: MarketDataService,
  portfolio: PortfolioService
): Router {
  const router = Router();

  router.get('/instruments', (_req, res) => {
    res.json({ instruments: marketData.getAllInstruments() });
  });

  router.get('/candles/:symbol', (req, res) => {
    const symbolParsed = SymbolSchema.safeParse(req.params.symbol);
    if (!symbolParsed.success) {
      res.status(400).json({ error: 'Invalid trading symbol' });
      return;
    }

    const queryParsed = ChartQuerySchema.safeParse(req.query);
    if (!queryParsed.success) {
      res.status(400).json({ error: 'Invalid timeframe query parameter' });
      return;
    }

    const payload = portfolio.getChartPayload(symbolParsed.data, queryParsed.data.timeframe);
    res.json(payload);
  });

  return router;
}
