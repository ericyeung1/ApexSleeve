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
  {
    id: 4,
    name: 'v4_multi_account_support',
    sql: `
      CREATE TABLE IF NOT EXISTS bybit_accounts (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        bybit_uid TEXT NOT NULL DEFAULT '',
        mode TEXT NOT NULL DEFAULT 'PAPER',
        credential_source TEXT NOT NULL DEFAULT 'NONE',
        env_prefix TEXT NOT NULL DEFAULT '',
        credentials_enc TEXT,
        api_key_masked TEXT NOT NULL DEFAULT '',
        recv_window INTEGER NOT NULL DEFAULT 5000,
        initial_paper_equity REAL NOT NULL DEFAULT 25000,
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS server_secrets (
        id TEXT PRIMARY KEY,
        secret_hex TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS account_bot_config (
        account_id TEXT PRIMARY KEY,
        json_payload TEXT NOT NULL,
        day_start_equity REAL NOT NULL,
        day_start_date TEXT NOT NULL,
        starting_equity REAL NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO account_bot_config (account_id, json_payload, day_start_equity, day_start_date, starting_equity, updated_at)
      SELECT 'default', json_payload, day_start_equity, day_start_date, starting_equity, updated_at FROM bot_config WHERE id = 1;

      CREATE TABLE IF NOT EXISTS account_wallet_snapshots (
        account_id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        total_equity_usdt REAL NOT NULL,
        available_balance_usdt REAL NOT NULL,
        total_margin_balance_usdt REAL NOT NULL,
        cumulative_funding_usdt REAL NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO account_wallet_snapshots (account_id, source, total_equity_usdt, available_balance_usdt, total_margin_balance_usdt, cumulative_funding_usdt, updated_at)
      SELECT 'default', source, total_equity_usdt, available_balance_usdt, total_margin_balance_usdt, cumulative_funding_usdt, updated_at FROM wallet_snapshots WHERE id = 1;

      CREATE TABLE sleeves_v4 (
        account_id TEXT NOT NULL DEFAULT 'default',
        id TEXT NOT NULL,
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
        last_evaluated_close_time INTEGER,
        PRIMARY KEY (account_id, id)
      );
      INSERT INTO sleeves_v4 (
        account_id, id, symbol, engine, timeframe, enabled, allocated_equity, realized_pnl,
        current_side, raw_signal, lockout_direction, lockout_reason,
        ema20, atr14, keltner_upper, keltner_lower, supertrend_value, supertrend_dir,
        ema200, last_evaluated_close_time
      )
      SELECT
        'default', id, symbol, engine, timeframe, enabled, allocated_equity, realized_pnl,
        current_side, raw_signal, lockout_direction, lockout_reason,
        ema20, atr14, keltner_upper, keltner_lower, supertrend_value, supertrend_dir,
        ema200, last_evaluated_close_time
      FROM sleeves;
      DROP TABLE sleeves;
      ALTER TABLE sleeves_v4 RENAME TO sleeves;
      CREATE INDEX IF NOT EXISTS idx_sleeves_account ON sleeves(account_id, symbol, engine);

      CREATE TABLE positions_v4 (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL DEFAULT 'default',
        sleeve_id TEXT NOT NULL,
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
        opened_at INTEGER NOT NULL,
        UNIQUE (account_id, sleeve_id)
      );
      INSERT INTO positions_v4 (
        id, account_id, sleeve_id, symbol, engine, side, qty, entry_price, mark_price,
        stop_loss, take_profit, trailing_stop_price, leverage, notional_usdt,
        margin_usdt, sl_distance_pct, exchange_order_id, opened_at
      )
      SELECT
        id, 'default', sleeve_id, symbol, engine, side, qty, entry_price, mark_price,
        stop_loss, take_profit, trailing_stop_price, leverage, notional_usdt,
        margin_usdt, sl_distance_pct, exchange_order_id, opened_at
      FROM positions;
      DROP TABLE positions;
      ALTER TABLE positions_v4 RENAME TO positions;
      CREATE INDEX IF NOT EXISTS idx_positions_account ON positions(account_id, opened_at DESC);

      ALTER TABLE orders ADD COLUMN account_id TEXT NOT NULL DEFAULT 'default';
      CREATE INDEX IF NOT EXISTS idx_orders_account_created ON orders(account_id, created_at DESC);

      ALTER TABLE fills ADD COLUMN account_id TEXT NOT NULL DEFAULT 'default';
      DROP INDEX IF EXISTS idx_fills_exec_id;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_fills_account_exec_id ON fills(account_id, exec_id) WHERE exec_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_fills_account_filled ON fills(account_id, filled_at DESC);

      ALTER TABLE trades ADD COLUMN account_id TEXT NOT NULL DEFAULT 'default';
      CREATE INDEX IF NOT EXISTS idx_trades_account_closed ON trades(account_id, closed_at DESC);

      CREATE TABLE equity_snapshots_v4 (
        account_id TEXT NOT NULL DEFAULT 'default',
        timestamp INTEGER NOT NULL,
        total_equity REAL NOT NULL,
        unrealized_pnl REAL NOT NULL,
        realized_pnl REAL NOT NULL,
        gross_leverage REAL NOT NULL,
        drawdown_pct REAL NOT NULL,
        PRIMARY KEY (account_id, timestamp)
      );
      INSERT INTO equity_snapshots_v4 (account_id, timestamp, total_equity, unrealized_pnl, realized_pnl, gross_leverage, drawdown_pct)
      SELECT 'default', timestamp, total_equity, unrealized_pnl, realized_pnl, gross_leverage, drawdown_pct
      FROM equity_snapshots;
      DROP TABLE equity_snapshots;
      ALTER TABLE equity_snapshots_v4 RENAME TO equity_snapshots;

      CREATE TABLE funding_events_v4 (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL DEFAULT 'default',
        exec_id TEXT NOT NULL,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL,
        position_qty REAL NOT NULL,
        funding_rate REAL NOT NULL,
        fee_usdt REAL NOT NULL,
        allocated_sleeves_json TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        UNIQUE (account_id, exec_id)
      );
      INSERT INTO funding_events_v4 (id, account_id, exec_id, symbol, side, position_qty, funding_rate, fee_usdt, allocated_sleeves_json, timestamp)
      SELECT id, 'default', exec_id, symbol, side, position_qty, funding_rate, fee_usdt, allocated_sleeves_json, timestamp
      FROM funding_events;
      DROP TABLE funding_events;
      ALTER TABLE funding_events_v4 RENAME TO funding_events;
      CREATE INDEX IF NOT EXISTS idx_funding_events_account_ts ON funding_events(account_id, timestamp DESC);

      ALTER TABLE audit_logs ADD COLUMN account_id TEXT NOT NULL DEFAULT 'default';
      CREATE INDEX IF NOT EXISTS idx_audit_logs_account_ts ON audit_logs(account_id, id DESC);

      ALTER TABLE agent_runs ADD COLUMN account_id TEXT NOT NULL DEFAULT 'default';
      CREATE INDEX IF NOT EXISTS idx_agent_runs_account_created ON agent_runs(account_id, created_at DESC);

      ALTER TABLE agent_proposals ADD COLUMN account_id TEXT NOT NULL DEFAULT 'default';
      CREATE INDEX IF NOT EXISTS idx_agent_proposals_account_status ON agent_proposals(account_id, status, created_at DESC);
    `,
  },
  {
    id: 5,
    name: 'v5_alert_rules',
    sql: `
      CREATE TABLE IF NOT EXISTS alert_rules (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL DEFAULT 'default',
        rule_type TEXT NOT NULL,
        symbol TEXT,
        threshold REAL NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        cooldown_min INTEGER NOT NULL DEFAULT 15,
        last_triggered_at INTEGER,
        trigger_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_alert_rules_account_enabled ON alert_rules(account_id, enabled, created_at DESC);
    `,
  },
  {
    id: 6,
    name: 'v6_custom_strategies',
    sql: `
      CREATE TABLE IF NOT EXISTS custom_strategies (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        version TEXT NOT NULL,
        spec_json TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_custom_strategies_active_updated ON custom_strategies(active DESC, updated_at DESC);
    `,
  },
  {
    id: 7,
    name: 'v7_isolated_strategy_lab',
    sql: `
      CREATE TABLE IF NOT EXISTS lab_candles (
        symbol TEXT NOT NULL,
        timeframe TEXT NOT NULL,
        open_time INTEGER NOT NULL,
        close_time INTEGER NOT NULL,
        open REAL NOT NULL,
        high REAL NOT NULL,
        low REAL NOT NULL,
        close REAL NOT NULL,
        volume REAL NOT NULL,
        quote_volume REAL NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'BYBIT_PUBLIC',
        PRIMARY KEY (symbol, timeframe, open_time)
      );
      CREATE INDEX IF NOT EXISTS idx_lab_candles_lookup ON lab_candles(symbol, timeframe, open_time);

      CREATE TABLE IF NOT EXISTS lab_funding_rates (
        symbol TEXT NOT NULL,
        funding_time INTEGER NOT NULL,
        funding_rate REAL NOT NULL,
        PRIMARY KEY (symbol, funding_time)
      );
      CREATE INDEX IF NOT EXISTS idx_lab_funding_lookup ON lab_funding_rates(symbol, funding_time);

      CREATE TABLE IF NOT EXISTS lab_runs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        strategy_id TEXT,
        source_type TEXT NOT NULL,
        preset TEXT,
        timeframe TEXT NOT NULL,
        status TEXT NOT NULL,
        config_json TEXT NOT NULL,
        strategy_spec_json TEXT,
        metrics_json TEXT,
        equity_curve_json TEXT,
        error_text TEXT,
        promoted_strategy_id TEXT,
        deployed_account_id TEXT,
        deployed_at INTEGER,
        created_at INTEGER NOT NULL,
        completed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_lab_runs_created ON lab_runs(created_at DESC);

      CREATE TABLE IF NOT EXISTS lab_trades (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        symbol TEXT NOT NULL,
        engine TEXT NOT NULL,
        side TEXT NOT NULL,
        qty REAL NOT NULL,
        entry_price REAL NOT NULL,
        exit_price REAL NOT NULL,
        entry_time INTEGER NOT NULL,
        exit_time INTEGER NOT NULL,
        stop_loss REAL NOT NULL,
        exit_reason TEXT NOT NULL,
        unit_index INTEGER NOT NULL DEFAULT 1,
        gross_pnl REAL NOT NULL,
        fees_usdt REAL NOT NULL,
        funding_usdt REAL NOT NULL DEFAULT 0,
        net_pnl REAL NOT NULL,
        pnl_pct_equity REAL NOT NULL,
        r_multiple REAL NOT NULL,
        FOREIGN KEY (run_id) REFERENCES lab_runs(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_lab_trades_run_exit ON lab_trades(run_id, exit_time DESC);
    `,
  },
  {
    id: 8,
    name: 'v8_idls_v2_collateral_and_funding',
    sql: `
      ALTER TABLE positions ADD COLUMN cumulative_funding_usdt REAL NOT NULL DEFAULT 0;
      ALTER TABLE positions ADD COLUMN funding_interval_hour INTEGER NOT NULL DEFAULT 8;

      ALTER TABLE account_wallet_snapshots ADD COLUMN btc_spot_qty REAL;
      ALTER TABLE account_wallet_snapshots ADD COLUMN btc_spot_value_usdt REAL;
      ALTER TABLE account_wallet_snapshots ADD COLUMN collateral_value_ratio REAL;
      ALTER TABLE account_wallet_snapshots ADD COLUMN usdt_wallet_balance REAL;
      ALTER TABLE account_wallet_snapshots ADD COLUMN usdt_borrow_balance REAL;
      ALTER TABLE account_wallet_snapshots ADD COLUMN estimated_borrow_apr_pct REAL;
    `,
  },
  {
    id: 9,
    name: 'v9_lab_symbol_metadata',
    sql: `
      CREATE TABLE IF NOT EXISTS lab_symbol_metadata (
        symbol TEXT PRIMARY KEY,
        listing_time INTEGER,
        status TEXT NOT NULL DEFAULT 'ACTIVE',
        source TEXT NOT NULL DEFAULT 'BYBIT_PUBLIC',
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_lab_symbol_meta_status ON lab_symbol_metadata(status);
    `,
  },
  {
    id: 10,
    name: 'v10_spot_overlay_persistence',
    sql: `
      CREATE TABLE IF NOT EXISTS account_spot_overlay_state (
        account_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 0,
        symbol TEXT NOT NULL DEFAULT 'BTCUSDT',
        target_weight REAL NOT NULL DEFAULT 1.0,
        btc_haircut_pct REAL NOT NULL DEFAULT 5.0,
        usdt_borrow_apr_pct REAL NOT NULL DEFAULT 12.0,
        spot_fee_bps REAL NOT NULL DEFAULT 10.0,
        paper_btc_qty REAL NOT NULL DEFAULT 0,
        paper_usdt_cash REAL NOT NULL DEFAULT 0,
        last_spot_rebalance_at INTEGER NOT NULL DEFAULT 0,
        last_borrow_accrual_at INTEGER NOT NULL DEFAULT 0,
        last_funding_settle_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
    `,
  },
  {
    id: 11,
    name: 'v11_wallet_holdings_and_margin_rates',
    sql: `
      ALTER TABLE account_wallet_snapshots ADD COLUMN coins_json TEXT;
      ALTER TABLE account_wallet_snapshots ADD COLUMN account_im_rate_pct REAL;
      ALTER TABLE account_wallet_snapshots ADD COLUMN account_mm_rate_pct REAL;
      ALTER TABLE account_wallet_snapshots ADD COLUMN total_maintenance_margin_usdt REAL;
    `,
  },
  {
    id: 12,
    name: 'v12_strategy_action_history',
    sql: `
      CREATE TABLE IF NOT EXISTS strategy_action_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id TEXT NOT NULL DEFAULT 'default',
        timestamp INTEGER NOT NULL,
        strategy_id TEXT,
        strategy_name TEXT NOT NULL,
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
        details_json TEXT,
        bar_close_time INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_strategy_actions_account_ts
        ON strategy_action_history(account_id, timestamp DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_strategy_actions_account_cat
        ON strategy_action_history(account_id, category, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_strategy_actions_account_sym
        ON strategy_action_history(account_id, symbol, timestamp DESC);
    `,
  },
  {
    id: 13,
    name: 'v13_market_data_prefs',
    sql: `
      CREATE TABLE IF NOT EXISTS market_data_prefs (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        preferred_feed TEXT NOT NULL DEFAULT 'AUTO',
        updated_at INTEGER NOT NULL
      );
    `,
  },
  {
    id: 14,
    name: 'v14_notifications_ai_schedule_and_trade_journals',
    sql: `
      CREATE TABLE IF NOT EXISTS notification_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        telegram_credentials_enc TEXT,
        telegram_bot_token_masked TEXT NOT NULL DEFAULT '',
        telegram_chat_id_masked TEXT NOT NULL DEFAULT '',
        telegram_enabled INTEGER NOT NULL DEFAULT 0,
        uta_discord_webhook_url TEXT NOT NULL DEFAULT '',
        share_with_uta INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL DEFAULT 'default',
        account_name TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL,
        severity TEXT NOT NULL,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        symbol TEXT,
        meta_json TEXT,
        read_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_notifications_created_at
        ON notifications(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_notifications_read_at
        ON notifications(read_at, created_at DESC);

      CREATE TABLE IF NOT EXISTS ai_desk_schedules (
        account_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 0,
        cadence TEXT NOT NULL DEFAULT 'DAILY_UTC',
        utc_hour INTEGER NOT NULL DEFAULT 0,
        include_uta INTEGER NOT NULL DEFAULT 1,
        auto_dispatch_alerts INTEGER NOT NULL DEFAULT 0,
        last_run_at INTEGER,
        next_run_at INTEGER,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS trade_journals (
        trade_source TEXT NOT NULL DEFAULT 'ACCOUNT',
        trade_id TEXT NOT NULL,
        account_id TEXT NOT NULL DEFAULT 'default',
        rating INTEGER,
        tags_json TEXT NOT NULL DEFAULT '[]',
        notes TEXT NOT NULL DEFAULT '',
        reviewed_at INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (trade_source, trade_id)
      );
      CREATE INDEX IF NOT EXISTS idx_trade_journals_updated_at
        ON trade_journals(updated_at DESC);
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
