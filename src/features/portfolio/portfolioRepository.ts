import type Database from 'better-sqlite3';
import {
  BotConfigSchema,
  type BotConfig,
  type DailyReturn,
  type EquitySnapshot,
  type MonthlyReturn,
  type PositionSide,
  type ScannedCoinItem,
  type StrategyActionCategory,
  type StrategyActionOutcome,
  type StrategyActionRecord,
  type StrategyActionStats,
  type SystemLog,
  type SystemLogLevel,
} from '../../../shared/schemas/trading';

interface BotConfigRow {
  json_payload: string;
  day_start_equity: number;
  day_start_date: string;
  starting_equity: number;
  updated_at: number;
}

interface EquityRow {
  timestamp: number;
  total_equity: number;
  unrealized_pnl: number;
  realized_pnl: number;
  gross_leverage: number;
  drawdown_pct: number;
}

interface LogRow {
  id: number;
  account_id: string;
  timestamp: number;
  level: SystemLogLevel;
  component: string;
  message: string;
  meta_json: string | null;
}

interface StrategyActionRow {
  id: number;
  account_id: string;
  timestamp: number;
  strategy_id: string | null;
  strategy_name: string;
  timeframe: string | null;
  category: StrategyActionCategory;
  action_type: string;
  outcome: StrategyActionOutcome;
  symbol: string | null;
  side: PositionSide | null;
  summary: string;
  scanned_count: number;
  passed_count: number;
  symbols_scanned_json: string;
  scanned_coins_json: string;
  details_json: string | null;
  bar_close_time: number | null;
}

export interface RecordStrategyActionInput {
  timestamp?: number;
  strategyId?: string | null;
  strategyName: string;
  timeframe?: string | null;
  category: StrategyActionCategory;
  actionType: string;
  outcome: StrategyActionOutcome;
  symbol?: string | null;
  side?: PositionSide | null;
  summary: string;
  scannedCount?: number;
  passedCount?: number;
  symbolsScanned?: string[];
  scannedCoins?: ScannedCoinItem[];
  details?: Record<string, unknown> | null;
  barCloseTime?: number | null;
}

export interface StrategyActionQueryFilters {
  category?: StrategyActionCategory;
  outcome?: StrategyActionOutcome;
  symbol?: string;
  search?: string;
  limit?: number;
  offset?: number;
}

export interface StoredBotConfig {
  config: BotConfig;
  dayStartEquity: number;
  dayStartDate: string;
  startingEquity: number;
}

export class PortfolioRepository {
  private accountName: string;
  private actionInsertCount = 0;

  constructor(
    private readonly db: Database.Database,
    private readonly accountId: string = 'default',
    accountName?: string
  ) {
    this.accountName = accountName ?? accountId;
  }

  public getAccountId(): string {
    return this.accountId;
  }

  public setAccountName(name: string): void {
    this.accountName = name;
  }

  public getStoredConfig(): StoredBotConfig | null {
    const row = this.db
      .prepare(
        'SELECT json_payload, day_start_equity, day_start_date, starting_equity, updated_at FROM account_bot_config WHERE account_id = ?'
      )
      .get(this.accountId) as BotConfigRow | undefined;

    if (!row) return null;
    const parsed = BotConfigSchema.parse(JSON.parse(row.json_payload));
    return {
      config: parsed,
      dayStartEquity: row.day_start_equity,
      dayStartDate: row.day_start_date,
      startingEquity: row.starting_equity,
    };
  }

  public saveConfig(
    config: BotConfig,
    dayStartEquity: number,
    dayStartDate: string,
    startingEquity: number
  ): void {
    this.db
      .prepare(`
        INSERT INTO account_bot_config (account_id, json_payload, day_start_equity, day_start_date, starting_equity, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id) DO UPDATE SET
          json_payload = excluded.json_payload,
          day_start_equity = excluded.day_start_equity,
          day_start_date = excluded.day_start_date,
          starting_equity = excluded.starting_equity,
          updated_at = excluded.updated_at
      `)
      .run(
        this.accountId,
        JSON.stringify(config),
        dayStartEquity,
        dayStartDate,
        startingEquity,
        Date.now()
      );
  }

