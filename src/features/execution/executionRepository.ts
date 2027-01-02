import type Database from 'better-sqlite3';
import type {
  EngineType,
  ExitReason,
  FillRecord,
  FundingEvent,
  OrderMode,
  OrderRecord,
  OrderStatus,
  Position,
  PositionSide,
  SignalDirection,
  SleeveState,
  Timeframe,
  TradeRecord,
  TradingSymbol,
  WalletCoinHolding,
  WalletSnapshot,
} from '../../../shared/schemas/trading';

interface SleeveRow {
  account_id: string;
  id: string;
  symbol: TradingSymbol;
  engine: EngineType;
  timeframe: Timeframe;
  enabled: number;
  allocated_equity: number;
  realized_pnl: number;
  current_side: PositionSide | null;
  raw_signal: number;
  lockout_direction: PositionSide | null;
  lockout_reason: ExitReason | null;
  ema20: number | null;
  atr14: number | null;
  keltner_upper: number | null;
  keltner_lower: number | null;
  supertrend_value: number | null;
  supertrend_dir: number;
  ema200: number | null;
  last_evaluated_close_time: number | null;
}

interface PositionRow {
  id: string;
  account_id: string;
  sleeve_id: string;
  symbol: TradingSymbol;
  engine: EngineType;
  side: PositionSide;
  qty: number;
  entry_price: number;
  mark_price: number;
  stop_loss: number;
  take_profit: number | null;
  trailing_stop_price: number | null;
  leverage: number;
  notional_usdt: number;
  margin_usdt: number;
  sl_distance_pct: number;
  exchange_order_id: string;
  opened_at: number;
  cumulative_funding_usdt?: number;
  funding_interval_hour?: number;
}

interface OrderRow {
  id: string;
  account_id: string;
  sleeve_id: string;
  symbol: TradingSymbol;
  side: PositionSide;
  order_type: OrderMode;
  qty: number;
  filled_qty: number;
  remaining_qty: number;
  price: number | null;
  avg_fill_price: number | null;
  stop_loss: number | null;
  take_profit: number | null;
  tpsl_mode: string;
  stop_order_type: string | null;
  reduce_only: number;
  status: OrderStatus;
  exchange_order_id: string | null;
  order_link_id: string;
  expires_at: number | null;
  benchmark_price: number | null;
  slippage_bps: number | null;
  slippage_usdt: number | null;
  chase_attempts: number;
  slice_index: number | null;
  slice_total: number | null;
  created_at: number;
  updated_at: number;
}

interface FillRow {
  id: string;
  account_id: string;
  order_id: string;
  sleeve_id: string;
  symbol: TradingSymbol;
  side: PositionSide;
  qty: number;
  fill_price: number;
  benchmark_price: number | null;
  slippage_bps: number | null;
  slippage_usdt: number | null;
  fee_usdt: number;
  is_maker: number;
  algo_type: OrderMode;
  chase_attempts: number;
  filled_at: number;
}

interface FundingEventRow {
  id: string;
  account_id: string;
  exec_id: string;
  symbol: TradingSymbol;
  side: PositionSide;
  position_qty: number;
  funding_rate: number;
  fee_usdt: number;
  allocated_sleeves_json: string;
  timestamp: number;
}

interface WalletSnapshotRow {
  account_id: string;
  source: string;
  total_equity_usdt: number;
  available_balance_usdt: number;
  total_margin_balance_usdt: number;
  cumulative_funding_usdt: number;
  coins_json?: string | null;
  btc_spot_qty?: number | null;
  btc_spot_value_usdt?: number | null;
  collateral_value_ratio?: number | null;
  usdt_wallet_balance?: number | null;
  usdt_borrow_balance?: number | null;
  estimated_borrow_apr_pct?: number | null;
  account_im_rate_pct?: number | null;
  account_mm_rate_pct?: number | null;
  total_maintenance_margin_usdt?: number | null;
  updated_at: number;
}

interface TradeRow {
  id: string;
  account_id: string;
  sleeve_id: string;
  symbol: TradingSymbol;
  engine: EngineType;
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
  order_type: OrderMode;
  opened_at: number;
  closed_at: number;
}

function clampSignal(v: number): SignalDirection {
  if (v > 0) return 1;
  if (v < 0) return -1;
  return 0;
}

export class ExecutionRepository {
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

