import type Database from 'better-sqlite3';
import type {
  BacktestEquityPoint,
  Candle,
  EngineType,
  LabDataSource,
  LabDatasetCoverage,
  LabExitReason,
  LabRunConfig,
  LabRunDetail,
  LabRunMetrics,
  LabRunSourceType,
  LabRunStatus,
  LabRunSummary,
  LabSymbolStatus,
  LabTradeRecord,
  PositionSide,
  PresetName,
  Timeframe,
  TradingSymbol,
} from '../../../shared/schemas/trading';
import {
  LabRunConfigSchema,
  LabRunMetricsSchema,
  SUPPORTED_TRADING_SYMBOLS,
} from '../../../shared/schemas/trading';
import { computeLabTradeSummary, type LabTradeSummaryInput } from './labTradeSummary';

export interface LabCandle extends Candle {
  quoteVolume: number;
  source: LabDataSource;
}

export interface LabFundingRate {
  symbol: TradingSymbol;
  fundingTime: number;
  fundingRate: number;
}

export interface LabSymbolMetadata {
  symbol: TradingSymbol;
  listingTime: number | null;
  status: LabSymbolStatus;
  source: LabDataSource;
  updatedAt: number;
}

interface LabCandleRow {
  symbol: TradingSymbol;
  timeframe: Timeframe;
  open_time: number;
  close_time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  quote_volume: number;
  source: LabDataSource;
}

interface LabFundingRow {
  symbol: TradingSymbol;
  funding_time: number;
  funding_rate: number;
}

interface LabRunRow {
  id: string;
  name: string;
  strategy_id: string | null;
  source_type: LabRunSourceType;
  preset: PresetName | null;
  timeframe: Timeframe;
  status: LabRunStatus;
  config_json: string;
  strategy_spec_json: string | null;
  metrics_json: string | null;
  equity_curve_json: string | null;
  error_text: string | null;
  promoted_strategy_id: string | null;
  deployed_account_id: string | null;
  deployed_at: number | null;
  created_at: number;
  completed_at: number | null;
}

interface LabTradeRow {
  id: string;
  run_id: string;
  symbol: TradingSymbol;
  engine: EngineType;
  side: PositionSide;
  qty: number;
  entry_price: number;
  exit_price: number;
  entry_time: number;
  exit_time: number;
  stop_loss: number;
  exit_reason: LabExitReason;
  unit_index: number;
  gross_pnl: number;
  fees_usdt: number;
  funding_usdt: number;
  net_pnl: number;
  pnl_pct_equity: number;
  r_multiple: number;
}

interface CoverageCandleRow {
  symbol: TradingSymbol;
  timeframe: Timeframe;
  bar_count: number;
  min_open_time: number | null;
  max_open_time: number | null;
  sources_csv: string | null;
}

interface CoverageFundingRow {
  symbol: TradingSymbol;
  funding_count: number;
  min_funding_time: number | null;
  max_funding_time: number | null;
}

function mapCandleRow(row: LabCandleRow): LabCandle {
  return {
    symbol: row.symbol,
    timeframe: row.timeframe,
    openTime: row.open_time,
    closeTime: row.close_time,
    open: row.open,
    high: row.high,
    low: row.low,
    close: row.close,
    volume: row.volume,
    confirmed: true,
    quoteVolume: row.quote_volume,
    source: row.source,
  };
}

function mapTradeRow(row: LabTradeRow): LabTradeRecord {
  return {
    id: row.id,
    runId: row.run_id,
    symbol: row.symbol,
    engine: row.engine,
    side: row.side,
    qty: row.qty,
    entryPrice: row.entry_price,
    exitPrice: row.exit_price,
    entryTime: row.entry_time,
    exitTime: row.exit_time,
    stopLoss: row.stop_loss,
    exitReason: row.exit_reason,
    unitIndex: row.unit_index,
    grossPnl: row.gross_pnl,
    feesUsdt: row.fees_usdt,
    fundingUsdt: row.funding_usdt,
    netPnl: row.net_pnl,
    pnlPctEquity: row.pnl_pct_equity,
    rMultiple: row.r_multiple,
  };
}

