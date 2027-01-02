import type {
  AlertRule,
  Position,
  TickerPrice,
  TradingSymbol,
} from '../../../shared/schemas/trading';

export interface TriggeredAlertEvent {
  rule: AlertRule;
  observedValue: number;
  title: string;
  message: string;
  symbol?: string | null;
}

export interface AlertRuleEvalContext {
  rules: readonly AlertRule[];
  tickers: Partial<Record<TradingSymbol, TickerPrice>>;
  currentDrawdownPct: number;
  nowMs: number;
  /** Optional map of symbol -> funding rate (decimal, e.g. 0.0005 = 0.05%) */
  fundingRates?: Partial<Record<string, number>>;
  /** Account + UTA maintenance margin rate in % (0..100) */
  currentMmrPct?: number | null;
  /** Seconds the public or required private WS has been disconnected (0 if connected) */
  wsDisconnectedSec?: number;
  /** Open positions for the account (plus UTA if applicable) */
  positions?: ReadonlyArray<Pick<Position, 'symbol' | 'side' | 'unrealizedPnlPct' | 'unrealizedPnl'>>;
}

/**
 * Pure, deterministic evaluator for custom price, drawdown, funding spike,
 * maintenance margin rate (MMR), WS disconnect, and position PnL % alert rules.
 * Honors each rule's enabled flag and cooldown window (`cooldownMin`).
 */
