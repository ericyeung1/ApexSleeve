import {
  SUPPORTED_TRADING_SYMBOLS,
  type EngineType,
  type TradeRecord,
  type TradingSymbol,
} from '../../shared/schemas/trading';

export interface AttributionRow {
  key: string;
  label: string;
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  netPnl: number;
  grossPnl: number;
  totalFees: number;
  profitFactor: number;
  avgRMultiple: number;
}

export interface PerformanceAttribution {
  bySymbol: AttributionRow[];
  byEngine: AttributionRow[];
}

const SYMBOL_ORDER: readonly TradingSymbol[] = SUPPORTED_TRADING_SYMBOLS;
const ENGINE_LABELS: Record<EngineType, string> = {
  KELTNER_BREAKOUT: 'Engine A · Keltner L/S',
  SUPERTREND_EMA200: 'Engine B · Supertrend + EMA200',
  DONCHIAN_SUPERTREND: 'Engine C · D34/ST3.4 ISO 1%',
  CUSTOM_SPEC: 'Custom Declarative Spec',
  EXCHANGE_SYNC: 'Bybit Exchange Sync',
};

function summarizeGroup(key: string, label: string, trades: readonly TradeRecord[]): AttributionRow {
  const wins = trades.filter((t) => t.netPnl > 0);
  const losses = trades.filter((t) => t.netPnl <= 0);
  const grossWin = wins.reduce((acc, t) => acc + t.netPnl, 0);
  const grossLoss = Math.abs(losses.reduce((acc, t) => acc + t.netPnl, 0));
  const netPnl = trades.reduce((acc, t) => acc + t.netPnl, 0);
  const grossPnl = trades.reduce((acc, t) => acc + t.grossPnl, 0);
  const totalFees = trades.reduce((acc, t) => acc + t.fees, 0);
  const avgR =
    trades.length > 0 ? trades.reduce((acc, t) => acc + t.rMultiple, 0) / trades.length : 0;
  const profitFactor =
    grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : grossWin > 0 ? 9.99 : 0;

  return {
    key,
    label,
    trades: trades.length,
    wins: wins.length,
    losses: losses.length,
    winRatePct: trades.length > 0 ? Number(((wins.length / trades.length) * 100).toFixed(1)) : 0,
    netPnl: Number(netPnl.toFixed(2)),
    grossPnl: Number(grossPnl.toFixed(2)),
    totalFees: Number(totalFees.toFixed(2)),
    profitFactor,
    avgRMultiple: Number(avgR.toFixed(2)),
  };
}

/**
 * Computes closed-trade performance attribution grouped by trading symbol and by strategy engine.
 */
export function computePerformanceAttribution(
  trades: readonly TradeRecord[]
): PerformanceAttribution {
  const bySymbol = SYMBOL_ORDER.map((sym) =>
    summarizeGroup(
      sym,
      sym,
      trades.filter((t) => t.symbol === sym)
    )
  ).filter((row) => row.trades > 0);

  const engines: EngineType[] = [
    'KELTNER_BREAKOUT',
    'SUPERTREND_EMA200',
    'DONCHIAN_SUPERTREND',
    'CUSTOM_SPEC',
    'EXCHANGE_SYNC',
  ];
  const byEngine = engines
    .map((eng) =>
      summarizeGroup(
        eng,
        ENGINE_LABELS[eng],
        trades.filter((t) => t.engine === eng)
      )
    )
    .filter((row) => row.trades > 0);

  return { bySymbol, byEngine };
}