function parseJsonSafe<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function mapRunSummary(row: LabRunRow): LabRunSummary {
  const rawConfig = parseJsonSafe<unknown>(row.config_json);
  const parsedConfig = LabRunConfigSchema.safeParse(rawConfig ?? {});
  const config: LabRunConfig = parsedConfig.success
    ? parsedConfig.data
    : LabRunConfigSchema.parse({ name: row.name, timeframe: row.timeframe });

  const rawMetrics = parseJsonSafe<unknown>(row.metrics_json);
  const parsedMetrics = rawMetrics ? LabRunMetricsSchema.safeParse(rawMetrics) : null;

  return {
    id: row.id,
    name: row.name,
    strategyId: row.strategy_id,
    sourceType: row.source_type,
    preset: row.preset,
    timeframe: row.timeframe,
    status: row.status,
    config,
    metrics: parsedMetrics?.success ? parsedMetrics.data : null,
    errorText: row.error_text,
    promotedStrategyId: row.promoted_strategy_id,
    deployedAccountId: row.deployed_account_id,
    deployedAt: row.deployed_at,
    createdAt: row.created_at,
    completedAt: row.completed_at,
  };
}

/**
 * Isolated SQLite repository for Strategy Lab.
 * Strictly reads/writes ONLY `lab_candles`, `lab_funding_rates`, `lab_runs`, and `lab_trades`.
 * Never accesses or mutates live trading tables.
 */
export class LabRepository {
  constructor(private readonly db: Database.Database) {}

  public upsertCandles(candles: readonly LabCandle[]): number {
    if (candles.length === 0) return 0;
    const stmt = this.db.prepare(`
      INSERT INTO lab_candles (
        symbol, timeframe, open_time, close_time, open, high, low, close, volume, quote_volume, source
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(symbol, timeframe, open_time) DO UPDATE SET
        close_time = excluded.close_time,
        open = excluded.open,
        high = excluded.high,
        low = excluded.low,
        close = excluded.close,
        volume = excluded.volume,
        quote_volume = excluded.quote_volume,
        source = excluded.source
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
          c.quoteVolume,
          c.source
        );
      }
    });
    tx();
    return candles.length;
  }

  public getCandles(
    symbol: TradingSymbol,
    timeframe: Timeframe,
    startTs?: number | null,
    endTs?: number | null
  ): LabCandle[] {
    const clauses: string[] = ['symbol = ?', 'timeframe = ?'];
    const params: Array<string | number> = [symbol, timeframe];
    if (startTs !== undefined && startTs !== null) {
      clauses.push('open_time >= ?');
      params.push(startTs);
    }
    if (endTs !== undefined && endTs !== null) {
      clauses.push('open_time <= ?');
      params.push(endTs);
    }

    const rows = this.db
      .prepare(
        `SELECT symbol, timeframe, open_time, close_time, open, high, low, close, volume, quote_volume, source
         FROM lab_candles
         WHERE ${clauses.join(' AND ')}
         ORDER BY open_time ASC`
      )
      .all(...params) as LabCandleRow[];

    return rows.map(mapCandleRow);
  }

  public getWarmupCandlesBefore(
    symbol: TradingSymbol,
    timeframe: Timeframe,
    beforeOpenTime: number,
    limit: number
  ): LabCandle[] {
    if (limit <= 0) return [];
    const rows = this.db
      .prepare(
        `SELECT symbol, timeframe, open_time, close_time, open, high, low, close, volume, quote_volume, source
         FROM (
           SELECT symbol, timeframe, open_time, close_time, open, high, low, close, volume, quote_volume, source
           FROM lab_candles
           WHERE symbol = ? AND timeframe = ? AND open_time < ?
           ORDER BY open_time DESC
           LIMIT ?
         )
         ORDER BY open_time ASC`
      )
      .all(symbol, timeframe, beforeOpenTime, limit) as LabCandleRow[];

    return rows.map(mapCandleRow);
  }

  public getCandleTimeBounds(
    symbol: TradingSymbol,
    timeframe: Timeframe
  ): { count: number; minOpenTime: number | null; maxOpenTime: number | null } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count, MIN(open_time) AS min_open_time, MAX(open_time) AS max_open_time
         FROM lab_candles
         WHERE symbol = ? AND timeframe = ?`
      )
      .get(symbol, timeframe) as {
      count: number;
      min_open_time: number | null;
      max_open_time: number | null;
    };

    return {
      count: row?.count ?? 0,
      minOpenTime: row?.min_open_time ?? null,
      maxOpenTime: row?.max_open_time ?? null,
    };
  }

