import type { AlertRule, TickerPrice, TradingSymbol } from '../../../shared/schemas/trading';

export interface TriggeredAlertEvent {
  rule: AlertRule;
  observedValue: number;
  title: string;
  message: string;
}

/**
 * Pure, deterministic evaluator for custom price-level and equity-drawdown alert rules.
 * Honors each rule's enabled flag and cooldown window (`cooldownMin`).
 */
export function evaluateAlertRules(params: {
  rules: readonly AlertRule[];
  tickers: Partial<Record<TradingSymbol, TickerPrice>>;
  currentDrawdownPct: number;
  nowMs: number;
}): TriggeredAlertEvent[] {
  const { rules, tickers, currentDrawdownPct, nowMs } = params;
  const triggered: TriggeredAlertEvent[] = [];

  for (const rule of rules) {
    if (!rule.enabled) continue;
    const cooldownMs = rule.cooldownMin * 60_000;
    if (rule.lastTriggeredAt !== null && nowMs - rule.lastTriggeredAt < cooldownMs) {
      continue;
    }

    if (rule.ruleType === 'DRAWDOWN_ABOVE') {
      if (currentDrawdownPct >= rule.threshold) {
        const noteSuffix = rule.note ? ` — ${rule.note}` : '';
        triggered.push({
          rule,
          observedValue: currentDrawdownPct,
          title: `Drawdown Alert (>= ${rule.threshold.toFixed(2)}%)`,
          message: `Account drawdown reached ${currentDrawdownPct.toFixed(2)}% (threshold ${rule.threshold.toFixed(2)}%)${noteSuffix}`,
        });
      }
      continue;
    }

    if (!rule.symbol) continue;
    const ticker = tickers[rule.symbol];
    if (!ticker || !Number.isFinite(ticker.price) || ticker.price <= 0) continue;

    if (rule.ruleType === 'PRICE_ABOVE' && ticker.price >= rule.threshold) {
      const noteSuffix = rule.note ? ` — ${rule.note}` : '';
      triggered.push({
        rule,
        observedValue: ticker.price,
        title: `${rule.symbol} Above ${rule.threshold}`,
        message: `${rule.symbol} crossed above ${rule.threshold} (live ${ticker.price})${noteSuffix}`,
      });
    } else if (rule.ruleType === 'PRICE_BELOW' && ticker.price <= rule.threshold) {
      const noteSuffix = rule.note ? ` — ${rule.note}` : '';
      triggered.push({
        rule,
        observedValue: ticker.price,
        title: `${rule.symbol} Below ${rule.threshold}`,
        message: `${rule.symbol} crossed below ${rule.threshold} (live ${ticker.price})${noteSuffix}`,
      });
    }
  }

  return triggered;
}
