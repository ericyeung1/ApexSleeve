import type Database from 'better-sqlite3';
import {
  createDefaultUtaPortfolioSpec,
  UtaPortfolioSpecSchema,
  type UtaLabRunDetail,
  type UtaLabRunSummary,
  type UtaPortfolioLogEntry,
  type UtaPortfolioPosition,
  type UtaPortfolioSpec,
} from '../../../shared/schemas/utaPortfolioSpec';

export interface Prem4hBar {
  symbol: string;
  openTime: number;
  closeTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface StoredUtaConfigRecord {
  spec: UtaPortfolioSpec;
  credentialsEnc: string | null;
  paperEquityUsdt: number;
  paperUsdtCashUsdt: number;
  paperSpotBtcQty: number;
  lastEvaluatedAt: number | null;
  lastRebalanceDateUtc: string | null;
  updatedAt: number;
}

/**
 * Completely isolated persistence repository for the Bybit UTA 7-Engine Portfolio.
 * Creates and accesses ONLY `uta_portfolio_*` tables so existing ApexSleeve tables
 * and live strategy rows are never modified or touched.
 */
export class UtaPortfolioRepository {
  constructor(private readonly db: Database.Database) {
    this.ensureSchema();
  }

  private ensureSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS uta_portfolio_configs (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        spec_json TEXT NOT NULL,
        credentials_enc TEXT,
        paper_equity_usdt REAL NOT NULL DEFAULT 10000,
        paper_usdt_cash_usdt REAL NOT NULL DEFAULT 5000,
        paper_spot_btc_qty REAL NOT NULL DEFAULT 0,
        last_evaluated_at INTEGER,
        last_rebalance_date_utc TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS uta_portfolio_prem_cache (
        symbol TEXT NOT NULL,
        open_time INTEGER NOT NULL,
        close_time INTEGER NOT NULL,
        open REAL NOT NULL,
        high REAL NOT NULL,
        low REAL NOT NULL,
        close REAL NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (symbol, open_time)
      );
      CREATE INDEX IF NOT EXISTS idx_uta_portfolio_prem_lookup
        ON uta_portfolio_prem_cache(symbol, open_time);

      CREATE TABLE IF NOT EXISTS uta_portfolio_positions (
        id TEXT PRIMARY KEY,
        sleeve_id TEXT NOT NULL,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL,
        margin_mode TEXT NOT NULL,
        units INTEGER NOT NULL DEFAULT 1,
        qty REAL NOT NULL,
        entry_price REAL NOT NULL,
        mark_price REAL NOT NULL,
        stop_loss REAL,
        take_profit REAL,
        notional_usdt REAL NOT NULL,
        margin_usdt REAL NOT NULL,
        effective_leverage REAL NOT NULL,
        unrealized_pnl_usdt REAL NOT NULL DEFAULT 0,
        cumulative_funding_usdt REAL NOT NULL DEFAULT 0,
        opened_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_uta_portfolio_positions_sleeve
        ON uta_portfolio_positions(sleeve_id, symbol);

      CREATE TABLE IF NOT EXISTS uta_portfolio_runs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        status TEXT NOT NULL,
        days INTEGER NOT NULL,
        initial_equity_usdt REAL NOT NULL,
        final_equity_usdt REAL NOT NULL,
        total_return_pct REAL NOT NULL,
        cagr_pct REAL NOT NULL,
        sharpe REAL NOT NULL,
        max_drawdown_pct REAL NOT NULL,
        total_trades INTEGER NOT NULL,
        enabled_sleeves_json TEXT NOT NULL,
        detail_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        completed_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_uta_portfolio_runs_created
        ON uta_portfolio_runs(created_at DESC);

      CREATE TABLE IF NOT EXISTS uta_portfolio_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER NOT NULL,
        level TEXT NOT NULL,
        component TEXT NOT NULL,
        message TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_uta_portfolio_logs_ts
        ON uta_portfolio_logs(id DESC);
    `);
  }

  public getOrCreateConfig(): StoredUtaConfigRecord {
    const row = this.db
      .prepare(
        `SELECT spec_json, credentials_enc, paper_equity_usdt, paper_usdt_cash_usdt,
                paper_spot_btc_qty, last_evaluated_at, last_rebalance_date_utc, updated_at
         FROM uta_portfolio_configs WHERE id = 1`
      )
      .get() as
      | {
          spec_json: string;
          credentials_enc: string | null;
          paper_equity_usdt: number;
          paper_usdt_cash_usdt: number;
          paper_spot_btc_qty: number;
          last_evaluated_at: number | null;
          last_rebalance_date_utc: string | null;
          updated_at: number;
        }
      | undefined;

    if (row) {
      const parsed = UtaPortfolioSpecSchema.safeParse(JSON.parse(row.spec_json));
      const spec = parsed.success ? parsed.data : createDefaultUtaPortfolioSpec();
      return {
        spec,
        credentialsEnc: row.credentials_enc,
        paperEquityUsdt: row.paper_equity_usdt,
        paperUsdtCashUsdt: row.paper_usdt_cash_usdt,
        paperSpotBtcQty: row.paper_spot_btc_qty,
        lastEvaluatedAt: row.last_evaluated_at,
        lastRebalanceDateUtc: row.last_rebalance_date_utc,
        updatedAt: row.updated_at,
      };
    }

    const defaultSpec = createDefaultUtaPortfolioSpec();
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO uta_portfolio_configs (
          id, spec_json, credentials_enc, paper_equity_usdt, paper_usdt_cash_usdt,
          paper_spot_btc_qty, last_evaluated_at, last_rebalance_date_utc, updated_at
        ) VALUES (1, ?, NULL, ?, ?, ?, NULL, NULL, ?)`
      )
      .run(JSON.stringify(defaultSpec), 10_000, 5_000, 0, now);

    return {
      spec: defaultSpec,
      credentialsEnc: null,
      paperEquityUsdt: 10_000,
      paperUsdtCashUsdt: 5_000,
      paperSpotBtcQty: 0,
      lastEvaluatedAt: null,
      lastRebalanceDateUtc: null,
      updatedAt: now,
    };
  }