  public upsertFundingRates(rates: readonly LabFundingRate[]): number {
    if (rates.length === 0) return 0;
    const stmt = this.db.prepare(`
      INSERT INTO lab_funding_rates (symbol, funding_time, funding_rate)
      VALUES (?, ?, ?)
      ON CONFLICT(symbol, funding_time) DO UPDATE SET
        funding_rate = excluded.funding_rate
    `);

    const tx = this.db.transaction(() => {
      for (const r of rates) {
        stmt.run(r.symbol, r.fundingTime, r.fundingRate);
      }
    });
    tx();
    return rates.length;
  }

  public getFundingRates(
    symbol: TradingSymbol,
    startTs?: number | null,
    endTs?: number | null
  ): LabFundingRate[] {
    const clauses: string[] = ['symbol = ?'];
    const params: Array<string | number> = [symbol];
    if (startTs !== undefined && startTs !== null) {
      clauses.push('funding_time >= ?');
      params.push(startTs);
    }
    if (endTs !== undefined && endTs !== null) {
      clauses.push('funding_time <= ?');
      params.push(endTs);
    }

    const rows = this.db
      .prepare(
        `SELECT symbol, funding_time, funding_rate
         FROM lab_funding_rates
         WHERE ${clauses.join(' AND ')}
         ORDER BY funding_time ASC`
      )
      .all(...params) as LabFundingRow[];

    return rows.map((row) => ({
      symbol: row.symbol,
      fundingTime: row.funding_time,
      fundingRate: row.funding_rate,
    }));
  }