  private mapSleeveRow(row: SleeveRow): SleeveState {
    return {
      id: row.id,
      accountId: this.accountId,
      accountName: this.accountName,
      symbol: row.symbol,
      engine: row.engine,
      timeframe: row.timeframe,
      enabled: row.enabled === 1,
      allocatedEquity: row.allocated_equity,
      realizedPnl: row.realized_pnl,
      unrealizedPnl: 0,
      currentSide: row.current_side,
      rawSignal: clampSignal(row.raw_signal),
      lockoutDirection: row.lockout_direction,
      lockoutReason: row.lockout_reason,
      ema20: row.ema20,
      atr14: row.atr14,
      keltnerUpper: row.keltner_upper,
      keltnerLower: row.keltner_lower,
      supertrendValue: row.supertrend_value,
      supertrendDir: clampSignal(row.supertrend_dir),
      ema200: row.ema200,
      lastEvaluatedCloseTime: row.last_evaluated_close_time,
    };
  }

  public getSleeves(): SleeveState[] {
    const rows = this.db
      .prepare('SELECT * FROM sleeves WHERE account_id = ? ORDER BY symbol ASC, engine ASC')
      .all(this.accountId) as SleeveRow[];
    return rows.map((row) => this.mapSleeveRow(row));
  }

  public getSleeveById(id: string): SleeveState | null {
    const row = this.db
      .prepare('SELECT * FROM sleeves WHERE account_id = ? AND id = ?')
      .get(this.accountId, id) as SleeveRow | undefined;
    if (!row) return null;
    return this.mapSleeveRow(row);
  }