  public saveConfig(
    spec: UtaPortfolioSpec,
    patch?: {
      credentialsEnc?: string | null;
      paperEquityUsdt?: number;
      paperUsdtCashUsdt?: number;
      paperSpotBtcQty?: number;
      lastEvaluatedAt?: number | null;
      lastRebalanceDateUtc?: string | null;
    }
  ): StoredUtaConfigRecord {
    const existing = this.getOrCreateConfig();
    const validated = UtaPortfolioSpecSchema.parse(spec);
    const now = Date.now();
    const nextCreds =
      patch && patch.credentialsEnc !== undefined ? patch.credentialsEnc : existing.credentialsEnc;
    const nextEquity = patch?.paperEquityUsdt ?? existing.paperEquityUsdt;
    const nextCash = patch?.paperUsdtCashUsdt ?? existing.paperUsdtCashUsdt;
    const nextBtc = patch?.paperSpotBtcQty ?? existing.paperSpotBtcQty;
    const nextEval =
      patch && patch.lastEvaluatedAt !== undefined
        ? patch.lastEvaluatedAt
        : existing.lastEvaluatedAt;
    const nextRebal =
      patch && patch.lastRebalanceDateUtc !== undefined
        ? patch.lastRebalanceDateUtc
        : existing.lastRebalanceDateUtc;

    this.db
      .prepare(
        `UPDATE uta_portfolio_configs
         SET spec_json = ?,
             credentials_enc = ?,
             paper_equity_usdt = ?,
             paper_usdt_cash_usdt = ?,
             paper_spot_btc_qty = ?,
             last_evaluated_at = ?,
             last_rebalance_date_utc = ?,
             updated_at = ?
         WHERE id = 1`
      )
      .run(
        JSON.stringify(validated),
        nextCreds,
        nextEquity,
        nextCash,
        nextBtc,
        nextEval,
        nextRebal,
        now
      );

    return {
      spec: validated,
      credentialsEnc: nextCreds,
      paperEquityUsdt: nextEquity,
      paperUsdtCashUsdt: nextCash,
      paperSpotBtcQty: nextBtc,
      lastEvaluatedAt: nextEval,
      lastRebalanceDateUtc: nextRebal,
      updatedAt: now,
    };
  }