  public getDatasetCoverage(): LabDatasetCoverage[] {
    const candleRows = this.db
      .prepare(
        `SELECT
           symbol,
           timeframe,
           COUNT(*) AS bar_count,
           MIN(open_time) AS min_open_time,
           MAX(open_time) AS max_open_time,
           GROUP_CONCAT(DISTINCT source) AS sources_csv
         FROM lab_candles
         GROUP BY symbol, timeframe
         ORDER BY symbol ASC, timeframe ASC`
      )
      .all() as CoverageCandleRow[];

    const fundingRows = this.db
      .prepare(
        `SELECT
           symbol,
           COUNT(*) AS funding_count,
           MIN(funding_time) AS min_funding_time,
           MAX(funding_time) AS max_funding_time
         FROM lab_funding_rates
         GROUP BY symbol`
      )
      .all() as CoverageFundingRow[];

    const fundingMap = new Map<TradingSymbol, CoverageFundingRow>();
    for (const f of fundingRows) {
      fundingMap.set(f.symbol, f);
    }

    const metaMap = this.getSymbolMetadataMap();

    const symbolOrder = new Map<string, number>(
      SUPPORTED_TRADING_SYMBOLS.map((s, idx) => [s, idx])
    );

    const coverage: LabDatasetCoverage[] = candleRows.map((row) => {
      const f = fundingMap.get(row.symbol);
      const meta = metaMap.get(row.symbol);
      const sources = (row.sources_csv ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter((s): s is LabDataSource => s === 'BYBIT_PUBLIC' || s === 'CSV_IMPORT');
      const inferredStatus: LabSymbolStatus =
        meta?.status ?? (sources.includes('CSV_IMPORT') && !sources.includes('BYBIT_PUBLIC') ? 'IMPORTED' : 'ACTIVE');
      return {
        symbol: row.symbol,
        timeframe: row.timeframe,
        barCount: row.bar_count,
        minOpenTime: row.min_open_time,
        maxOpenTime: row.max_open_time,
        sources,
        fundingCount: f?.funding_count ?? 0,
        fundingMinTime: f?.min_funding_time ?? null,
        fundingMaxTime: f?.max_funding_time ?? null,
        status: inferredStatus,
        listingTime: meta?.listingTime ?? null,
      };
    });

    coverage.sort((a, b) => {
      const orderA = symbolOrder.get(a.symbol) ?? 999;
      const orderB = symbolOrder.get(b.symbol) ?? 999;
      if (orderA !== orderB) return orderA - orderB;
      const symCmp = a.symbol.localeCompare(b.symbol);
      if (symCmp !== 0) return symCmp;
      return a.timeframe.localeCompare(b.timeframe);
    });

    return coverage;
  }

  public upsertSymbolMetadataBatch(entries: readonly LabSymbolMetadata[]): number {
    if (entries.length === 0) return 0;
    const stmt = this.db.prepare(`
      INSERT INTO lab_symbol_metadata (symbol, listing_time, status, source, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(symbol) DO UPDATE SET
        listing_time = COALESCE(excluded.listing_time, lab_symbol_metadata.listing_time),
        status = excluded.status,
        source = excluded.source,
        updated_at = excluded.updated_at
    `);
    const tx = this.db.transaction(() => {
      for (const e of entries) {
        stmt.run(e.symbol, e.listingTime ?? null, e.status, e.source, e.updatedAt);
      }
    });
    tx();
    return entries.length;
  }

  public getSymbolMetadataMap(): Map<TradingSymbol, LabSymbolMetadata> {
    const map = new Map<TradingSymbol, LabSymbolMetadata>();
    try {
      const rows = this.db
        .prepare(
          `SELECT symbol, listing_time, status, source, updated_at
           FROM lab_symbol_metadata`
        )
        .all() as Array<{
        symbol: TradingSymbol;
        listing_time: number | null;
        status: LabSymbolStatus;
        source: LabDataSource;
        updated_at: number;
      }>;
      for (const r of rows) {
        map.set(r.symbol, {
          symbol: r.symbol,
          listingTime: r.listing_time,
          status: r.status,
          source: r.source,
          updatedAt: r.updated_at,
        });
      }
    } catch {
      // Safe fallback if table not yet migrated in isolated unit test DBs
    }
    return map;
  }

  public listAllSyncedSymbols(timeframe?: Timeframe, limit: number = 1500): TradingSymbol[] {
    const rows = timeframe
      ? (this.db
          .prepare(
            `SELECT DISTINCT symbol
             FROM lab_candles
             WHERE timeframe = ?
             ORDER BY symbol ASC
             LIMIT ?`
          )
          .all(timeframe, limit) as Array<{ symbol: TradingSymbol }>)
      : (this.db
          .prepare(
            `SELECT DISTINCT symbol
             FROM lab_candles
             ORDER BY symbol ASC
             LIMIT ?`
          )
          .all(limit) as Array<{ symbol: TradingSymbol }>);

    const symbolOrder = new Map<string, number>(
      SUPPORTED_TRADING_SYMBOLS.map((s, idx) => [s, idx])
    );
    return rows
      .map((r) => r.symbol)
      .sort((a, b) => {
        const orderA = symbolOrder.get(a) ?? 999;
        const orderB = symbolOrder.get(b) ?? 999;
        if (orderA !== orderB) return orderA - orderB;
        return a.localeCompare(b);
      });
  }

  public createRun(input: {
    id: string;
    name: string;
    strategyId: string | null;
    sourceType: LabRunSourceType;
    preset: PresetName | null;
    timeframe: Timeframe;
    config: LabRunConfig;
    createdAt?: number;
  }): LabRunSummary {
    const createdAt = input.createdAt ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO lab_runs (
          id, name, strategy_id, source_type, preset, timeframe, status,
          config_json, strategy_spec_json, metrics_json, equity_curve_json,
          error_text, promoted_strategy_id, deployed_account_id, deployed_at,
          created_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'RUNNING', ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, NULL)`
      )
      .run(
        input.id,
        input.name,
        input.strategyId,
        input.sourceType,
        input.preset,
        input.timeframe,
        JSON.stringify(input.config),
        createdAt
      );

    return this.getRunSummary(input.id)!;
  }

  public completeRun(
    id: string,
    payload: {
      status: LabRunStatus;
      strategySpecJson: string | null;
      metrics: LabRunMetrics | null;
      equityCurve: readonly BacktestEquityPoint[];
      errorText?: string | null;
      completedAt?: number;
    }
  ): void {
    const completedAt = payload.completedAt ?? Date.now();
    this.db
      .prepare(
        `UPDATE lab_runs
         SET status = ?,
             strategy_spec_json = ?,
             metrics_json = ?,
             equity_curve_json = ?,
             error_text = ?,
             completed_at = ?
         WHERE id = ?`
      )
      .run(
        payload.status,
        payload.strategySpecJson,
        payload.metrics ? JSON.stringify(payload.metrics) : null,
        JSON.stringify(payload.equityCurve),
        payload.errorText ?? null,
        completedAt,
        id
      );
  }

  public insertTrades(trades: readonly LabTradeRecord[]): void {
    if (trades.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT INTO lab_trades (
        id, run_id, symbol, engine, side, qty, entry_price, exit_price,
        entry_time, exit_time, stop_loss, exit_reason, unit_index,
        gross_pnl, fees_usdt, funding_usdt, net_pnl, pnl_pct_equity, r_multiple
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const tx = this.db.transaction(() => {
      for (const t of trades) {
        stmt.run(
          t.id,
          t.runId,
          t.symbol,
          t.engine,
          t.side,
          t.qty,
          t.entryPrice,
          t.exitPrice,
          t.entryTime,
          t.exitTime,
          t.stopLoss,
          t.exitReason,
          t.unitIndex,
          t.grossPnl,
          t.feesUsdt,
          t.fundingUsdt,
          t.netPnl,
          t.pnlPctEquity,
          t.rMultiple
        );
      }
    });
    tx();
  }

  public listRunSummaries(limit: number = 100): LabRunSummary[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM lab_runs
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(limit) as LabRunRow[];

    return rows.map(mapRunSummary);
  }

  public getRunSummary(id: string): LabRunSummary | null {
    const row = this.db
      .prepare('SELECT * FROM lab_runs WHERE id = ?')
      .get(id) as LabRunRow | undefined;
    return row ? mapRunSummary(row) : null;
  }

  public getRunDetail(
    id: string,
    page: number = 1,
    pageSize: number = 50,
    options?: {
      includeTradeSummary?: boolean;
      symbol?: string;
      side?: PositionSide;
      exitReason?: LabExitReason;
      outcome?: 'WIN' | 'LOSS';
      sortBy?: 'EXIT_DESC' | 'EXIT_ASC' | 'PNL_DESC' | 'PNL_ASC' | 'R_DESC' | 'R_ASC';
    }
  ): LabRunDetail | null {
    const row = this.db
      .prepare('SELECT * FROM lab_runs WHERE id = ?')
      .get(id) as LabRunRow | undefined;
    if (!row) return null;

    const safePageSize = Math.max(
      1,
      Math.min(250, Math.floor(Number.isFinite(pageSize) ? pageSize : 50))
    );

    const whereClauses: string[] = ['run_id = ?'];
    const whereParams: Array<string | number> = [id];

    const symbolFilter = options?.symbol?.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    if (symbolFilter) {
      whereClauses.push('symbol LIKE ?');
      whereParams.push(`%${symbolFilter}%`);
    }
    if (options?.side === 'LONG' || options?.side === 'SHORT') {
      whereClauses.push('side = ?');
      whereParams.push(options.side);
    }
    if (options?.exitReason) {
      whereClauses.push('exit_reason = ?');
      whereParams.push(options.exitReason);
    }
    if (options?.outcome === 'WIN') {
      whereClauses.push('net_pnl > 0');
    } else if (options?.outcome === 'LOSS') {
      whereClauses.push('net_pnl < 0');
    }

    const whereSql = whereClauses.join(' AND ');

    let orderBySql = 'exit_time DESC, entry_time DESC, id DESC';
    switch (options?.sortBy) {
      case 'EXIT_ASC':
        orderBySql = 'exit_time ASC, entry_time ASC, id ASC';
        break;
      case 'PNL_DESC':
        orderBySql = 'net_pnl DESC, exit_time DESC, id DESC';
        break;
      case 'PNL_ASC':
        orderBySql = 'net_pnl ASC, exit_time DESC, id DESC';
        break;
      case 'R_DESC':
        orderBySql = 'r_multiple DESC, exit_time DESC, id DESC';
        break;
      case 'R_ASC':
        orderBySql = 'r_multiple ASC, exit_time DESC, id DESC';
        break;
      default:
        orderBySql = 'exit_time DESC, entry_time DESC, id DESC';
        break;
    }

    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS total FROM lab_trades WHERE ${whereSql}`)
      .get(...whereParams) as { total: number };
    const totalTradesCount = countRow?.total ?? 0;

    const maxPages = Math.max(1, Math.ceil(totalTradesCount / safePageSize));
    const requestedPage = Math.max(1, Math.floor(Number.isFinite(page) ? page : 1));
    const safePage = Math.min(requestedPage, maxPages);
    const offset = (safePage - 1) * safePageSize;

    const tradeRows = this.db
      .prepare(
        `SELECT * FROM lab_trades
         WHERE ${whereSql}
         ORDER BY ${orderBySql}
         LIMIT ? OFFSET ?`
      )
      .all(...whereParams, safePageSize, offset) as LabTradeRow[];

    const summary = mapRunSummary(row);
    const equityCurve = parseJsonSafe<BacktestEquityPoint[]>(row.equity_curve_json) ?? [];

    let tradeSummary = undefined;
    if (options?.includeTradeSummary !== false) {
      const statsRows = this.db
        .prepare(
          `SELECT
             symbol,
             side,
             exit_reason,
             entry_time,
             exit_time,
             gross_pnl,
             fees_usdt,
             funding_usdt,
             net_pnl,
             pnl_pct_equity,
             r_multiple
           FROM lab_trades
           WHERE run_id = ?
           ORDER BY exit_time ASC, entry_time ASC, id ASC`
        )
        .all(id) as Array<{
          symbol: TradingSymbol;
          side: PositionSide;
          exit_reason: LabExitReason;
          entry_time: number;
          exit_time: number;
          gross_pnl: number;
          fees_usdt: number;
          funding_usdt: number;
          net_pnl: number;
          pnl_pct_equity: number;
          r_multiple: number;
        }>;
      const summaryInputs: LabTradeSummaryInput[] = statsRows.map((r) => ({
        symbol: r.symbol,
        side: r.side,
        exitReason: r.exit_reason,
        entryTime: r.entry_time,
        exitTime: r.exit_time,
        grossPnl: r.gross_pnl,
        feesUsdt: r.fees_usdt,
        fundingUsdt: r.funding_usdt,
        netPnl: r.net_pnl,
        pnlPctEquity: r.pnl_pct_equity,
        rMultiple: r.r_multiple,
      }));
      tradeSummary = computeLabTradeSummary(summaryInputs);
    }

    return {
      ...summary,
      strategySpecJson: row.strategy_spec_json,
      equityCurve,
      trades: tradeRows.map(mapTradeRow),
      totalTradesCount,
      tradesPage: safePage,
      tradesPageSize: safePageSize,
      ...(tradeSummary ? { tradeSummary } : {}),
    };
  }