  public replaceSleeves(sleeves: readonly SleeveState[]): void {
    const del = this.db.prepare('DELETE FROM sleeves WHERE account_id = ?');
    const ins = this.db.prepare(`
      INSERT INTO sleeves (
        account_id, id, symbol, engine, timeframe, enabled, allocated_equity, realized_pnl,
        current_side, raw_signal, lockout_direction, lockout_reason,
        ema20, atr14, keltner_upper, keltner_lower, supertrend_value, supertrend_dir,
        ema200, last_evaluated_close_time
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const tx = this.db.transaction(() => {
      del.run(this.accountId);
      for (const s of sleeves) {
        ins.run(
          this.accountId,
          s.id,
          s.symbol,
          s.engine,
          s.timeframe,
          s.enabled ? 1 : 0,
          s.allocatedEquity,
          s.realizedPnl,
          s.currentSide,
          s.rawSignal,
          s.lockoutDirection,
          s.lockoutReason,
          s.ema20,
          s.atr14,
          s.keltnerUpper,
          s.keltnerLower,
          s.supertrendValue,
          s.supertrendDir,
          s.ema200,
          s.lastEvaluatedCloseTime
        );
      }
    });
    tx();
  }

  public updateSleeve(sleeve: SleeveState): void {
    this.db
      .prepare(`
        UPDATE sleeves SET
          timeframe = ?,
          enabled = ?,
          allocated_equity = ?,
          realized_pnl = ?,
          current_side = ?,
          raw_signal = ?,
          lockout_direction = ?,
          lockout_reason = ?,
          ema20 = ?,
          atr14 = ?,
          keltner_upper = ?,
          keltner_lower = ?,
          supertrend_value = ?,
          supertrend_dir = ?,
          ema200 = ?,
          last_evaluated_close_time = ?
        WHERE account_id = ? AND id = ?
      `)
      .run(
        sleeve.timeframe,
        sleeve.enabled ? 1 : 0,
        sleeve.allocatedEquity,
        sleeve.realizedPnl,
        sleeve.currentSide,
        sleeve.rawSignal,
        sleeve.lockoutDirection,
        sleeve.lockoutReason,
        sleeve.ema20,
        sleeve.atr14,
        sleeve.keltnerUpper,
        sleeve.keltnerLower,
        sleeve.supertrendValue,
        sleeve.supertrendDir,
        sleeve.ema200,
        sleeve.lastEvaluatedCloseTime,
        this.accountId,
        sleeve.id
      );
  }

  public setAllSleevesEnabled(enabled: boolean): number {
    const info = this.db
      .prepare('UPDATE sleeves SET enabled = ? WHERE account_id = ?')
      .run(enabled ? 1 : 0, this.accountId);
    return info.changes;
  }

  private mapPositionRow(row: PositionRow, markPriceOverride?: number): Position {
    const mark = markPriceOverride ?? row.mark_price;
    const diff = row.side === 'LONG' ? mark - row.entry_price : row.entry_price - mark;
    const unrealizedPnl = Number((diff * row.qty).toFixed(2));
    const unrealizedPnlPct =
      row.margin_usdt > 0 ? Number(((unrealizedPnl / row.margin_usdt) * 100).toFixed(2)) : 0;

    return {
      id: row.id,
      accountId: this.accountId,
      accountName: this.accountName,
      sleeveId: row.sleeve_id,
      symbol: row.symbol,
      engine: row.engine,
      side: row.side,
      qty: row.qty,
      entryPrice: row.entry_price,
      markPrice: mark,
      stopLoss: row.stop_loss,
      takeProfit: row.take_profit,
      trailingStopPrice: row.trailing_stop_price,
      leverage: row.leverage,
      notionalUsdt: row.notional_usdt,
      marginUsdt: row.margin_usdt,
      unrealizedPnl,
      unrealizedPnlPct,
      slDistancePct: row.sl_distance_pct,
      exchangeOrderId: row.exchange_order_id,
      openedAt: row.opened_at,
      cumulativeFundingUsdt: row.cumulative_funding_usdt ?? 0,
      fundingIntervalHour: row.funding_interval_hour ?? 8,
    };
  }

  public getPositions(priceLookup?: (symbol: TradingSymbol) => number): Position[] {
    const rows = this.db
      .prepare('SELECT * FROM positions WHERE account_id = ? ORDER BY opened_at DESC')
      .all(this.accountId) as PositionRow[];
    return rows.map((row) =>
      this.mapPositionRow(row, priceLookup ? priceLookup(row.symbol) : undefined)
    );
  }

  public getPositionBySleeveId(sleeveId: string): Position | null {
    const row = this.db
      .prepare('SELECT * FROM positions WHERE account_id = ? AND sleeve_id = ?')
      .get(this.accountId, sleeveId) as PositionRow | undefined;
    if (!row) return null;
    return this.mapPositionRow(row);
  }

  public upsertPosition(pos: Position): void {
    this.db
      .prepare(`
        INSERT INTO positions (
          id, account_id, sleeve_id, symbol, engine, side, qty, entry_price, mark_price,
          stop_loss, take_profit, trailing_stop_price, leverage, notional_usdt,
          margin_usdt, sl_distance_pct, exchange_order_id, opened_at,
          cumulative_funding_usdt, funding_interval_hour
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, sleeve_id) DO UPDATE SET
          engine = excluded.engine,
          side = excluded.side,
          qty = excluded.qty,
          entry_price = excluded.entry_price,
          mark_price = excluded.mark_price,
          stop_loss = excluded.stop_loss,
          take_profit = excluded.take_profit,
          trailing_stop_price = excluded.trailing_stop_price,
          leverage = excluded.leverage,
          notional_usdt = excluded.notional_usdt,
          margin_usdt = excluded.margin_usdt,
          sl_distance_pct = excluded.sl_distance_pct,
          exchange_order_id = excluded.exchange_order_id,
          cumulative_funding_usdt = excluded.cumulative_funding_usdt,
          funding_interval_hour = excluded.funding_interval_hour
      `)
      .run(
        pos.id,
        this.accountId,
        pos.sleeveId,
        pos.symbol,
        pos.engine,
        pos.side,
        pos.qty,
        pos.entryPrice,
        pos.markPrice,
        pos.stopLoss,
        pos.takeProfit,
        pos.trailingStopPrice,
        pos.leverage,
        pos.notionalUsdt,
        pos.marginUsdt,
        pos.slDistancePct,
        pos.exchangeOrderId,
        pos.openedAt,
        pos.cumulativeFundingUsdt ?? 0,
        pos.fundingIntervalHour ?? 8
      );
  }

  public incrementPositionFunding(sleeveId: string, deltaUsdt: number, fundingIntervalHour?: number): void {
    if (fundingIntervalHour !== undefined) {
      this.db
        .prepare(
          'UPDATE positions SET cumulative_funding_usdt = cumulative_funding_usdt + ?, funding_interval_hour = ? WHERE account_id = ? AND sleeve_id = ?'
        )
        .run(deltaUsdt, fundingIntervalHour, this.accountId, sleeveId);
    } else {
      this.db
        .prepare(
          'UPDATE positions SET cumulative_funding_usdt = cumulative_funding_usdt + ? WHERE account_id = ? AND sleeve_id = ?'
        )
        .run(deltaUsdt, this.accountId, sleeveId);
    }
  }

  public deletePositionBySleeveId(sleeveId: string): void {
    this.db
      .prepare('DELETE FROM positions WHERE account_id = ? AND sleeve_id = ?')
      .run(this.accountId, sleeveId);
  }

  public clearAllPositions(): void {
    this.db.prepare('DELETE FROM positions WHERE account_id = ?').run(this.accountId);
  }

  public recordOrder(order: {
    id: string;
    sleeveId: string;
    symbol: TradingSymbol;
    side: PositionSide;
    orderType: OrderMode;
    qty: number;
    filledQty?: number;
    remainingQty?: number;
    price: number | null;
    avgFillPrice?: number | null;
    stopLoss: number | null;
    takeProfit: number | null;
    tpslMode?: 'PARTIAL' | 'FULL';
    stopOrderType?: string | null;
    reduceOnly: boolean;
    status: OrderStatus;
    exchangeOrderId: string;
    orderLinkId?: string;
    expiresAt?: number | null;
    benchmarkPrice?: number | null;
    slippageBps?: number | null;
    slippageUsdt?: number | null;
    chaseAttempts?: number;
    sliceIndex?: number | null;
    sliceTotal?: number | null;
    timestamp: number;
  }): void {
    const filledQty = order.filledQty ?? (order.status === 'FILLED' ? order.qty : 0);
    const remainingQty = order.remainingQty ?? Math.max(0, Number((order.qty - filledQty).toFixed(8)));
    const avgFillPrice = order.avgFillPrice ?? (order.status === 'FILLED' ? order.price : null);

    this.db
      .prepare(`
        INSERT INTO orders (
          id, account_id, sleeve_id, symbol, side, order_type, qty, filled_qty, remaining_qty,
          price, avg_fill_price, stop_loss, take_profit, tpsl_mode, stop_order_type,
          reduce_only, status, exchange_order_id, order_link_id, expires_at,
          benchmark_price, slippage_bps, slippage_usdt, chase_attempts, slice_index, slice_total,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        order.id,
        this.accountId,
        order.sleeveId,
        order.symbol,
        order.side,
        order.orderType,
        order.qty,
        filledQty,
        remainingQty,
        order.price,
        avgFillPrice,
        order.stopLoss,
        order.takeProfit,
        order.tpslMode ?? 'PARTIAL',
        order.stopOrderType ?? null,
        order.reduceOnly ? 1 : 0,
        order.status,
        order.exchangeOrderId,
        order.orderLinkId ?? order.id.slice(0, 32),
        order.expiresAt ?? null,
        order.benchmarkPrice ?? null,
        order.slippageBps ?? null,
        order.slippageUsdt ?? null,
        order.chaseAttempts ?? 0,
        order.sliceIndex ?? null,
        order.sliceTotal ?? null,
        order.timestamp,
        order.timestamp
      );
  }

  public updateOrderState(
    id: string,
    patch: {
      status?: OrderStatus;
      filledQty?: number;
      remainingQty?: number;
      price?: number | null;
      avgFillPrice?: number | null;
      exchangeOrderId?: string;
      stopOrderType?: string | null;
      benchmarkPrice?: number | null;
      slippageBps?: number | null;
      slippageUsdt?: number | null;
      chaseAttempts?: number;
    }
  ): void {
    const current = this.getOrderById(id);
    if (!current) return;
    this.db
      .prepare(`
        UPDATE orders SET
          status = ?,
          filled_qty = ?,
          remaining_qty = ?,
          price = ?,
          avg_fill_price = ?,
          exchange_order_id = ?,
          stop_order_type = ?,
          benchmark_price = ?,
          slippage_bps = ?,
          slippage_usdt = ?,
          chase_attempts = ?,
          updated_at = ?
        WHERE account_id = ? AND id = ?
      `)
      .run(
        patch.status ?? current.status,
        patch.filledQty ?? current.filledQty,
        patch.remainingQty ?? current.remainingQty,
        patch.price !== undefined ? patch.price : current.price,
        patch.avgFillPrice !== undefined ? patch.avgFillPrice : current.avgFillPrice,
        patch.exchangeOrderId ?? current.exchangeOrderId,
        patch.stopOrderType !== undefined ? patch.stopOrderType : current.stopOrderType,
        patch.benchmarkPrice !== undefined ? patch.benchmarkPrice : current.benchmarkPrice,
        patch.slippageBps !== undefined ? patch.slippageBps : current.slippageBps,
        patch.slippageUsdt !== undefined ? patch.slippageUsdt : current.slippageUsdt,
        patch.chaseAttempts !== undefined ? patch.chaseAttempts : current.chaseAttempts,
        Date.now(),
        this.accountId,
        id
      );
  }

  private mapOrderRow(row: OrderRow): OrderRecord {
    return {
      id: row.id,
      accountId: this.accountId,
      accountName: this.accountName,
      sleeveId: row.sleeve_id,
      symbol: row.symbol,
      side: row.side,
      orderType: row.order_type,
      qty: row.qty,
      filledQty: row.filled_qty,
      remainingQty: row.remaining_qty,
      price: row.price,
      avgFillPrice: row.avg_fill_price,
      stopLoss: row.stop_loss,
      takeProfit: row.take_profit,
      tpslMode: row.tpsl_mode === 'FULL' ? 'FULL' : 'PARTIAL',
      stopOrderType: row.stop_order_type,
      reduceOnly: row.reduce_only === 1,
      status: row.status,
      exchangeOrderId: row.exchange_order_id ?? '',
      orderLinkId: row.order_link_id ?? '',
      expiresAt: row.expires_at,
      benchmarkPrice: row.benchmark_price ?? null,
      slippageBps: row.slippage_bps ?? null,
      slippageUsdt: row.slippage_usdt ?? null,
      chaseAttempts: row.chase_attempts ?? 0,
      sliceIndex: row.slice_index ?? null,
      sliceTotal: row.slice_total ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  public getOrderById(id: string): OrderRecord | null {
    const row = this.db
      .prepare('SELECT * FROM orders WHERE account_id = ? AND id = ?')
      .get(this.accountId, id) as OrderRow | undefined;
    return row ? this.mapOrderRow(row) : null;
  }

  public getOrderByExchangeOrLinkId(
    exchangeOrderId: string,
    orderLinkId?: string
  ): OrderRecord | null {
    if (exchangeOrderId) {
      const byEx = this.db
        .prepare('SELECT * FROM orders WHERE account_id = ? AND exchange_order_id = ? LIMIT 1')
        .get(this.accountId, exchangeOrderId) as OrderRow | undefined;
      if (byEx) return this.mapOrderRow(byEx);
    }
    if (orderLinkId) {
      const byLink = this.db
        .prepare('SELECT * FROM orders WHERE account_id = ? AND order_link_id = ? LIMIT 1')
        .get(this.accountId, orderLinkId) as OrderRow | undefined;
      if (byLink) return this.mapOrderRow(byLink);
    }
    return null;
  }

  public getRecentOrders(limit: number = 80): OrderRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM orders WHERE account_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(this.accountId, limit) as OrderRow[];
    return rows.map((r) => this.mapOrderRow(r));
  }

  public cancelOpenOrdersInDb(): number {
    const info = this.db
      .prepare(
        "UPDATE orders SET status = 'CANCELLED', remaining_qty = 0, updated_at = ? WHERE account_id = ? AND status IN ('OPEN', 'PENDING', 'PARTIALLY_FILLED')"
      )
      .run(Date.now(), this.accountId);
    return info.changes;
  }

  public hasExecId(execId: string): boolean {
    if (!execId) return false;
    const fillRow = this.db
      .prepare('SELECT 1 as found FROM fills WHERE account_id = ? AND exec_id = ? LIMIT 1')
      .get(this.accountId, execId) as { found: number } | undefined;
    if (fillRow) return true;
    const fundingRow = this.db
      .prepare('SELECT 1 as found FROM funding_events WHERE account_id = ? AND exec_id = ? LIMIT 1')
      .get(this.accountId, execId) as { found: number } | undefined;
    return Boolean(fundingRow);
  }

  public getOrderFillSummary(orderId: string): {
    count: number;
    totalQty: number;
    totalNotional: number;
    syntheticCount: number;
  } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) as cnt,
                COALESCE(SUM(qty), 0) as total_qty,
                COALESCE(SUM(qty * fill_price), 0) as total_notional,
                COALESCE(SUM(CASE WHEN exec_id IS NULL THEN 1 ELSE 0 END), 0) as synth_cnt
         FROM fills
         WHERE account_id = ? AND order_id = ?`
      )
      .get(this.accountId, orderId) as
      | { cnt: number; total_qty: number; total_notional: number; synth_cnt: number }
      | undefined;
    return {
      count: Number(row?.cnt ?? 0),
      totalQty: Number(row?.total_qty ?? 0),
      totalNotional: Number(row?.total_notional ?? 0),
      syntheticCount: Number(row?.synth_cnt ?? 0),
    };
  }

  public deleteSyntheticFillsForOrder(orderId: string): number {
    const info = this.db
      .prepare('DELETE FROM fills WHERE account_id = ? AND order_id = ? AND exec_id IS NULL')
      .run(this.accountId, orderId);
    return info.changes;
  }

  public recordFill(fill: {
    id: string;
    execId?: string | null;
    orderId: string;
    sleeveId: string;
    symbol: TradingSymbol;
    side: PositionSide;
    qty: number;
    fillPrice: number;
    benchmarkPrice?: number | null;
    slippageBps?: number | null;
    slippageUsdt?: number | null;
    feeUsdt: number;
    isMaker: boolean;
    algoType?: OrderMode;
    chaseAttempts?: number;
    filledAt: number;
  }): boolean {
    if (fill.execId && this.hasExecId(fill.execId)) {
      return false;
    }
    this.db
      .prepare(`
        INSERT INTO fills (
          id, account_id, exec_id, order_id, sleeve_id, symbol, side, qty, fill_price,
          benchmark_price, slippage_bps, slippage_usdt, fee_usdt, is_maker,
          algo_type, chase_attempts, filled_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        fill.id,
        this.accountId,
        fill.execId ?? null,
        fill.orderId,
        fill.sleeveId,
        fill.symbol,
        fill.side,
        fill.qty,
        fill.fillPrice,
        fill.benchmarkPrice ?? null,
        fill.slippageBps ?? null,
        fill.slippageUsdt ?? null,
        fill.feeUsdt,
        fill.isMaker ? 1 : 0,
        fill.algoType ?? (fill.isMaker ? 'POST_ONLY_LIMIT' : 'MARKET'),
        fill.chaseAttempts ?? 0,
        fill.filledAt
      );
    return true;
  }