  public upsertPrem4hBars(bars: readonly Prem4hBar[]): number {
    if (bars.length === 0) return 0;
    const now = Date.now();
    const stmt = this.db.prepare(`
      INSERT INTO uta_portfolio_prem_cache (
        symbol, open_time, close_time, open, high, low, close, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(symbol, open_time) DO UPDATE SET
        close_time = excluded.close_time,
        open = excluded.open,
        high = excluded.high,
        low = excluded.low,
        close = excluded.close,
        updated_at = excluded.updated_at
    `);
    const tx = this.db.transaction((items: readonly Prem4hBar[]) => {
      for (const b of items) {
        stmt.run(b.symbol, b.openTime, b.closeTime, b.open, b.high, b.low, b.close, now);
      }
    });
    tx(bars);
    return bars.length;
  }

  public getPrem4hBars(symbol: string, limit: number = 700): Prem4hBar[] {
    const rows = this.db
      .prepare(
        `SELECT symbol, open_time, close_time, open, high, low, close
         FROM uta_portfolio_prem_cache
         WHERE symbol = ?
         ORDER BY open_time DESC
         LIMIT ?`
      )
      .all(symbol, limit) as Array<{
      symbol: string;
      open_time: number;
      close_time: number;
      open: number;
      high: number;
      low: number;
      close: number;
    }>;

    return rows
      .reverse()
      .map((r) => ({
        symbol: r.symbol,
        openTime: r.open_time,
        closeTime: r.close_time,
        open: r.open,
        high: r.high,
        low: r.low,
        close: r.close,
      }));
  }

  public getPremCacheStats(): { symbols: number; bars: number } {
    const row = this.db
      .prepare(
        `SELECT COUNT(DISTINCT symbol) AS symbols, COUNT(*) AS bars FROM uta_portfolio_prem_cache`
      )
      .get() as { symbols: number; bars: number } | undefined;
    return {
      symbols: row?.symbols ?? 0,
      bars: row?.bars ?? 0,
    };
  }