  public getAllTradesForRun(runId: string): LabTradeRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM lab_trades
         WHERE run_id = ?
         ORDER BY exit_time ASC, entry_time ASC`
      )
      .all(runId) as LabTradeRow[];
    return rows.map(mapTradeRow);
  }

  public markPromoted(runId: string, strategyId: string): void {
    this.db
      .prepare('UPDATE lab_runs SET promoted_strategy_id = ? WHERE id = ?')
      .run(strategyId, runId);
  }

  public markDeployed(runId: string, accountId: string, deployedAt: number = Date.now()): void {
    this.db
      .prepare('UPDATE lab_runs SET deployed_account_id = ?, deployed_at = ? WHERE id = ?')
      .run(accountId, deployedAt, runId);
  }

  public deleteRun(id: string): boolean {
    const res = this.db.prepare('DELETE FROM lab_runs WHERE id = ?').run(id);
    return res.changes > 0;
  }

  public markStaleRunningJobsFailed(): number {
    const res = this.db
      .prepare(
        `UPDATE lab_runs
         SET status = 'FAILED',
             error_text = COALESCE(error_text, 'Interrupted by server restart'),
             completed_at = COALESCE(completed_at, ?)
         WHERE status = 'RUNNING'`
      )
      .run(Date.now());
    return res.changes;
  }
}
