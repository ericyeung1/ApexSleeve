import type Database from 'better-sqlite3';
import {
  MarketFeedPreferenceSchema,
  type Candle,
  type InstrumentInfo,
  type MarketFeedPreference,
  type Timeframe,
  type TradingSymbol,
} from '../../../shared/schemas/trading';

interface CandleRow {
  symbol: TradingSymbol;
  timeframe: Timeframe;
  open_time: number;
  close_time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  confirmed: number;
}

interface InstrumentRow {
  symbol: TradingSymbol;
  qty_step: number;
  min_order_qty: number;
  tick_size: number;
  max_leverage: number;
}

export const DEFAULT_BYBIT_INSTRUMENTS: Record<TradingSymbol, InstrumentInfo> = {
  BTCUSDT: { symbol: 'BTCUSDT', qtyStep: 0.001, minOrderQty: 0.001, tickSize: 0.1, maxLeverage: 100 },
  ETHUSDT: { symbol: 'ETHUSDT', qtyStep: 0.01, minOrderQty: 0.01, tickSize: 0.01, maxLeverage: 100 },
  SOLUSDT: { symbol: 'SOLUSDT', qtyStep: 0.1, minOrderQty: 0.1, tickSize: 0.01, maxLeverage: 50 },
  DOGEUSDT: { symbol: 'DOGEUSDT', qtyStep: 1, minOrderQty: 1, tickSize: 0.00001, maxLeverage: 50 },
  XRPUSDT: { symbol: 'XRPUSDT', qtyStep: 1, minOrderQty: 1, tickSize: 0.0001, maxLeverage: 50 },
  BNBUSDT: { symbol: 'BNBUSDT', qtyStep: 0.01, minOrderQty: 0.01, tickSize: 0.05, maxLeverage: 50 },
  AVAXUSDT: { symbol: 'AVAXUSDT', qtyStep: 0.1, minOrderQty: 0.1, tickSize: 0.005, maxLeverage: 50 },
  LINKUSDT: { symbol: 'LINKUSDT', qtyStep: 0.1, minOrderQty: 0.1, tickSize: 0.001, maxLeverage: 50 },
  ADAUSDT: { symbol: 'ADAUSDT', qtyStep: 1, minOrderQty: 1, tickSize: 0.0001, maxLeverage: 50 },
  SUIUSDT: { symbol: 'SUIUSDT', qtyStep: 1, minOrderQty: 1, tickSize: 0.0001, maxLeverage: 50 },
  ARBUSDT: { symbol: 'ARBUSDT', qtyStep: 1, minOrderQty: 1, tickSize: 0.0001, maxLeverage: 50 },
  OPUSDT: { symbol: 'OPUSDT', qtyStep: 0.1, minOrderQty: 0.1, tickSize: 0.0001, maxLeverage: 50 },
};

export class MarketDataRepository {
  constructor(private readonly db: Database.Database) {}

  public getPreferredMarketFeed(): MarketFeedPreference {
    try {
      const row = this.db
        .prepare('SELECT preferred_feed FROM market_data_prefs WHERE id = 1')
        .get() as { preferred_feed?: string } | undefined;
      const parsed = MarketFeedPreferenceSchema.safeParse(row?.preferred_feed);
      return parsed.success ? parsed.data : 'AUTO';
    } catch {
      return 'AUTO';
    }
  }

  public setPreferredMarketFeed(preferredFeed: MarketFeedPreference): void {
    this.db
      .prepare(
        `INSERT INTO market_data_prefs (id, preferred_feed, updated_at)
         VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           preferred_feed = excluded.preferred_feed,
           updated_at = excluded.updated_at`
      )
      .run(preferredFeed, Date.now());
  }

  public upsertInstruments(instruments: readonly InstrumentInfo[]): void {
    const stmt = this.db.prepare(`
      INSERT INTO instruments (symbol, qty_step, min_order_qty, tick_size, max_leverage, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(symbol) DO UPDATE SET
        qty_step = excluded.qty_step,
        min_order_qty = excluded.min_order_qty,
        tick_size = excluded.tick_size,
        max_leverage = excluded.max_leverage,
        updated_at = excluded.updated_at
    `);
    const now = Date.now();
    const tx = this.db.transaction(() => {
      for (const inst of instruments) {
        stmt.run(inst.symbol, inst.qtyStep, inst.minOrderQty, inst.tickSize, inst.maxLeverage, now);
      }
    });
    tx();
  }

  public getInstrument(symbol: TradingSymbol): InstrumentInfo {
    const row = this.db
      .prepare(
        'SELECT symbol, qty_step, min_order_qty, tick_size, max_leverage FROM instruments WHERE symbol = ?'
      )
      .get(symbol) as InstrumentRow | undefined;

    if (!row) {
      return (
        DEFAULT_BYBIT_INSTRUMENTS[symbol] ?? {
          symbol,
          qtyStep: 0.1,
          minOrderQty: 0.1,
          tickSize: 0.0001,
          maxLeverage: 20,
        }
      );
    }
    return {
      symbol: row.symbol,
      qtyStep: row.qty_step,
      minOrderQty: row.min_order_qty,
      tickSize: row.tick_size,
      maxLeverage: row.max_leverage,
    };
  }

  public getAllInstruments(): InstrumentInfo[] {
    const rows = this.db
      .prepare('SELECT symbol, qty_step, min_order_qty, tick_size, max_leverage FROM instruments')
      .all() as InstrumentRow[];
    if (rows.length === 0) {
      return Object.values(DEFAULT_BYBIT_INSTRUMENTS);
    }
    return rows.map((row) => ({
      symbol: row.symbol,
      qtyStep: row.qty_step,
      minOrderQty: row.min_order_qty,
      tickSize: row.tick_size,
      maxLeverage: row.max_leverage,
    }));
  }

  public upsertCandles(candles: readonly Candle[]): void {
    const stmt = this.db.prepare(`
      INSERT INTO candles (symbol, timeframe, open_time, close_time, open, high, low, close, volume, confirmed)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(symbol, timeframe, open_time) DO UPDATE SET
        close_time = excluded.close_time,
        open = excluded.open,
        high = excluded.high,
        low = excluded.low,
        close = excluded.close,
        volume = excluded.volume,
        confirmed = excluded.confirmed
    `);

    const tx = this.db.transaction(() => {
      for (const c of candles) {
        stmt.run(
          c.symbol,
          c.timeframe,
          c.openTime,
          c.closeTime,
          c.open,
          c.high,
          c.low,
          c.close,
          c.volume,
          c.confirmed ? 1 : 0
        );
      }
    });
    tx();
  }

  public getCandles(symbol: TradingSymbol, timeframe: Timeframe, limit: number = 300): Candle[] {
    const rows = this.db
      .prepare(`
        SELECT symbol, timeframe, open_time, close_time, open, high, low, close, volume, confirmed
        FROM (
          SELECT * FROM candles
          WHERE symbol = ? AND timeframe = ?
          ORDER BY open_time DESC
          LIMIT ?
        )
        ORDER BY open_time ASC
      `)
      .all(symbol, timeframe, limit) as CandleRow[];

    return rows.map((row) => ({
      symbol: row.symbol,
      timeframe: row.timeframe,
      openTime: row.open_time,
      closeTime: row.close_time,
      open: row.open,
      high: row.high,
      low: row.low,
      close: row.close,
      volume: row.volume,
      confirmed: row.confirmed === 1,
    }));
  }
}