export function evaluateAlertRules(params: AlertRuleEvalContext): TriggeredAlertEvent[] {
  const {
    rules,
    tickers,
    currentDrawdownPct,
    nowMs,
    fundingRates,
    currentMmrPct,
    wsDisconnectedSec,
    positions,
  } = params;
  const triggered: TriggeredAlertEvent[] = [];

  for (const rule of rules) {
    if (!rule.enabled) continue;
    const cooldownMs = rule.cooldownMin * 60_000;
    if (rule.lastTriggeredAt !== null && nowMs - rule.lastTriggeredAt < cooldownMs) {
      continue;
    }

    const noteSuffix = rule.note ? ` — ${rule.note}` : '';

    if (rule.ruleType === 'DRAWDOWN_ABOVE') {
      if (currentDrawdownPct >= rule.threshold) {
        triggered.push({
          rule,
          observedValue: currentDrawdownPct,
          title: `Drawdown Alert (>= ${rule.threshold.toFixed(2)}%)`,
          message: `Account drawdown reached ${currentDrawdownPct.toFixed(2)}% (threshold ${rule.threshold.toFixed(2)}%)${noteSuffix}`,
          symbol: null,
        });
      }
      continue;
    }

    if (rule.ruleType === 'MMR_ABOVE') {
      if (typeof currentMmrPct === 'number' && Number.isFinite(currentMmrPct) && currentMmrPct >= rule.threshold) {
        triggered.push({
          rule,
          observedValue: currentMmrPct,
          title: `Maintenance Margin Alert (>= ${rule.threshold.toFixed(1)}%)`,
          message: `Maintenance margin rate reached ${currentMmrPct.toFixed(2)}% (threshold ${rule.threshold.toFixed(1)}%)${noteSuffix}`,
          symbol: null,
        });
      }
      continue;
    }

    if (rule.ruleType === 'WS_DISCONNECT') {
      if (
        typeof wsDisconnectedSec === 'number' &&
        Number.isFinite(wsDisconnectedSec) &&
        wsDisconnectedSec >= rule.threshold
      ) {
        triggered.push({
          rule,
          observedValue: Number(wsDisconnectedSec.toFixed(1)),
          title: `WebSocket Disconnect (>= ${Math.round(rule.threshold)}s)`,
          message: `Exchange WebSocket feed has been disconnected for ${Math.round(wsDisconnectedSec)}s (threshold ${Math.round(rule.threshold)}s)${noteSuffix}`,
          symbol: null,
        });
      }
      continue;
    }

    if (rule.ruleType === 'FUNDING_ABS_ABOVE') {
      if (!fundingRates) continue;
      const entries: Array<[string, number]> = rule.symbol
        ? fundingRates[rule.symbol] !== undefined
          ? [[rule.symbol, fundingRates[rule.symbol]!]]
          : []
        : Object.entries(fundingRates).filter((e): e is [string, number] => typeof e[1] === 'number');

      let worstSymbol: string | null = null;
      let worstAbsPct = 0;
      let worstSignedPct = 0;
      for (const [sym, rawRate] of entries) {
        if (!Number.isFinite(rawRate)) continue;
        const pct = rawRate * 100;
        const absPct = Math.abs(pct);
        if (absPct >= rule.threshold && absPct > worstAbsPct) {
          worstAbsPct = absPct;
          worstSignedPct = pct;
          worstSymbol = sym;
        }
      }
      if (worstSymbol) {
        const sign = worstSignedPct >= 0 ? '+' : '';
        triggered.push({
          rule,
          observedValue: Number(worstAbsPct.toFixed(4)),
          title: `${worstSymbol} Funding Spike (${sign}${worstSignedPct.toFixed(4)}%)`,
          message: `${worstSymbol} funding rate reached ${sign}${worstSignedPct.toFixed(4)}%/interval (threshold ±${rule.threshold.toFixed(3)}%)${noteSuffix}`,
          symbol: worstSymbol,
        });
      }
      continue;
    }

    if (rule.ruleType === 'POSITION_PNL_PCT_ABOVE' || rule.ruleType === 'POSITION_PNL_PCT_BELOW') {
      if (!positions || positions.length === 0) continue;
      const candidates = rule.symbol
        ? positions.filter((p) => p.symbol === rule.symbol)
        : positions;
      for (const pos of candidates) {
        if (!Number.isFinite(pos.unrealizedPnlPct)) continue;
        if (rule.ruleType === 'POSITION_PNL_PCT_ABOVE' && pos.unrealizedPnlPct >= rule.threshold) {
          triggered.push({
            rule,
            observedValue: Number(pos.unrealizedPnlPct.toFixed(2)),
            title: `${pos.symbol} ${pos.side} PnL >= +${rule.threshold.toFixed(1)}%`,
            message: `${pos.symbol} ${pos.side} unrealized PnL reached +${pos.unrealizedPnlPct.toFixed(2)}% ($${pos.unrealizedPnl.toFixed(2)})${noteSuffix}`,
            symbol: pos.symbol,
          });
          break;
        }
        if (rule.ruleType === 'POSITION_PNL_PCT_BELOW' && pos.unrealizedPnlPct <= -rule.threshold) {
          triggered.push({
            rule,
            observedValue: Number(pos.unrealizedPnlPct.toFixed(2)),
            title: `${pos.symbol} ${pos.side} PnL <= -${rule.threshold.toFixed(1)}%`,
            message: `${pos.symbol} ${pos.side} unrealized PnL dropped to ${pos.unrealizedPnlPct.toFixed(2)}% ($${pos.unrealizedPnl.toFixed(2)})${noteSuffix}`,
            symbol: pos.symbol,
          });
          break;
        }
      }
      continue;
    }

    if (!rule.symbol) continue;
    const ticker = tickers[rule.symbol];
    if (!ticker || !Number.isFinite(ticker.price) || ticker.price <= 0) continue;

    if (rule.ruleType === 'PRICE_ABOVE' && ticker.price >= rule.threshold) {
      triggered.push({
        rule,
        observedValue: ticker.price,
        title: `${rule.symbol} Above ${rule.threshold}`,
        message: `${rule.symbol} crossed above ${rule.threshold} (live ${ticker.price})${noteSuffix}`,
        symbol: rule.symbol,
      });
    } else if (rule.ruleType === 'PRICE_BELOW' && ticker.price <= rule.threshold) {
      triggered.push({
        rule,
        observedValue: ticker.price,
        title: `${rule.symbol} Below ${rule.threshold}`,
        message: `${rule.symbol} crossed below ${rule.threshold} (live ${ticker.price})${noteSuffix}`,
        symbol: rule.symbol,
      });
    }
  }

  return triggered;
}