  public getRecentFills(limit: number = 120): FillRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM fills WHERE account_id = ? ORDER BY filled_at DESC LIMIT ?')
      .all(this.accountId, limit) as FillRow[];
    return rows.map((row) => ({
      id: row.id,
      accountId: this.accountId,
      accountName: this.accountName,
      orderId: row.order_id,
      sleeveId: row.sleeve_id,
      symbol: row.symbol,
      side: row.side,
      qty: row.qty,
      fillPrice: row.fill_price,
      benchmarkPrice: row.benchmark_price ?? null,
      slippageBps: row.slippage_bps ?? null,
      slippageUsdt: row.slippage_usdt ?? null,
      feeUsdt: row.fee_usdt,
      isMaker: row.is_maker === 1,
      algoType: row.algo_type ?? (row.is_maker === 1 ? 'POST_ONLY_LIMIT' : 'MARKET'),
      chaseAttempts: row.chase_attempts ?? 0,
      filledAt: row.filled_at,
    }));
  }

  public recordFundingEvent(event: FundingEvent): boolean {
    if (this.hasExecId(event.execId)) {
      return false;
    }
    this.db
      .prepare(`
        INSERT INTO funding_events (
          id, account_id, exec_id, symbol, side, position_qty, funding_rate, fee_usdt, allocated_sleeves_json, timestamp
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        event.id,
        this.accountId,
        event.execId,
        event.symbol,
        event.side,
        event.positionQty,
        event.fundingRate,
        event.feeUsdt,
        JSON.stringify(event.allocatedSleeves),
        event.timestamp
      );
    return true;
  }

  public getFundingEvents(limit: number = 100): FundingEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM funding_events WHERE account_id = ? ORDER BY timestamp DESC LIMIT ?')
      .all(this.accountId, limit) as FundingEventRow[];
    return rows.map((row) => ({
      id: row.id,
      accountId: this.accountId,
      accountName: this.accountName,
      execId: row.exec_id,
      symbol: row.symbol,
      side: row.side,
      positionQty: row.position_qty,
      fundingRate: row.funding_rate,
      feeUsdt: row.fee_usdt,
      allocatedSleeves: JSON.parse(row.allocated_sleeves_json) as Array<{
        sleeveId: string;
        feeUsdt: number;
      }>,
      timestamp: row.timestamp,
    }));
  }

  public getCumulativeFundingUsdt(): number {
    const row = this.db
      .prepare('SELECT COALESCE(SUM(fee_usdt), 0) as total FROM funding_events WHERE account_id = ?')
      .get(this.accountId) as { total: number };
    return Number((row.total ?? 0).toFixed(4));
  }

  public saveWalletSnapshot(snapshot: WalletSnapshot): void {
    const coinsJson =
      snapshot.coins && snapshot.coins.length > 0 ? JSON.stringify(snapshot.coins) : null;
    this.db
      .prepare(`
        INSERT INTO account_wallet_snapshots (
          account_id, source, total_equity_usdt, available_balance_usdt, total_margin_balance_usdt,
          cumulative_funding_usdt, coins_json, btc_spot_qty, btc_spot_value_usdt, collateral_value_ratio,
          usdt_wallet_balance, usdt_borrow_balance, estimated_borrow_apr_pct,
          account_im_rate_pct, account_mm_rate_pct, total_maintenance_margin_usdt, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id) DO UPDATE SET
          source = excluded.source,
          total_equity_usdt = excluded.total_equity_usdt,
          available_balance_usdt = excluded.available_balance_usdt,
          total_margin_balance_usdt = excluded.total_margin_balance_usdt,
          cumulative_funding_usdt = excluded.cumulative_funding_usdt,
          coins_json = excluded.coins_json,
          btc_spot_qty = excluded.btc_spot_qty,
          btc_spot_value_usdt = excluded.btc_spot_value_usdt,
          collateral_value_ratio = excluded.collateral_value_ratio,
          usdt_wallet_balance = excluded.usdt_wallet_balance,
          usdt_borrow_balance = excluded.usdt_borrow_balance,
          estimated_borrow_apr_pct = excluded.estimated_borrow_apr_pct,
          account_im_rate_pct = excluded.account_im_rate_pct,
          account_mm_rate_pct = excluded.account_mm_rate_pct,
          total_maintenance_margin_usdt = excluded.total_maintenance_margin_usdt,
          updated_at = excluded.updated_at
      `)
      .run(
        this.accountId,
        snapshot.source,
        snapshot.totalEquityUsdt,
        snapshot.availableBalanceUsdt,
        snapshot.totalMarginBalanceUsdt,
        snapshot.cumulativeFundingUsdt,
        coinsJson,
        snapshot.btcSpotQty ?? null,
        snapshot.btcSpotValueUsdt ?? null,
        snapshot.collateralValueRatio ?? null,
        snapshot.usdtWalletBalance ?? null,
        snapshot.usdtBorrowBalance ?? null,
        snapshot.estimatedBorrowAprPct ?? null,
        snapshot.accountImRatePct ?? null,
        snapshot.accountMmRatePct ?? null,
        snapshot.totalMaintenanceMarginUsdt ?? null,
        snapshot.updatedAt
      );
  }

  public getWalletSnapshot(): WalletSnapshot | null {
    const row = this.db
      .prepare('SELECT * FROM account_wallet_snapshots WHERE account_id = ?')
      .get(this.accountId) as WalletSnapshotRow | undefined;
    if (!row) return null;
    let coins: WalletCoinHolding[] | undefined;
    if (row.coins_json) {
      try {
        const parsed = JSON.parse(row.coins_json);
        if (Array.isArray(parsed)) {
          coins = parsed as WalletCoinHolding[];
        }
      } catch {
        coins = undefined;
      }
    }
    return {
      source: row.source === 'BYBIT_UNIFIED' ? 'BYBIT_UNIFIED' : 'PAPER_LEDGER',
      totalEquityUsdt: row.total_equity_usdt,
      availableBalanceUsdt: row.available_balance_usdt,
      totalMarginBalanceUsdt: row.total_margin_balance_usdt,
      cumulativeFundingUsdt: row.cumulative_funding_usdt,
      coins,
      btcSpotQty: row.btc_spot_qty ?? undefined,
      btcSpotValueUsdt: row.btc_spot_value_usdt ?? undefined,
      collateralValueRatio: row.collateral_value_ratio ?? undefined,
      usdtWalletBalance: row.usdt_wallet_balance ?? undefined,
      usdtBorrowBalance: row.usdt_borrow_balance ?? undefined,
      estimatedBorrowAprPct: row.estimated_borrow_apr_pct ?? undefined,
      accountImRatePct: row.account_im_rate_pct ?? undefined,
      accountMmRatePct: row.account_mm_rate_pct ?? undefined,
      totalMaintenanceMarginUsdt: row.total_maintenance_margin_usdt ?? undefined,
      updatedAt: row.updated_at,
    };
  }

  public saveSpotOverlayState(state: {
    enabled: boolean;
    symbol: TradingSymbol;
    targetWeight: number;
    btcHaircutPct: number;
    usdtBorrowAprPct: number;
    spotFeeBps: number;
    paperBtcQty: number;
    paperUsdtCash: number;
    lastSpotRebalanceAt: number;
    lastBorrowAccrualAt: number;
    lastFundingSettleAt: number;
    updatedAt?: number;
  }): void {
    this.db
      .prepare(`
        INSERT INTO account_spot_overlay_state (
          account_id, enabled, symbol, target_weight, btc_haircut_pct, usdt_borrow_apr_pct,
          spot_fee_bps, paper_btc_qty, paper_usdt_cash, last_spot_rebalance_at,
          last_borrow_accrual_at, last_funding_settle_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id) DO UPDATE SET
          enabled = excluded.enabled,
          symbol = excluded.symbol,
          target_weight = excluded.target_weight,
          btc_haircut_pct = excluded.btc_haircut_pct,
          usdt_borrow_apr_pct = excluded.usdt_borrow_apr_pct,
          spot_fee_bps = excluded.spot_fee_bps,
          paper_btc_qty = excluded.paper_btc_qty,
          paper_usdt_cash = excluded.paper_usdt_cash,
          last_spot_rebalance_at = excluded.last_spot_rebalance_at,
          last_borrow_accrual_at = excluded.last_borrow_accrual_at,
          last_funding_settle_at = excluded.last_funding_settle_at,
          updated_at = excluded.updated_at
      `)
      .run(
        this.accountId,
        state.enabled ? 1 : 0,
        state.symbol,
        state.targetWeight,
        state.btcHaircutPct,
        state.usdtBorrowAprPct,
        state.spotFeeBps,
        state.paperBtcQty,
        state.paperUsdtCash,
        state.lastSpotRebalanceAt,
        state.lastBorrowAccrualAt,
        state.lastFundingSettleAt,
        state.updatedAt ?? Date.now()
      );
  }

  public getSpotOverlayState(): {
    enabled: boolean;
    symbol: TradingSymbol;
    targetWeight: number;
    btcHaircutPct: number;
    usdtBorrowAprPct: number;
    spotFeeBps: number;
    paperBtcQty: number;
    paperUsdtCash: number;
    lastSpotRebalanceAt: number;
    lastBorrowAccrualAt: number;
    lastFundingSettleAt: number;
    updatedAt: number;
  } | null {
    interface SpotOverlayRow {
      enabled: number;
      symbol: string;
      target_weight: number;
      btc_haircut_pct: number;
      usdt_borrow_apr_pct: number;
      spot_fee_bps: number;
      paper_btc_qty: number;
      paper_usdt_cash: number;
      last_spot_rebalance_at: number;
      last_borrow_accrual_at: number;
      last_funding_settle_at: number;
      updated_at: number;
    }
    const row = this.db
      .prepare('SELECT * FROM account_spot_overlay_state WHERE account_id = ?')
      .get(this.accountId) as SpotOverlayRow | undefined;
    if (!row) return null;
    return {
      enabled: row.enabled === 1,
      symbol: row.symbol as TradingSymbol,
      targetWeight: row.target_weight,
      btcHaircutPct: row.btc_haircut_pct,
      usdtBorrowAprPct: row.usdt_borrow_apr_pct,
      spotFeeBps: row.spot_fee_bps,
      paperBtcQty: row.paper_btc_qty,
      paperUsdtCash: row.paper_usdt_cash,
      lastSpotRebalanceAt: row.last_spot_rebalance_at,
      lastBorrowAccrualAt: row.last_borrow_accrual_at,
      lastFundingSettleAt: row.last_funding_settle_at,
      updatedAt: row.updated_at,
    };
  }

  public clearSpotOverlayState(): void {
    this.db.prepare('DELETE FROM account_spot_overlay_state WHERE account_id = ?').run(this.accountId);
  }

  public insertTrade(trade: TradeRecord): void {
    this.db
      .prepare(`
        INSERT INTO trades (
          id, account_id, sleeve_id, symbol, engine, side, qty, entry_price, exit_price,
          stop_loss, take_profit, r_multiple, gross_pnl, fees, net_pnl,
          exit_reason, order_type, opened_at, closed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        trade.id,
        this.accountId,
        trade.sleeveId,
        trade.symbol,
        trade.engine,
        trade.side,
        trade.qty,
        trade.entryPrice,
        trade.exitPrice,
        trade.stopLoss,
        trade.takeProfit,
        trade.rMultiple,
        trade.grossPnl,
        trade.fees,
        trade.netPnl,
        trade.exitReason,
        trade.orderType,
        trade.openedAt,
        trade.closedAt
      );
  }

  public getTrades(filters?: {
    symbol?: TradingSymbol;
    side?: PositionSide;
    limit?: number;
  }): TradeRecord[] {
    const clauses: string[] = ['account_id = ?'];
    const params: unknown[] = [this.accountId];

    if (filters?.symbol) {
      clauses.push('symbol = ?');
      params.push(filters.symbol);
    }
    if (filters?.side) {
      clauses.push('side = ?');
      params.push(filters.side);
    }

    const where = `WHERE ${clauses.join(' AND ')}`;
    const limit = filters?.limit ?? 200;
    params.push(limit);

    const rows = this.db
      .prepare(`SELECT * FROM trades ${where} ORDER BY closed_at DESC LIMIT ?`)
      .all(...params) as TradeRow[];

    return rows.map((row) => ({
      id: row.id,
      accountId: this.accountId,
      accountName: this.accountName,
      sleeveId: row.sleeve_id,
      symbol: row.symbol,
      engine: row.engine,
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
      orderType: row.order_type,
      openedAt: row.opened_at,
      closedAt: row.closed_at,
    }));
  }

  public getTradeCount(): number {
    const row = this.db
      .prepare('SELECT COUNT(*) as cnt FROM trades WHERE account_id = ?')
      .get(this.accountId) as { cnt: number };
    return row.cnt;
  }

  public clearPaperAccountData(): void {
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM positions WHERE account_id = ?').run(this.accountId);
      this.db.prepare('DELETE FROM orders WHERE account_id = ?').run(this.accountId);
      this.db.prepare('DELETE FROM fills WHERE account_id = ?').run(this.accountId);
      this.db
        .prepare("DELETE FROM trade_journals WHERE trade_source = 'ACCOUNT' AND account_id = ?")
        .run(this.accountId);
      this.db.prepare('DELETE FROM trades WHERE account_id = ?').run(this.accountId);
      this.db.prepare('DELETE FROM funding_events WHERE account_id = ?').run(this.accountId);
      this.db.prepare('DELETE FROM account_wallet_snapshots WHERE account_id = ?').run(this.accountId);
    });
    tx();
  }
}
