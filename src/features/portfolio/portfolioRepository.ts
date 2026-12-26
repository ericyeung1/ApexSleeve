import type Database from 'better-sqlite3';
import {
  BotConfigSchema,
  type BotConfig,
  type DailyReturn,
  type EquitySnapshot,
  type MonthlyReturn,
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

export interface StoredBotConfig {
  config: BotConfig;
  dayStartEquity: number;
  dayStartDate: string;
  startingEquity: number;
}

export class PortfolioRepository {
  private accountName: string;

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
}