  public insertEquitySnapshot(snapshot: EquitySnapshot): void {
    this.db
      .prepare(`
        INSERT INTO equity_snapshots (account_id, timestamp, total_equity, unrealized_pnl, realized_pnl, gross_leverage, drawdown_pct)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, timestamp) DO UPDATE SET
          total_equity = excluded.total_equity,
          unrealized_pnl = excluded.unrealized_pnl,
          realized_pnl = excluded.realized_pnl,
          gross_leverage = excluded.gross_leverage,
          drawdown_pct = excluded.drawdown_pct
      `)
      .run(
        this.accountId,
        snapshot.timestamp,
        snapshot.totalEquity,
        snapshot.unrealizedPnl,
        snapshot.realizedPnl,
        snapshot.grossLeverage,
        snapshot.drawdownPct
      );
  }

  public getEquityHistory(limit: number = 365): EquitySnapshot[] {
    const rows = this.db
      .prepare(`
        SELECT timestamp, total_equity, unrealized_pnl, realized_pnl, gross_leverage, drawdown_pct
        FROM (
          SELECT * FROM equity_snapshots WHERE account_id = ? ORDER BY timestamp DESC LIMIT ?
        )
        ORDER BY timestamp ASC
      `)
      .all(this.accountId, limit) as EquityRow[];

    return rows.map((row) => ({
      timestamp: row.timestamp,
      totalEquity: row.total_equity,
      unrealizedPnl: row.unrealized_pnl,
      realizedPnl: row.realized_pnl,
      grossLeverage: row.gross_leverage,
      drawdownPct: row.drawdown_pct,
    }));
  }

