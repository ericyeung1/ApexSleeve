import { Router } from 'express';
import { z } from 'zod';
import { SymbolSchema, TimeframeSchema } from '../../../shared/schemas/trading';
import type { AccountManager } from '../accounts/accountManager';
import type { MarketDataService } from './marketDataService';

const ChartQuerySchema = z.object({
  timeframe: TimeframeSchema.optional(),
  accountId: z.string().trim().max(64).optional(),
});

export function createMarketDataRoutes(
  marketData: MarketDataService,
  accountManager: AccountManager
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
      res.status(400).json({ error: 'Invalid chart query parameters' });
      return;
    }

    const payload = accountManager.getChartPayload(
      symbolParsed.data,
      queryParsed.data.timeframe,
      queryParsed.data.accountId
    );
    res.json(payload);
  });

  return router;
}
