import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

export interface Migration {
  id: number;
  name: string;
  sql: string;
}

const MIGRATIONS: Migration[] = [
  {
    id: 1,
    name: 'initial_schema',
    sql: `
      CREATE TABLE IF NOT EXISTS instruments (
        symbol TEXT PRIMARY KEY,
        qty_step REAL NOT NULL,
        min_order_qty REAL NOT NULL,
        tick_size REAL NOT NULL,
        max_leverage REAL NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS candles (
        symbol TEXT NOT NULL,
        timeframe TEXT NOT NULL,
        open_time INTEGER NOT NULL,
        close_time INTEGER NOT NULL,
        open REAL NOT NULL,
        high REAL NOT NULL,
        low REAL NOT NULL,
        close REAL NOT NULL,
        volume REAL NOT NULL,
        confirmed INTEGER NOT NULL,
        PRIMARY KEY (symbol, timeframe, open_time)
      );
      CREATE INDEX IF NOT EXISTS idx_candles_lookup ON candles(symbol, timeframe, open_time);

      CREATE TABLE IF NOT EXISTS bot_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        json_payload TEXT NOT NULL,
        day_start_equity REAL NOT NULL,
        day_start_date TEXT NOT NULL,
        starting_equity REAL NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sleeves (
        id TEXT PRIMARY KEY,
        symbol TEXT NOT NULL,
        engine TEXT NOT NULL,
        timeframe TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        allocated_equity REAL NOT NULL,
        realized_pnl REAL NOT NULL,
        current_side TEXT,
        raw_signal INTEGER NOT NULL DEFAULT 0,
        lockout_direction TEXT,
        lockout_reason TEXT,
        ema20 REAL,
        atr14 REAL,
        keltner_upper REAL,
        keltner_lower REAL,
        supertrend_value REAL,
        supertrend_dir INTEGER NOT NULL DEFAULT 0,
        ema200 REAL,
        last_evaluated_close_time INTEGER
      );

      CREATE TABLE IF NOT EXISTS positions (
        id TEXT PRIMARY KEY,
        sleeve_id TEXT NOT NULL UNIQUE,
        symbol TEXT NOT NULL,
        engine TEXT NOT NULL,
        side TEXT NOT NULL,
        qty REAL NOT NULL,
        entry_price REAL NOT NULL,
        mark_price REAL NOT NULL,
        stop_loss REAL NOT NULL,
        take_profit REAL,
        trailing_stop_price REAL,
        leverage REAL NOT NULL,
        notional_usdt REAL NOT NULL,
        margin_usdt REAL NOT NULL,
        sl_distance_pct REAL NOT NULL,
        exchange_order_id TEXT NOT NULL,
        opened_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        sleeve_id TEXT NOT NULL,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL,
        order_type TEXT NOT NULL,
        qty REAL NOT NULL,
        price REAL,
        stop_loss REAL,
        take_profit REAL,
        reduce_only INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        exchange_order_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fills (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL,
        sleeve_id TEXT NOT NULL,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL,
        qty REAL NOT NULL,
        fill_price REAL NOT NULL,
        fee_usdt REAL NOT NULL,
        is_maker INTEGER NOT NULL DEFAULT 0,
        filled_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS trades (
        id TEXT PRIMARY KEY,
        sleeve_id TEXT NOT NULL,
        symbol TEXT NOT NULL,
        engine TEXT NOT NULL,
        side TEXT NOT NULL,
        qty REAL NOT NULL,
        entry_price REAL NOT NULL,
        exit_price REAL NOT NULL,
        stop_loss REAL NOT NULL,
        take_profit REAL,
        r_multiple REAL NOT NULL,
        gross_pnl REAL NOT NULL,
        fees REAL NOT NULL,
        net_pnl REAL NOT NULL,
        exit_reason TEXT NOT NULL,
        order_type TEXT NOT NULL,
        opened_at INTEGER NOT NULL,
        closed_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_trades_closed_at ON trades(closed_at DESC);

      CREATE TABLE IF NOT EXISTS equity_snapshots (
        timestamp INTEGER PRIMARY KEY,
        total_equity REAL NOT NULL,
        unrealized_pnl REAL NOT NULL,
        realized_pnl REAL NOT NULL,
        gross_leverage REAL NOT NULL,
        drawdown_pct REAL NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER NOT NULL,
        level TEXT NOT NULL,
        component TEXT NOT NULL,
        message TEXT NOT NULL,
        meta_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_audit_logs_ts ON audit_logs(timestamp DESC);

      CREATE TABLE IF NOT EXISTS auth_credentials (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        password_hash TEXT NOT NULL,
        salt TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `,
  },
  {
    id: 2,
    name: 'v2_live_execution_hardening',
    sql: `
      ALTER TABLE orders ADD COLUMN filled_qty REAL NOT NULL DEFAULT 0;
      ALTER TABLE orders ADD COLUMN remaining_qty REAL NOT NULL DEFAULT 0;
      ALTER TABLE orders ADD COLUMN avg_fill_price REAL;
      ALTER TABLE orders ADD COLUMN tpsl_mode TEXT NOT NULL DEFAULT 'PARTIAL';
      ALTER TABLE orders ADD COLUMN stop_order_type TEXT;
      ALTER TABLE orders ADD COLUMN order_link_id TEXT NOT NULL DEFAULT '';
      ALTER TABLE orders ADD COLUMN expires_at INTEGER;

      UPDATE orders
      SET filled_qty = qty,
          remaining_qty = 0,
          avg_fill_price = COALESCE(avg_fill_price, price)
      WHERE status = 'FILLED' AND filled_qty = 0;

      CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_orders_exchange_id ON orders(exchange_order_id);
      CREATE INDEX IF NOT EXISTS idx_orders_link_id ON orders(order_link_id);

      ALTER TABLE fills ADD COLUMN exec_id TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_fills_exec_id ON fills(exec_id) WHERE exec_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS funding_events (
        id TEXT PRIMARY KEY,
        exec_id TEXT NOT NULL UNIQUE,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL,
        position_qty REAL NOT NULL,
        funding_rate REAL NOT NULL,
        fee_usdt REAL NOT NULL,
        allocated_sleeves_json TEXT NOT NULL,
        timestamp INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_funding_events_ts ON funding_events(timestamp DESC);

      CREATE TABLE IF NOT EXISTS wallet_snapshots (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        source TEXT NOT NULL,
        total_equity_usdt REAL NOT NULL,
        available_balance_usdt REAL NOT NULL,
        total_margin_balance_usdt REAL NOT NULL,
        cumulative_funding_usdt REAL NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
    `,
  },
  {
    id: 3,
    name: 'v3_execution_algos_and_agent_desk',
    sql: `
      ALTER TABLE orders ADD COLUMN benchmark_price REAL;
      ALTER TABLE orders ADD COLUMN slippage_bps REAL;
      ALTER TABLE orders ADD COLUMN slippage_usdt REAL;
      ALTER TABLE orders ADD COLUMN chase_attempts INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE orders ADD COLUMN slice_index INTEGER;
      ALTER TABLE orders ADD COLUMN slice_total INTEGER;

      ALTER TABLE fills ADD COLUMN benchmark_price REAL;
      ALTER TABLE fills ADD COLUMN slippage_bps REAL;
      ALTER TABLE fills ADD COLUMN slippage_usdt REAL;
      ALTER TABLE fills ADD COLUMN algo_type TEXT NOT NULL DEFAULT 'MARKET';
      ALTER TABLE fills ADD COLUMN chase_attempts INTEGER NOT NULL DEFAULT 0;

      CREATE INDEX IF NOT EXISTS idx_fills_filled_at ON fills(filled_at DESC);

      CREATE TABLE IF NOT EXISTS agent_runs (
        id TEXT PRIMARY KEY,
        trigger TEXT NOT NULL,
        focus_prompt TEXT,
        posture TEXT NOT NULL,
        executive_summary TEXT NOT NULL,
        model TEXT NOT NULL,
        reports_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_runs_created_at ON agent_runs(created_at DESC);

      CREATE TABLE IF NOT EXISTS agent_proposals (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        agent_role TEXT NOT NULL,
        action_type TEXT NOT NULL,
        title TEXT NOT NULL,
        rationale TEXT NOT NULL,
        expected_impact TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        diff_preview_json TEXT NOT NULL,
        status TEXT NOT NULL,
        decided_at INTEGER,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (run_id) REFERENCES agent_runs(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_agent_proposals_status ON agent_proposals(status, created_at DESC);
    `,
  },
];

export function openDatabase(dbPath: string): Database.Database {
  if (dbPath !== ':memory:') {
    const resolved = path.resolve(dbPath);
    const dir = path.dirname(resolved);
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  runMigrations(db);
  return db;
}

export function runMigrations(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);

  const appliedStmt = db.prepare('SELECT id FROM _migrations');
  const appliedRows = appliedStmt.all() as Array<{ id: number }>;
  const appliedIds = new Set(appliedRows.map((row) => row.id));

  const insertMigration = db.prepare(
    'INSERT INTO _migrations (id, name, applied_at) VALUES (?, ?, ?)'
  );

  for (const migration of MIGRATIONS) {
    if (appliedIds.has(migration.id)) {
      continue;
    }
    const tx = db.transaction(() => {
      db.exec(migration.sql);
      insertMigration.run(migration.id, migration.name, Date.now());
    });
    tx();
  }
}
