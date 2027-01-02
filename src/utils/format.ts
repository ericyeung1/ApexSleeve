import type { OrderMode, TradingSymbol } from '../../shared/schemas/trading';

export function formatOrderModeLabel(
  mode?: OrderMode,
  opts?: {
    chaseAttempts?: number;
    sliceIndex?: number | null;
    sliceTotal?: number | null;
  }
): string {
  switch (mode) {
    case 'POST_ONLY_CHASE':
      return opts?.chaseAttempts && opts.chaseAttempts > 0
        ? `Chase (${opts.chaseAttempts}x)`
        : 'Chase BBO';
    case 'TWAP_SLICE':
      return opts?.sliceIndex && opts?.sliceTotal
        ? `TWAP ${opts.sliceIndex}/${opts.sliceTotal}`
        : 'TWAP Slice';
    case 'POST_ONLY_LIMIT':
      return 'Post-Only';
    case 'MARKET':
    default:
      return 'Market';
  }
}

export function formatProfitFactor(pf: number): string {
  if (!Number.isFinite(pf) || pf >= 99.9) return '99.9+';
  return pf.toFixed(2);
}

export function formatUsdt(value: number, showSign: boolean = false): string {
  const abs = Math.abs(value);
  const formatted = abs.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  if (value < 0) return `-$${formatted}`;
  if (showSign && value > 0) return `+$${formatted}`;
  return `$${formatted}`;
}

export function formatPrice(symbol: TradingSymbol, price: number | null): string {
  if (price === null || !Number.isFinite(price)) return '—';
  if (symbol === 'DOGEUSDT') return price.toFixed(5);
  if (
    symbol === 'XRPUSDT' ||
    symbol === 'ADAUSDT' ||
    symbol === 'SUIUSDT' ||
    symbol === 'ARBUSDT' ||
    symbol === 'OPUSDT'
  ) {
    return price.toFixed(4);
  }
  if (symbol === 'LINKUSDT' || symbol === 'AVAXUSDT') return price.toFixed(3);
  if (symbol === 'SOLUSDT' || symbol === 'ETHUSDT' || symbol === 'BNBUSDT') return price.toFixed(2);
  return price.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}

export function formatPct(value: number, showSign: boolean = true): string {
  const sign = showSign && value > 0 ? '+' : '';
  return `${sign}${value.toFixed(2)}%`;
}

export function formatCountdown(targetMs: number, nowMs: number): string {
  const diff = Math.max(0, targetMs - nowMs);
  const totalSec = Math.floor(diff / 1000);
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function formatShortTime(ts: number): string {
  const d = new Date(ts);
  return d.toLocaleTimeString('en-US', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function formatDateTime(ts: number): string {
  const d = new Date(ts);
  return d.toLocaleString('en-US', {
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function formatUtcAndEtTime(ts: number): string {
  const d = new Date(ts);
  const utc = d.toISOString().slice(11, 19);
  const etParts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
  }).formatToParts(d);
  const get = (type: string) => etParts.find((p) => p.type === type)?.value ?? '';
  const hh = get('hour') === '24' ? '00' : get('hour');
  const tz = get('timeZoneName') || 'ET';
  return `${utc} UTC / ${hh}:${get('minute')}:${get('second')} ${tz}`;
}

export function formatDailyRebalanceWindow(): string {
  const now = new Date();
  const midnightUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0);
  const etParts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  }).formatToParts(new Date(midnightUtc));
  const get = (type: string) => etParts.find((p) => p.type === type)?.value ?? '';
  const hh = get('hour') === '24' ? '00' : get('hour');
  const tz = get('timeZoneName') || 'ET';
  return `Daily 00:00 UTC (${hh}:${get('minute')} ${tz}) rebalance`;
}

export function readCssToken(varName: string): string {
  if (typeof window === 'undefined') return '';
  return getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
}

export function getChartPalette() {
  return {
    surfaceElevated: readCssToken('--surface-elevated'),
    borderSubtle: readCssToken('--border-subtle'),
    textMuted: readCssToken('--text-muted'),
    accentPrimary: readCssToken('--accent-primary'),
    semanticGreen: readCssToken('--semantic-green'),
    semanticRed: readCssToken('--semantic-red'),
    semanticAmber: readCssToken('--semantic-amber'),
  };
}