  public appendLog(
    level: SystemLogLevel,
    component: string,
    message: string,
    meta?: Record<string, unknown>
  ): SystemLog {
    const timestamp = Date.now();
    const metaJson = meta ? JSON.stringify(meta) : null;
    const result = this.db
      .prepare(
        'INSERT INTO audit_logs (account_id, timestamp, level, component, message, meta_json) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(this.accountId, timestamp, level, component, message, metaJson);

    return {
      id: Number(result.lastInsertRowid),
      accountId: this.accountId,
      accountName: this.accountName,
      timestamp,
      level,
      component,
      message,
      meta,
    };
  }

  public getRecentLogs(limit: number = 120): SystemLog[] {
    const rows = this.db
      .prepare(
        'SELECT id, account_id, timestamp, level, component, message, meta_json FROM audit_logs WHERE account_id = ? ORDER BY id DESC LIMIT ?'
      )
      .all(this.accountId, limit) as LogRow[];

    return rows.map((row) => ({
      id: row.id,
      accountId: row.account_id,
      accountName: this.accountName,
      timestamp: row.timestamp,
      level: row.level,
      component: row.component,
      message: row.message,
      meta: row.meta_json ? (JSON.parse(row.meta_json) as Record<string, unknown>) : undefined,
    }));
  }

  public getMonthlyReturns(startingEquity: number): MonthlyReturn[] {
    interface AggRow {
      ym: string;
      net_pnl: number;
      cnt: number;
    }
    const rows = this.db
      .prepare(`
        SELECT
          strftime('%Y-%m', closed_at / 1000, 'unixepoch') AS ym,
          SUM(net_pnl) AS net_pnl,
          COUNT(*) AS cnt
        FROM trades
        WHERE account_id = ?
        GROUP BY ym
        ORDER BY ym ASC
      `)
      .all(this.accountId) as AggRow[];

    let runningEquity = Math.max(1, startingEquity);
    return rows.map((row) => {
      const [yearStr, monthStr] = row.ym.split('-');
      const returnPct = Number(((row.net_pnl / runningEquity) * 100).toFixed(2));
      runningEquity = Math.max(1, runningEquity + row.net_pnl);
      return {
        year: Number(yearStr),
        month: Number(monthStr),
        returnPct,
        netPnl: Number(row.net_pnl.toFixed(2)),
        tradeCount: row.cnt,
      };
    });
  }

  public getDailyReturns(startingEquity: number): DailyReturn[] {
    interface DailyAggRow {
      ymd: string;
      net_pnl: number;
      cnt: number;
    }
    const rows = this.db
      .prepare(`
        SELECT
          strftime('%Y-%m-%d', closed_at / 1000, 'unixepoch') AS ymd,
          SUM(net_pnl) AS net_pnl,
          COUNT(*) AS cnt
        FROM trades
        WHERE account_id = ?
        GROUP BY ymd
        ORDER BY ymd ASC
      `)
      .all(this.accountId) as DailyAggRow[];

    let runningEquity = Math.max(1, startingEquity);
    return rows.map((row) => {
      const [yearStr, monthStr, dayStr] = row.ymd.split('-');
      const returnPct = Number(((row.net_pnl / runningEquity) * 100).toFixed(2));
      runningEquity = Math.max(1, runningEquity + row.net_pnl);
      return {
        date: row.ymd,
        year: Number(yearStr),
        month: Number(monthStr),
        day: Number(dayStr),
        returnPct,
        netPnl: Number(row.net_pnl.toFixed(2)),
        tradeCount: row.cnt,
      };
    });
  }

  public clearEquitySnapshots(): void {
    this.db.prepare('DELETE FROM equity_snapshots WHERE account_id = ?').run(this.accountId);
  }

  public recordStrategyAction(input: RecordStrategyActionInput): StrategyActionRecord {
    const timestamp = input.timestamp ?? Date.now();
    const scannedCoins = (input.scannedCoins ?? []).slice(0, 120);
    const symbolsScanned =
      input.symbolsScanned && input.symbolsScanned.length > 0
        ? Array.from(new Set(input.symbolsScanned)).slice(0, 200)
        : Array.from(new Set(scannedCoins.map((c) => c.symbol))).slice(0, 200);
    const scannedCount = Math.max(0, Math.floor(input.scannedCount ?? symbolsScanned.length));
    const passedCount = Math.max(0, Math.floor(input.passedCount ?? 0));
    const detailsJson = input.details ? JSON.stringify(input.details) : null;

    const result = this.db
      .prepare(`
        INSERT INTO strategy_action_history (
          account_id, timestamp, strategy_id, strategy_name, timeframe,
          category, action_type, outcome, symbol, side, summary,
          scanned_count, passed_count, symbols_scanned_json, scanned_coins_json,
          details_json, bar_close_time
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        this.accountId,
        timestamp,
        input.strategyId ?? null,
        input.strategyName,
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
        detailsJson,
        input.barCloseTime ?? null
      );

    this.actionInsertCount += 1;
    if (this.actionInsertCount % 100 === 0) {
      this.db
        .prepare(`
          DELETE FROM strategy_action_history
          WHERE account_id = ?
            AND id NOT IN (
              SELECT id FROM strategy_action_history
              WHERE account_id = ?
              ORDER BY timestamp DESC, id DESC
              LIMIT 5000
            )
        `)
        .run(this.accountId, this.accountId);
    }

    return {
      id: Number(result.lastInsertRowid),
      accountId: this.accountId,
      accountName: this.accountName,
      timestamp,
      strategyId: input.strategyId ?? null,
      strategyName: input.strategyName,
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
      barCloseTime: input.barCloseTime ?? null,
    };
  }

  private mapActionRow(row: StrategyActionRow): StrategyActionRecord {
    let symbolsScanned: string[] = [];
    let scannedCoins: ScannedCoinItem[] = [];
    let details: Record<string, unknown> | null = null;
    try {
      symbolsScanned = JSON.parse(row.symbols_scanned_json) as string[];
    } catch {
      symbolsScanned = [];
    }
    try {
      scannedCoins = JSON.parse(row.scanned_coins_json) as ScannedCoinItem[];
    } catch {
      scannedCoins = [];
    }
    try {
      details = row.details_json ? (JSON.parse(row.details_json) as Record<string, unknown>) : null;
    } catch {
      details = null;
    }
    return {
      id: row.id,
      accountId: row.account_id,
      accountName: this.accountName,
      timestamp: row.timestamp,
      strategyId: row.strategy_id,
      strategyName: row.strategy_name,
      timeframe: row.timeframe,
      category: row.category,
      actionType: row.action_type,
      outcome: row.outcome,
      symbol: row.symbol,
      side: row.side,
      summary: row.summary,
      scannedCount: row.scanned_count,
      passedCount: row.passed_count,
      symbolsScanned,
      scannedCoins,
      details,
      barCloseTime: row.bar_close_time,
    };
  }

  public getStrategyActions(filters: StrategyActionQueryFilters = {}): {
    total: number;
    actions: StrategyActionRecord[];
  } {
    const where: string[] = ['account_id = ?'];
    const params: unknown[] = [this.accountId];

    if (filters.category) {
      where.push('category = ?');
      params.push(filters.category);
    }
    if (filters.outcome) {
      where.push('outcome = ?');
      params.push(filters.outcome);
    }
    const escapeLike = (raw: string): string => raw.replace(/[\\%_]/g, '\\$&');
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
          "(LOWER(summary) LIKE ? ESCAPE '\\' OR LOWER(action_type) LIKE ? ESCAPE '\\' OR LOWER(strategy_name) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(symbol, '')) LIKE ? ESCAPE '\\' OR LOWER(symbols_scanned_json) LIKE ? ESCAPE '\\')"
        );
        params.push(pattern, pattern, pattern, pattern, pattern);
      }
    }

    const whereClause = where.join(' AND ');
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM strategy_action_history WHERE ${whereClause}`)
      .get(...params) as { cnt: number };

    const limit = Math.max(1, Math.min(500, filters.limit ?? 150));
    const offset = Math.max(0, filters.offset ?? 0);

    const rows = this.db
      .prepare(`
        SELECT * FROM strategy_action_history
        WHERE ${whereClause}
        ORDER BY timestamp DESC, id DESC
        LIMIT ? OFFSET ?
      `)
      .all(...params, limit, offset) as StrategyActionRow[];

    return {
      total: countRow?.cnt ?? 0,
      actions: rows.map((row) => this.mapActionRow(row)),
    };
  }

  public getStrategyActionStats(): StrategyActionStats {
    const agg = this.db
      .prepare(`
        SELECT
          COUNT(*) AS total_events,
          SUM(CASE WHEN category = 'SCAN' THEN 1 ELSE 0 END) AS scans_count,
          SUM(CASE WHEN category = 'ENTRY' THEN 1 ELSE 0 END) AS entries_count,
          SUM(CASE WHEN category = 'EXIT' THEN 1 ELSE 0 END) AS exits_count,
          SUM(CASE WHEN category = 'SKIPPED' THEN 1 ELSE 0 END) AS skipped_count,
          SUM(CASE WHEN category = 'REBALANCE' THEN 1 ELSE 0 END) AS rebalances_count,
          SUM(CASE WHEN category = 'RISK' THEN 1 ELSE 0 END) AS risk_count,
          MAX(timestamp) AS last_action_at
        FROM strategy_action_history
        WHERE account_id = ?
      `)
      .get(this.accountId) as {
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
        FROM strategy_action_history
        WHERE account_id = ?
        ORDER BY timestamp DESC, id DESC
        LIMIT 300
      `)
      .all(this.accountId) as Array<{ symbol: string | null; symbols_scanned_json: string }>;

    const uniqueSymbols = new Set<string>();
    for (const r of symRows) {
      if (r.symbol) uniqueSymbols.add(r.symbol);
      try {
        const list = JSON.parse(r.symbols_scanned_json) as string[];
        for (const s of list) {
          if (typeof s === 'string' && s) uniqueSymbols.add(s);
        }
      } catch {
        // Ignore malformed JSON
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
