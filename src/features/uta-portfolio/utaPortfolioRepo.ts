import crypto from 'crypto';
import type Database from 'better-sqlite3';
import type { ExitReason, PositionSide, TradeRecord, TradingSymbol } from '../../../shared/schemas/trading';
import {
  createDefaultUtaPortfolioSpec,
  UtaPortfolioSpecSchema,
  type UtaActionCategory,
  type UtaActionOutcome,
  type UtaActionRecord,
  type UtaActionStats,
  type UtaLabDataSourceMode,
  type UtaLabRunDetail,
  type UtaLabRunSummary,
  type UtaPortfolioLogEntry,
  type UtaPortfolioMode,
  type UtaPortfolioPosition,
  type UtaPortfolioSpec,
  type UtaScannedCoinItem,
  type UtaSleeveId,
} from '../../../shared/schemas/utaPortfolioSpec';

export interface RecordUtaTradeInput {
  mode: UtaPortfolioMode;
  sleeveId: UtaSleeveId;
  symbol: string;
  side: PositionSide;
  qty: number;
  entryPrice: number;
  exitPrice: number;
  stopLoss: number | null;
  takeProfit: number | null;
  grossPnl: number;
  fees: number;
  netPnl: number;
  exitReason: string;
  openedAt: number;
  closedAt: number;
}

function normalizeUtaExitReason(raw: string): ExitReason {
  const upper = raw.trim().toUpperCase();
  if (upper.includes('STOP_LOSS') || upper === 'SL' || upper.includes('ISO_LIQ')) return 'STOP_LOSS';
  if (upper.includes('TAKE_PROFIT') || upper === 'TP') return 'TAKE_PROFIT';
  if (upper.includes('TRAIL')) return 'TRAILING_STOP';
  if (upper.includes('TIME') || upper.includes('HOLD')) return 'TIME_STOP';
  if (upper.includes('FUNDING')) return 'FUNDING_EXIT';
  if (upper.includes('FLATTEN') || upper.includes('KILL')) return 'KILL_SWITCH';
  if (upper.includes('MANUAL')) return 'MANUAL_CLOSE';
  if (upper.includes('RECONCILE')) return 'RECONCILE';
  return 'SIGNAL_EXIT';
}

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
  last4hClosedBarMs: number | null;
  last1dClosedBarMs: number | null;
  xsRebalanceDayCounter: number;
  lastLiveReconcileAt: number | null;
  updatedAt: number;
}

export interface RecordUtaActionInput {
  timestamp?: number;
  mode: UtaPortfolioMode;
  sleeveId: UtaSleeveId | 'PORTFOLIO';
  timeframe?: '4H' | '1D' | '1H' | 'INTRABAR' | null;
  category: UtaActionCategory;
  actionType: string;
  outcome: UtaActionOutcome;
  symbol?: string | null;
  side?: 'LONG' | 'SHORT' | null;
  summary: string;
  scannedCount?: number;
  passedCount?: number;
  symbolsScanned?: string[];
  scannedCoins?: UtaScannedCoinItem[];
  details?: Record<string, unknown> | null;
}

export interface UtaActionQueryFilters {
  sleeveId?: string;
  category?: UtaActionCategory;
  outcome?: UtaActionOutcome;
  symbol?: string;
  search?: string;
  limit?: number;
  offset?: number;
}

export class UtaCorruptConfigError extends Error {
  public readonly code = 'UTA_CORRUPT_CONFIG' as const;
  public readonly reason: string;

  constructor(message: string, reason?: string) {
    super(message);
    this.name = 'UtaCorruptConfigError';
    this.reason = reason ?? message;
  }
}

/**
 * Completely isolated persistence repository for the Bybit UTA 7-Engine Portfolio.
 * Creates and accesses ONLY `uta_portfolio_*` tables so existing ApexSleeve tables
 * and live strategy rows are never modified or touched.
 */
export class UtaPortfolioRepository {
  private logInsertCount = 0;
  private actionInsertCount = 0;
  private lastCorruptSpecLogged: string | null = null;
  private onActionRecorded?: (action: UtaActionRecord) => void;

  constructor(private readonly db: Database.Database) {
    this.ensureSchema();
  }

  public setActionListener(listener: (action: UtaActionRecord) => void): void {
    this.onActionRecorded = listener;
  }

