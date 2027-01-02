/**
 * Canonical formatting and semantic color helpers shared across all
 * strategy action history and live activity feeds (Overview, Single-Strategy, UTA Portfolio).
 */

export function formatActionUtcTimestamp(ts: number): string {
  const d = new Date(ts);
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const min = String(d.getUTCMinutes()).padStart(2, '0');
  const sec = String(d.getUTCSeconds()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${min}:${sec}`;
}

export function formatCompactMoney(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `$${(value / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `$${(value / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `$${(value / 1_000).toFixed(0)}k`;
  return `$${value.toFixed(0)}`;
}

export function formatSmartCoinPrice(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (value >= 1000) return `$${value.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
  if (value >= 1) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(6)}`;
}

export function formatSignedPctNullable(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(digits)}%`;
}

export function formatActionTypeLabel(actionType: string): string {
  return actionType
    .replace(/_/g, ' ')
    .toLowerCase()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export function getActionCategoryClass(category: string): string {
  switch (category) {
    case 'ENTRY':
    case 'PYRAMID_ADD':
      return 'text-semantic-green';
    case 'EXIT':
      return 'text-semantic-amber';
    case 'RISK':
      return 'text-semantic-red';
    case 'SCAN':
    case 'EVALUATION':
    case 'REBALANCE':
      return 'text-accent-primary';
    default:
      return 'text-text-secondary';
  }
}

export function getActionOutcomeClass(outcome: string): string {
  switch (outcome) {
    case 'EXECUTED':
      return 'text-semantic-green';
    case 'SCANNED':
      return 'text-accent-primary';
    case 'BLOCKED':
      return 'text-semantic-amber';
    case 'FAILED':
      return 'text-semantic-red';
    default:
      return 'text-text-secondary';
  }
}

export function getActionDecisionClass(decision: string): string {
  const upper = decision.toUpperCase();
  if (
    upper.includes('ENTER') ||
    upper.includes('SELECTED') ||
    upper.includes('ADD') ||
    upper.includes('BUY') ||
    upper.includes('LONG') ||
    upper.includes('SHORT')
  ) {
    return 'text-semantic-green';
  }
  if (
    upper.includes('EXIT') ||
    upper.includes('CLOSE') ||
    upper.includes('STOP') ||
    upper.includes('REBAL')
  ) {
    return 'text-semantic-amber';
  }
  if (
    upper.includes('SKIP') ||
    upper.includes('REJECT') ||
    upper.includes('BLOCK') ||
    upper.includes('FAIL')
  ) {
    return 'text-semantic-red';
  }
  return 'text-text-secondary';
}

export function formatActionDetailValue(val: unknown): string {
  if (val === null || val === undefined) return '—';
  if (typeof val === 'boolean') return val ? 'Yes' : 'No';
  if (typeof val === 'number') {
    return Number.isInteger(val) ? String(val) : val.toFixed(4);
  }
  if (typeof val === 'string') return val;
  if (Array.isArray(val)) return val.map((v) => String(v)).join(', ');
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

export function formatActionCoinsPreview(action: {
  scannedCount: number;
  passedCount: number;
  symbolsScanned: readonly string[];
  symbol: string | null;
  side: string | null;
}): string {
  if (action.scannedCount > 0) {
    const sample = action.symbolsScanned.slice(0, 3).map((s) => s.replace(/USDT$/, ''));
    const extra = action.symbolsScanned.length > 3 ? ` +${action.symbolsScanned.length - 3}` : '';
    const passText = action.passedCount > 0 ? ` (${action.passedCount} pass)` : '';
    return `${action.scannedCount} scanned${passText}${sample.length > 0 ? ` · ${sample.join(', ')}${extra}` : ''}`;
  }
  if (action.symbol) {
    return action.side ? `${action.symbol} · ${action.side}` : action.symbol;
  }
  return '—';
}