  public replacePositions(positions: readonly UtaPortfolioPosition[]): void {
    const clearStmt = this.db.prepare('DELETE FROM uta_portfolio_positions');
    const insertStmt = this.db.prepare(`
      INSERT INTO uta_portfolio_positions (
        id, sleeve_id, symbol, side, margin_mode, units, qty, entry_price, mark_price,
        stop_loss, take_profit, notional_usdt, margin_usdt, effective_leverage,
        unrealized_pnl_usdt, cumulative_funding_usdt, opened_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const tx = this.db.transaction((items: readonly UtaPortfolioPosition[]) => {
      clearStmt.run();
      for (const p of items) {
        insertStmt.run(
          p.id,
          p.sleeveId,
          p.symbol,
          p.side,
          p.marginMode,
          p.units,
          p.qty,
          p.entryPrice,
          p.markPrice,
          p.stopLoss,
          p.takeProfit,
          p.notionalUsdt,
          p.marginUsdt,
          p.effectiveLeverage,
          p.unrealizedPnlUsdt,
          p.cumulativeFundingUsdt,
          p.openedAt
        );
      }
    });
    tx(positions);
  }

  public listPositions(): UtaPortfolioPosition[] {
    const rows = this.db
      .prepare(
        `SELECT id, sleeve_id, symbol, side, margin_mode, units, qty, entry_price, mark_price,
                stop_loss, take_profit, notional_usdt, margin_usdt, effective_leverage,
                unrealized_pnl_usdt, cumulative_funding_usdt, opened_at
         FROM uta_portfolio_positions
         ORDER BY opened_at DESC`
      )
      .all() as Array<{
      id: string;
      sleeve_id: UtaPortfolioPosition['sleeveId'];
      symbol: string;
      side: 'LONG' | 'SHORT';
      margin_mode: UtaPortfolioPosition['marginMode'];
      units: number;
      qty: number;
      entry_price: number;
      mark_price: number;
      stop_loss: number | null;
      take_profit: number | null;
      notional_usdt: number;
      margin_usdt: number;
      effective_leverage: number;
      unrealized_pnl_usdt: number;
      cumulative_funding_usdt: number;
      opened_at: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      sleeveId: r.sleeve_id,
      symbol: r.symbol,
      side: r.side,
      marginMode: r.margin_mode,
      units: r.units,
      qty: r.qty,
      entryPrice: r.entry_price,
      markPrice: r.mark_price,
      stopLoss: r.stop_loss,
      takeProfit: r.take_profit,
      notionalUsdt: r.notional_usdt,
      marginUsdt: r.margin_usdt,
      effectiveLeverage: r.effective_leverage,
      unrealizedPnlUsdt: r.unrealized_pnl_usdt,
      cumulativeFundingUsdt: r.cumulative_funding_usdt,
      openedAt: r.opened_at,
    }));
  }

  public saveLabRun(detail: UtaLabRunDetail): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO uta_portfolio_runs (
          id, name, status, days, initial_equity_usdt, final_equity_usdt,
          total_return_pct, cagr_pct, sharpe, max_drawdown_pct, total_trades,
          enabled_sleeves_json, detail_json, created_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        detail.id,
        detail.name,
        detail.status,
        detail.days,
        detail.initialEquityUsdt,
        detail.finalEquityUsdt,
        detail.totalReturnPct,
        detail.cagrPct,
        detail.sharpe,
        detail.maxDrawdownPct,
        detail.totalTrades,
        JSON.stringify(detail.enabledSleeves),
        JSON.stringify(detail),
        detail.createdAt,
        detail.completedAt
      );
  }

  public listLabRuns(limit: number = 20): UtaLabRunSummary[] {
    const rows = this.db
      .prepare(
        `SELECT id, name, status, days, initial_equity_usdt, final_equity_usdt,
                total_return_pct, cagr_pct, sharpe, max_drawdown_pct, total_trades,
                enabled_sleeves_json, created_at, completed_at
         FROM uta_portfolio_runs
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(limit) as Array<{
      id: string;
      name: string;
      status: 'COMPLETED' | 'FAILED';
      days: number;
      initial_equity_usdt: number;
      final_equity_usdt: number;
      total_return_pct: number;
      cagr_pct: number;
      sharpe: number;
      max_drawdown_pct: number;
      total_trades: number;
      enabled_sleeves_json: string;
      created_at: number;
      completed_at: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      status: r.status,
      days: r.days,
      initialEquityUsdt: r.initial_equity_usdt,
      finalEquityUsdt: r.final_equity_usdt,
      totalReturnPct: r.total_return_pct,
      cagrPct: r.cagr_pct,
      sharpe: r.sharpe,
      maxDrawdownPct: r.max_drawdown_pct,
      totalTrades: r.total_trades,
      enabledSleeves: JSON.parse(r.enabled_sleeves_json),
      createdAt: r.created_at,
      completedAt: r.completed_at,
    }));
  }

  public getLabRun(id: string): UtaLabRunDetail | null {
    const row = this.db
      .prepare('SELECT detail_json FROM uta_portfolio_runs WHERE id = ?')
      .get(id) as { detail_json: string } | undefined;
    if (!row) return null;
    return JSON.parse(row.detail_json) as UtaLabRunDetail;
  }

  public appendLog(
    level: UtaPortfolioLogEntry['level'],
    component: string,
    message: string
  ): UtaPortfolioLogEntry {
    const ts = Date.now();
    const res = this.db
      .prepare(
        'INSERT INTO uta_portfolio_logs (timestamp, level, component, message) VALUES (?, ?, ?, ?)'
      )
      .run(ts, level, component, message);
    return {
      id: Number(res.lastInsertRowid),
      timestamp: ts,
      level,
      component,
      message,
    };
  }

  public listLogs(limit: number = 60): UtaPortfolioLogEntry[] {
    const rows = this.db
      .prepare(
        'SELECT id, timestamp, level, component, message FROM uta_portfolio_logs ORDER BY id DESC LIMIT ?'
      )
      .all(limit) as UtaPortfolioLogEntry[];
    return rows;
  }
}