  private ensureSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS uta_portfolio_configs (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        spec_json TEXT NOT NULL,
        credentials_enc TEXT,
        paper_equity_usdt REAL NOT NULL DEFAULT 10000,
        paper_usdt_cash_usdt REAL NOT NULL DEFAULT 10000,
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

      CREATE TABLE IF NOT EXISTS uta_portfolio_actions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER NOT NULL,
        mode TEXT NOT NULL,
        sleeve_id TEXT NOT NULL,
        timeframe TEXT,
        category TEXT NOT NULL,
        action_type TEXT NOT NULL,
        outcome TEXT NOT NULL,
        symbol TEXT,
        side TEXT,
        summary TEXT NOT NULL,
        scanned_count INTEGER NOT NULL DEFAULT 0,
        passed_count INTEGER NOT NULL DEFAULT 0,
        symbols_scanned_json TEXT NOT NULL DEFAULT '[]',
        scanned_coins_json TEXT NOT NULL DEFAULT '[]',
        details_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_uta_portfolio_actions_ts
        ON uta_portfolio_actions(timestamp DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_uta_portfolio_actions_sleeve
        ON uta_portfolio_actions(sleeve_id, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_uta_portfolio_actions_cat
        ON uta_portfolio_actions(category, timestamp DESC);

      CREATE TABLE IF NOT EXISTS uta_portfolio_trades (
        id TEXT PRIMARY KEY,
        mode TEXT NOT NULL,
        sleeve_id TEXT NOT NULL,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL,
        qty REAL NOT NULL,
        entry_price REAL NOT NULL,
        exit_price REAL NOT NULL,
        stop_loss REAL NOT NULL,
        take_profit REAL,
        r_multiple REAL NOT NULL DEFAULT 0,
        gross_pnl REAL NOT NULL,
        fees REAL NOT NULL DEFAULT 0,
        net_pnl REAL NOT NULL,
        exit_reason TEXT NOT NULL,
        opened_at INTEGER NOT NULL,
        closed_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_uta_portfolio_trades_closed
        ON uta_portfolio_trades(closed_at DESC);
    `);

    // Safe additive column migrations strictly scoped to uta_portfolio_* tables
    this.ensureColumn('uta_portfolio_configs', 'last_4h_bar_ms', 'INTEGER');
    this.ensureColumn('uta_portfolio_configs', 'last_1d_bar_ms', 'INTEGER');
    this.ensureColumn(
      'uta_portfolio_configs',
      'xs_rebalance_day_counter',
      'INTEGER NOT NULL DEFAULT 0'
    );
    this.ensureColumn('uta_portfolio_configs', 'last_live_reconcile_at', 'INTEGER');

    this.ensureColumn('uta_portfolio_positions', 'last_add_price', 'REAL');
    this.ensureColumn('uta_portfolio_positions', 'entry_day_utc', 'TEXT');
    this.ensureColumn('uta_portfolio_positions', 'hold_days', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('uta_portfolio_positions', 'isolated_liq_price', 'REAL');
    this.ensureColumn('uta_portfolio_positions', 'order_id', 'TEXT');

    this.ensureColumn(
      'uta_portfolio_runs',
      'data_source_mode',
      `TEXT NOT NULL DEFAULT 'SYNTHETIC_DEMO'`
    );
    this.ensureColumn('uta_portfolio_runs', 'data_source_note', `TEXT NOT NULL DEFAULT ''`);
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    if (!table.startsWith('uta_portfolio_') || !/^[a-z0-9_]+$/.test(table)) {
      throw new Error(`Refused schema migration on non-UTA table: ${table}`);
    }
    if (!/^[a-z0-9_]+$/.test(column)) {
      throw new Error(`Refused schema migration with invalid column name: ${column}`);
    }
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  private parseStoredSpecJson(rawSpecJson: string): {
    spec: UtaPortfolioSpec;
    corrupt: boolean;
    reason?: string;
  } {
    let rawObj: unknown;
    try {
      rawObj = JSON.parse(rawSpecJson);
    } catch (err) {
      const reason = `Failed to JSON.parse uta_portfolio_configs.spec_json: ${
        err instanceof Error ? err.message : String(err)
      }`;
      return { spec: createDefaultUtaPortfolioSpec(), corrupt: true, reason };
    }

    const parsed = UtaPortfolioSpecSchema.safeParse(rawObj);
    if (parsed.success) {
      return { spec: parsed.data, corrupt: false };
    }

    const fallback = createDefaultUtaPortfolioSpec();
    // Preserve valid subaccount metadata from incompatible/partial spec_json if present
    if (rawObj && typeof rawObj === 'object' && 'subaccount' in rawObj) {
      const subObj = (rawObj as Record<string, unknown>).subaccount;
      if (subObj && typeof subObj === 'object') {
        const subParsed = UtaPortfolioSpecSchema.shape.subaccount.safeParse(subObj);
        if (subParsed.success) {
          fallback.subaccount = subParsed.data;
        }
      }
    }
    const reason = `Stored uta_portfolio_configs.spec_json failed schema validation: ${parsed.error.issues
      .slice(0, 3)
      .map((i) => `${i.path.join('.') || 'root'}: ${i.message}`)
      .join('; ')}`;
    return { spec: fallback, corrupt: true, reason };
  }

  private logCorruptSpecOnce(rawSpecJson: string, reason: string): void {
    if (this.lastCorruptSpecLogged === rawSpecJson) return;
    this.lastCorruptSpecLogged = rawSpecJson;
    console.error('[UtaPortfolioRepo]', reason);
    try {
      this.appendLog('ERROR', 'ConfigRepo', reason);
    } catch {
      // Avoid cascading failure if logging fails
    }
  }

  public getOrCreateConfig(): StoredUtaConfigRecord {
    const row = this.db
      .prepare(
        `SELECT spec_json, credentials_enc, paper_equity_usdt, paper_usdt_cash_usdt,
                paper_spot_btc_qty, last_evaluated_at, last_rebalance_date_utc,
                last_4h_bar_ms, last_1d_bar_ms, xs_rebalance_day_counter,
                last_live_reconcile_at, updated_at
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
          last_4h_bar_ms: number | null;
          last_1d_bar_ms: number | null;
          xs_rebalance_day_counter: number | null;
          last_live_reconcile_at: number | null;
          updated_at: number;
        }
      | undefined;

    if (row) {
      const parsed = this.parseStoredSpecJson(row.spec_json);
      if (parsed.corrupt) {
        this.logCorruptSpecOnce(row.spec_json, parsed.reason ?? 'Corrupt spec_json detected');
      } else {
        this.lastCorruptSpecLogged = null;
      }
      return {
        spec: parsed.spec,
        credentialsEnc: row.credentials_enc,
        paperEquityUsdt: row.paper_equity_usdt,
        paperUsdtCashUsdt: row.paper_usdt_cash_usdt,
        paperSpotBtcQty: row.paper_spot_btc_qty,
        lastEvaluatedAt: row.last_evaluated_at,
        lastRebalanceDateUtc: row.last_rebalance_date_utc,
        last4hClosedBarMs: row.last_4h_bar_ms ?? null,
        last1dClosedBarMs: row.last_1d_bar_ms ?? null,
        xsRebalanceDayCounter: row.xs_rebalance_day_counter ?? 0,
        lastLiveReconcileAt: row.last_live_reconcile_at ?? null,
        updatedAt: row.updated_at,
      };
    }

    const defaultSpec = createDefaultUtaPortfolioSpec();
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO uta_portfolio_configs (
          id, spec_json, credentials_enc, paper_equity_usdt, paper_usdt_cash_usdt,
          paper_spot_btc_qty, last_evaluated_at, last_rebalance_date_utc,
          last_4h_bar_ms, last_1d_bar_ms, xs_rebalance_day_counter,
          last_live_reconcile_at, updated_at
        ) VALUES (1, ?, NULL, ?, ?, ?, NULL, NULL, NULL, NULL, 0, NULL, ?)`
      )
      .run(JSON.stringify(defaultSpec), 10_000, 10_000, 0, now);

    return {
      spec: defaultSpec,
      credentialsEnc: null,
      paperEquityUsdt: 10_000,
      paperUsdtCashUsdt: 10_000,
      paperSpotBtcQty: 0,
      lastEvaluatedAt: null,
      lastRebalanceDateUtc: null,
      last4hClosedBarMs: null,
      last1dClosedBarMs: null,
      xsRebalanceDayCounter: 0,
      lastLiveReconcileAt: null,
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
      last4hClosedBarMs?: number | null;
      last1dClosedBarMs?: number | null;
      xsRebalanceDayCounter?: number;
      lastLiveReconcileAt?: number | null;
    }
  ): StoredUtaConfigRecord {
    const validated = UtaPortfolioSpecSchema.parse(spec);
    const now = Date.now();

    const saveTx = this.db.transaction((): StoredUtaConfigRecord => {
      const existing = this.getOrCreateConfig();
      const rawRow = this.db
        .prepare('SELECT spec_json FROM uta_portfolio_configs WHERE id = 1')
        .get() as { spec_json: string } | undefined;
      const rawCheck = rawRow ? this.parseStoredSpecJson(rawRow.spec_json) : null;
      const existingCorrupt = Boolean(rawCheck?.corrupt);

      // Never silently overwrite corrupt/incompatible spec_json or return a false-success fallback on unrelated patches.
      if (existingCorrupt && patch?.credentialsEnc === undefined) {
        const msg =
          'Refused to overwrite corrupt/incompatible uta_portfolio_configs.spec_json; existing spec_json preserved intact. Re-bind or explicitly repair configuration before applying patches.';
        throw new UtaCorruptConfigError(msg, rawCheck?.reason ?? msg);
      }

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
      const next4h =
        patch && patch.last4hClosedBarMs !== undefined
          ? patch.last4hClosedBarMs
          : existing.last4hClosedBarMs;
      const next1d =
        patch && patch.last1dClosedBarMs !== undefined
          ? patch.last1dClosedBarMs
          : existing.last1dClosedBarMs;
      const nextXsCounter =
        patch && patch.xsRebalanceDayCounter !== undefined
          ? patch.xsRebalanceDayCounter
          : existing.xsRebalanceDayCounter;
      const nextReconcile =
        patch && patch.lastLiveReconcileAt !== undefined
          ? patch.lastLiveReconcileAt
          : existing.lastLiveReconcileAt;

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
               last_4h_bar_ms = ?,
               last_1d_bar_ms = ?,
               xs_rebalance_day_counter = ?,
               last_live_reconcile_at = ?,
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
          next4h,
          next1d,
          nextXsCounter,
          nextReconcile,
          now
        );

      this.lastCorruptSpecLogged = null;

      return {
        spec: validated,
        credentialsEnc: nextCreds,
        paperEquityUsdt: nextEquity,
        paperUsdtCashUsdt: nextCash,
        paperSpotBtcQty: nextBtc,
        lastEvaluatedAt: nextEval,
        lastRebalanceDateUtc: nextRebal,
        last4hClosedBarMs: next4h,
        last1dClosedBarMs: next1d,
        xsRebalanceDayCounter: nextXsCounter,
        lastLiveReconcileAt: nextReconcile,
        updatedAt: now,
      };
    });

    try {
      return saveTx();
    } catch (err) {
      if (err instanceof UtaCorruptConfigError) {
        console.error('[UtaPortfolioRepo]', err.message);
        try {
          this.appendLog('ERROR', 'ConfigRepo', err.message);
        } catch {
          // Avoid masking UtaCorruptConfigError if audit logging fails
        }
      }
      throw err;
    }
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
        id, sleeve_id, symbol, side, margin_mode, units, qty, entry_price, last_add_price,
        mark_price, stop_loss, take_profit, isolated_liq_price, notional_usdt, margin_usdt,
        effective_leverage, unrealized_pnl_usdt, cumulative_funding_usdt, opened_at,
        entry_day_utc, hold_days, order_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
          p.lastAddPrice ?? p.entryPrice,
          p.markPrice,
          p.stopLoss,
          p.takeProfit,
          p.isolatedLiqPrice ?? null,
          p.notionalUsdt,
          p.marginUsdt,
          p.effectiveLeverage,
          p.unrealizedPnlUsdt,
          p.cumulativeFundingUsdt,
          p.openedAt,
          p.entryDayUtc ??
            (Number.isFinite(p.openedAt) ? new Date(p.openedAt).toISOString().slice(0, 10) : ''),
          p.holdDays ?? 0,
          p.orderId ?? null
        );
      }
    });
    tx(positions);
  }

  public listPositions(): UtaPortfolioPosition[] {
    const rows = this.db
      .prepare(
        `SELECT id, sleeve_id, symbol, side, margin_mode, units, qty, entry_price,
                last_add_price, mark_price, stop_loss, take_profit, isolated_liq_price,
                notional_usdt, margin_usdt, effective_leverage, unrealized_pnl_usdt,
                cumulative_funding_usdt, opened_at, entry_day_utc, hold_days, order_id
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
      last_add_price: number | null;
      mark_price: number;
      stop_loss: number | null;
      take_profit: number | null;
      isolated_liq_price: number | null;
      notional_usdt: number;
      margin_usdt: number;
      effective_leverage: number;
      unrealized_pnl_usdt: number;
      cumulative_funding_usdt: number;
      opened_at: number;
      entry_day_utc: string | null;
      hold_days: number | null;
      order_id: string | null;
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
      lastAddPrice: r.last_add_price ?? r.entry_price,
      markPrice: r.mark_price,
      stopLoss: r.stop_loss,
      takeProfit: r.take_profit,
      isolatedLiqPrice: r.isolated_liq_price ?? null,
      notionalUsdt: r.notional_usdt,
      marginUsdt: r.margin_usdt,
      effectiveLeverage: r.effective_leverage,
      unrealizedPnlUsdt: r.unrealized_pnl_usdt,
      cumulativeFundingUsdt: r.cumulative_funding_usdt,
      openedAt: r.opened_at,
      entryDayUtc:
        r.entry_day_utc ??
        (Number.isFinite(r.opened_at) ? new Date(r.opened_at).toISOString().slice(0, 10) : ''),
      holdDays: r.hold_days ?? 0,
      orderId: r.order_id ?? null,
    }));
  }

  public saveLabRun(detail: UtaLabRunDetail): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO uta_portfolio_runs (
          id, name, status, data_source_mode, data_source_note, days, initial_equity_usdt,
          final_equity_usdt, total_return_pct, cagr_pct, sharpe, max_drawdown_pct,
          total_trades, enabled_sleeves_json, detail_json, created_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        detail.id,
        detail.name,
        detail.status,
        detail.dataSourceMode,
        detail.dataSourceNote,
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
        `SELECT id, name, status, data_source_mode, data_source_note, days,
                initial_equity_usdt, final_equity_usdt, total_return_pct, cagr_pct,
                sharpe, max_drawdown_pct, total_trades, enabled_sleeves_json,
                created_at, completed_at
         FROM uta_portfolio_runs
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(limit) as Array<{
      id: string;
      name: string;
      status: 'COMPLETED' | 'FAILED';
      data_source_mode: UtaLabDataSourceMode | null;
      data_source_note: string | null;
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

    return rows.map((r) => {
      let enabledSleeves: UtaSleeveId[] = [];
      try {
        const parsed = JSON.parse(r.enabled_sleeves_json);
        if (Array.isArray(parsed)) {
          enabledSleeves = parsed.filter((s): s is UtaSleeveId => typeof s === 'string') as UtaSleeveId[];
        }
      } catch (err) {
        console.error(
          `[UtaPortfolioRepo] Corrupt enabled_sleeves_json for run ${r.id}:`,
          err instanceof Error ? err.message : String(err)
        );
      }
      return {
        id: r.id,
        name: r.name,
        status: r.status,
        dataSourceMode: r.data_source_mode ?? 'SYNTHETIC_DEMO',
        dataSourceNote: r.data_source_note ?? '',
        days: r.days,
        initialEquityUsdt: r.initial_equity_usdt,
        finalEquityUsdt: r.final_equity_usdt,
        totalReturnPct: r.total_return_pct,
        cagrPct: r.cagr_pct,
        sharpe: r.sharpe,
        maxDrawdownPct: r.max_drawdown_pct,
        totalTrades: r.total_trades,
        enabledSleeves,
        createdAt: r.created_at,
        completedAt: r.completed_at,
      };
    });
  }

  public getLabRun(id: string): UtaLabRunDetail | null {
    const row = this.db
      .prepare('SELECT detail_json, data_source_mode, data_source_note FROM uta_portfolio_runs WHERE id = ?')
      .get(id) as
      | { detail_json: string; data_source_mode: UtaLabDataSourceMode | null; data_source_note: string | null }
      | undefined;
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.detail_json) as UtaLabRunDetail;
      if (!parsed || typeof parsed !== 'object') return null;
      return {
        ...parsed,
        dataSourceMode: parsed.dataSourceMode ?? row.data_source_mode ?? 'SYNTHETIC_DEMO',
        dataSourceNote: parsed.dataSourceNote ?? row.data_source_note ?? '',
      };
    } catch (err) {
      console.error(
        `[UtaPortfolioRepo] Corrupt detail_json for run ${id}:`,
        err instanceof Error ? err.message : String(err)
      );
      return null;
    }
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
    this.logInsertCount += 1;
    if (this.logInsertCount % 50 === 0) {
      this.db
        .prepare(
          `DELETE FROM uta_portfolio_logs
           WHERE id NOT IN (SELECT id FROM uta_portfolio_logs ORDER BY id DESC LIMIT 1000)`
        )
        .run();
    }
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

  public recordAction(input: RecordUtaActionInput): UtaActionRecord {
    const timestamp = input.timestamp ?? Date.now();
    const scannedCoins = (input.scannedCoins ?? []).slice(0, 120);
    const symbolsScanned =
      input.symbolsScanned && input.symbolsScanned.length > 0
        ? Array.from(new Set(input.symbolsScanned)).slice(0, 200)
        : Array.from(new Set(scannedCoins.map((c) => c.symbol))).slice(0, 200);
    const scannedCount = Math.max(0, Math.floor(input.scannedCount ?? symbolsScanned.length));
    const passedCount = Math.max(0, Math.floor(input.passedCount ?? 0));
    const detailsJson = input.details ? JSON.stringify(input.details) : null;

    const res = this.db
      .prepare(`
        INSERT INTO uta_portfolio_actions (
          timestamp, mode, sleeve_id, timeframe, category, action_type, outcome,
          symbol, side, summary, scanned_count, passed_count,
          symbols_scanned_json, scanned_coins_json, details_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        timestamp,
        input.mode,
        input.sleeveId,
        input.timeframe ?? null,
        input.category,
        input.actionType,
        input.outcome,
        input.symbol ?? null,
        input.side ?? null,
        input.summary,
        scannedCount,
        passedCount,
        JSON.stringify(symbolsScanned),
        JSON.stringify(scannedCoins),
        detailsJson
      );

    this.actionInsertCount += 1;
    if (this.actionInsertCount % 100 === 0) {
      this.db
        .prepare(`
          DELETE FROM uta_portfolio_actions
          WHERE id NOT IN (
            SELECT id FROM uta_portfolio_actions ORDER BY timestamp DESC, id DESC LIMIT 5000
          )
        `)
        .run();
    }

    const record: UtaActionRecord = {
      id: Number(res.lastInsertRowid),
      timestamp,
      mode: input.mode,
      sleeveId: input.sleeveId,
      timeframe: input.timeframe ?? null,
      category: input.category,
      actionType: input.actionType,
      outcome: input.outcome,
      symbol: input.symbol ?? null,
      side: input.side ?? null,
      summary: input.summary,
      scannedCount,
      passedCount,
      symbolsScanned,
      scannedCoins,
      details: input.details ?? null,
    };

    try {
      this.onActionRecorded?.(record);
    } catch {
      // Never break action recording on listener errors
    }

    return record;
  }

  public recordTrade(input: RecordUtaTradeInput): TradeRecord {
    const id = `uta-tr-${crypto.randomUUID().slice(0, 12)}`;
    const stopLoss =
      input.stopLoss && Number.isFinite(input.stopLoss) && input.stopLoss > 0
        ? input.stopLoss
        : input.entryPrice;
    const riskPerUnit = Math.abs(input.entryPrice - stopLoss);
    const rMultiple =
      riskPerUnit > 0 && input.qty > 0
        ? Number((input.netPnl / (riskPerUnit * input.qty)).toFixed(2))
        : 0;
    const normalizedReason = normalizeUtaExitReason(input.exitReason);

    this.db
      .prepare(
        `
        INSERT INTO uta_portfolio_trades (
          id, mode, sleeve_id, symbol, side, qty, entry_price, exit_price,
          stop_loss, take_profit, r_multiple, gross_pnl, fees, net_pnl,
          exit_reason, opened_at, closed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `
      )
      .run(
        id,
        input.mode,
        input.sleeveId,
        input.symbol,
        input.side,
        input.qty,
        input.entryPrice,
        input.exitPrice,
        stopLoss,
        input.takeProfit ?? null,
        rMultiple,
        Number(input.grossPnl.toFixed(4)),
        Number(input.fees.toFixed(4)),
        Number(input.netPnl.toFixed(4)),
        normalizedReason,
        input.openedAt,
        input.closedAt
      );

    return {
      id,
      accountId: 'UTA_PORTFOLIO',
      accountName: 'UTA 7-Engine Portfolio',
      tradeSource: 'UTA',
      sleeveId: `UTA:${input.sleeveId}`,
      symbol: input.symbol as TradingSymbol,
      engine: 'CUSTOM_SPEC',
      side: input.side,
      qty: input.qty,
      entryPrice: input.entryPrice,
      exitPrice: input.exitPrice,
      stopLoss,
      takeProfit: input.takeProfit ?? null,
      rMultiple,
      grossPnl: Number(input.grossPnl.toFixed(4)),
      fees: Number(input.fees.toFixed(4)),
      netPnl: Number(input.netPnl.toFixed(4)),
      exitReason: normalizedReason,
      orderType: 'MARKET',
      openedAt: input.openedAt,
      closedAt: input.closedAt,
    };
  }

  public listTrades(filters?: {
    symbol?: string;
    side?: PositionSide;
    exitReason?: ExitReason;
    startTs?: number;
    endTs?: number;
    limit?: number;
  }): TradeRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filters?.symbol) {
      clauses.push('symbol = ?');
      params.push(filters.symbol.trim().toUpperCase());
    }
    if (filters?.side) {
      clauses.push('side = ?');
      params.push(filters.side);
    }
    if (filters?.exitReason) {
      clauses.push('exit_reason = ?');
      params.push(filters.exitReason);
    }
    if (typeof filters?.startTs === 'number' && Number.isFinite(filters.startTs)) {
      clauses.push('closed_at >= ?');
      params.push(filters.startTs);
    }
    if (typeof filters?.endTs === 'number' && Number.isFinite(filters.endTs)) {
      clauses.push('closed_at <= ?');
      params.push(filters.endTs);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(500, Math.floor(filters?.limit ?? 200)));
    const rows = this.db
      .prepare(`SELECT * FROM uta_portfolio_trades ${where} ORDER BY closed_at DESC LIMIT ?`)
      .all(...params, limit) as Array<{
      id: string;
      mode: string;
      sleeve_id: string;
      symbol: TradingSymbol;
      side: PositionSide;
      qty: number;
      entry_price: number;
      exit_price: number;
      stop_loss: number;
      take_profit: number | null;
      r_multiple: number;
      gross_pnl: number;
      fees: number;
      net_pnl: number;
      exit_reason: ExitReason;
      opened_at: number;
      closed_at: number;
    }>;

    return rows.map((row) => ({
      id: row.id,
      accountId: 'UTA_PORTFOLIO',
      accountName: 'UTA 7-Engine Portfolio',
      tradeSource: 'UTA',
      sleeveId: `UTA:${row.sleeve_id}`,
      symbol: row.symbol,
      engine: 'CUSTOM_SPEC',
      side: row.side,
      qty: row.qty,
      entryPrice: row.entry_price,
      exitPrice: row.exit_price,
      stopLoss: row.stop_loss,
      takeProfit: row.take_profit,
      rMultiple: row.r_multiple,
      grossPnl: row.gross_pnl,
      fees: row.fees,
      netPnl: row.net_pnl,
      exitReason: row.exit_reason,
      orderType: 'MARKET',
      openedAt: row.opened_at,
      closedAt: row.closed_at,
    }));
  }

  public listActions(filters: UtaActionQueryFilters = {}): {
    total: number;
    actions: UtaActionRecord[];
  } {
    const where: string[] = [];
    const params: unknown[] = [];

    if (filters.sleeveId && filters.sleeveId !== 'ALL') {
      where.push('sleeve_id = ?');
      params.push(filters.sleeveId);
    }
    if (filters.category) {
      where.push('category = ?');
      params.push(filters.category);
    }
    if (filters.outcome) {
      where.push('outcome = ?');
      params.push(filters.outcome);
    }
    const escapeLike = (v: string): string => v.replace(/[\\%_]/g, '\\$&');

    if (filters.symbol) {
      const symUpper = filters.symbol.trim().toUpperCase();
      if (symUpper) {
        where.push(
          "(UPPER(COALESCE(symbol, '')) = ? OR UPPER(symbols_scanned_json) LIKE ? ESCAPE '\\')"
        );
        params.push(symUpper, `%"${escapeLike(symUpper)}"%`);
      }
    }
    if (filters.search) {
      const q = filters.search.trim().toLowerCase();
      if (q) {
        const pattern = `%${escapeLike(q)}%`;
        where.push(
          "(LOWER(summary) LIKE ? ESCAPE '\\' OR LOWER(action_type) LIKE ? ESCAPE '\\' OR LOWER(sleeve_id) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(symbol, '')) LIKE ? ESCAPE '\\' OR LOWER(symbols_scanned_json) LIKE ? ESCAPE '\\')"
        );
        params.push(pattern, pattern, pattern, pattern, pattern);
      }
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM uta_portfolio_actions ${whereSql}`)
      .get(...params) as { cnt: number };

    const rawLimit = filters.limit;
    const limit =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit)
        ? Math.max(0, Math.min(500, Math.floor(rawLimit)))
        : 150;
    const rawOffset = filters.offset;
    const offset =
      typeof rawOffset === 'number' && Number.isFinite(rawOffset)
        ? Math.max(0, Math.min(100_000, Math.floor(rawOffset)))
        : 0;

    const rows = this.db
      .prepare(`
        SELECT * FROM uta_portfolio_actions
        ${whereSql}
        ORDER BY timestamp DESC, id DESC
        LIMIT ? OFFSET ?
      `)
      .all(...params, limit, offset) as Array<{
      id: number;
      timestamp: number;
      mode: UtaPortfolioMode;
      sleeve_id: UtaSleeveId | 'PORTFOLIO';
      timeframe: '4H' | '1D' | '1H' | 'INTRABAR' | null;
      category: UtaActionCategory;
      action_type: string;
      outcome: UtaActionOutcome;
      symbol: string | null;
      side: 'LONG' | 'SHORT' | null;
      summary: string;
      scanned_count: number;
      passed_count: number;
      symbols_scanned_json: string;
      scanned_coins_json: string;
      details_json: string | null;
    }>;

    const actions: UtaActionRecord[] = rows.map((r) => {
      let symbolsScanned: string[] = [];
      let scannedCoins: UtaScannedCoinItem[] = [];
      let details: Record<string, unknown> | null = null;
      try {
        symbolsScanned = JSON.parse(r.symbols_scanned_json) as string[];
      } catch {
        symbolsScanned = [];
      }
      try {
        scannedCoins = JSON.parse(r.scanned_coins_json) as UtaScannedCoinItem[];
      } catch {
        scannedCoins = [];
      }
      try {
        details = r.details_json ? (JSON.parse(r.details_json) as Record<string, unknown>) : null;
      } catch {
        details = null;
      }
      return {
        id: r.id,
        timestamp: r.timestamp,
        mode: r.mode,
        sleeveId: r.sleeve_id,
        timeframe: r.timeframe,
        category: r.category,
        actionType: r.action_type,
        outcome: r.outcome,
        symbol: r.symbol,
        side: r.side,
        summary: r.summary,
        scannedCount: r.scanned_count,
        passedCount: r.passed_count,
        symbolsScanned,
        scannedCoins,
        details,
      };
    });

    return { total: countRow?.cnt ?? 0, actions };
  }

  public getActionStats(): UtaActionStats {
    const agg = this.db
      .prepare(`
        SELECT
          COUNT(*) AS total_events,
          SUM(CASE WHEN category = 'SCAN' THEN 1 ELSE 0 END) AS scans_count,
          SUM(CASE WHEN category IN ('ENTRY', 'PYRAMID_ADD') THEN 1 ELSE 0 END) AS entries_count,
          SUM(CASE WHEN category = 'EXIT' THEN 1 ELSE 0 END) AS exits_count,
          SUM(CASE WHEN category = 'SKIPPED' THEN 1 ELSE 0 END) AS skipped_count,
          SUM(CASE WHEN category = 'REBALANCE' THEN 1 ELSE 0 END) AS rebalances_count,
          SUM(CASE WHEN category = 'RISK' THEN 1 ELSE 0 END) AS risk_count,
          MAX(timestamp) AS last_action_at
        FROM uta_portfolio_actions
      `)
      .get() as {
      total_events: number;
      scans_count: number | null;
      entries_count: number | null;
      exits_count: number | null;
      skipped_count: number | null;
      rebalances_count: number | null;
      risk_count: number | null;
      last_action_at: number | null;
    };

    const symRows = this.db
      .prepare(`
        SELECT symbol, symbols_scanned_json
        FROM uta_portfolio_actions
      `)
      .all() as Array<{ symbol: string | null; symbols_scanned_json: string }>;

    const uniqueSymbols = new Set<string>();
    for (const r of symRows) {
      if (r.symbol) uniqueSymbols.add(r.symbol);
      try {
        const list = JSON.parse(r.symbols_scanned_json) as string[];
        for (const s of list) {
          if (typeof s === 'string' && s) uniqueSymbols.add(s);
        }
      } catch {
        // Ignore
      }
    }

    return {
      totalEvents: agg?.total_events ?? 0,
      scansCount: agg?.scans_count ?? 0,
      entriesCount: agg?.entries_count ?? 0,
      exitsCount: agg?.exits_count ?? 0,
      skippedCount: agg?.skipped_count ?? 0,
      rebalancesCount: agg?.rebalances_count ?? 0,
      riskCount: agg?.risk_count ?? 0,
      uniqueCoinsScanned: uniqueSymbols.size,
      lastActionAt: agg?.last_action_at ?? null,
    };
  }
}
