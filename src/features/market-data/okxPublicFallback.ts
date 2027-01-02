import {
  SymbolSchema,
  type Candle,
  type InstrumentInfo,
  type Timeframe,
  type TradingSymbol,
} from '../../../shared/schemas/trading';
import {
  timeframeToMs,
  timeframeToOkxBar,
} from '../../../shared/utils/timeframes';
import {
  isTradFiOrNonCryptoSymbol,
  type BybitFundingHistoryPoint,
  type BybitLinearInstrument,
  type BybitLinearTickerSnapshot,
  type BybitOrderbookL1Event,
} from './bybitClient';

const OKX_BASE_URL = 'https://www.okx.com';

interface OkxResponse<T> {
  code: string;
  msg: string;
  data?: T[];
}

export interface OkxSwapTicker extends BybitLinearTickerSnapshot {
  bidPrice: number;
  bidSize: number;
  askPrice: number;
  askSize: number;
  timestamp: number;
}

export { timeframeToOkxBar };
export const timeframeToDurationMs = timeframeToMs;

export function symbolToOkxSwapInstId(symbol: TradingSymbol): string {
  const upper = symbol.trim().toUpperCase();
  if (!upper.endsWith('USDT') || upper.length <= 4) {
    return `${upper}-USDT-SWAP`;
  }
  return `${upper.slice(0, -4)}-USDT-SWAP`;
}

export function okxSwapInstIdToSymbol(instId: string): TradingSymbol | null {
  const upper = instId.trim().toUpperCase();
  if (!upper.endsWith('-USDT-SWAP')) return null;
  const base = upper.slice(0, -'-USDT-SWAP'.length);
  if (!base || base.includes('-')) return null;
  const candidate = `${base}USDT`;
  const parsed = SymbolSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export function isBybitGeoBlockedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /HTTP 403|CloudFront|block access from your country|403 Forbidden/i.test(msg);
}

export function parseOkxCandles(
  symbol: TradingSymbol,
  timeframe: Timeframe,
  rows: readonly (readonly string[])[]
): Candle[] {
  const intervalMs = timeframeToDurationMs(timeframe);
  const candles: Candle[] = [];

  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 6) continue;
    const openTime = Number(row[0]);
    const open = Number(row[1]);
    const high = Number(row[2]);
    const low = Number(row[3]);
    const close = Number(row[4]);
    // row[6] is volCcy (base currency volume), fallback to row[5] (contracts)
    const volCcy = Number(row[6] ?? row[5]);
    const confirmFlag = row[8];

    if (
      !Number.isFinite(openTime) ||
      openTime <= 0 ||
      !Number.isFinite(open) ||
      !Number.isFinite(high) ||
      !Number.isFinite(low) ||
      !Number.isFinite(close) ||
      close <= 0
    ) {
      continue;
    }

    candles.push({
      symbol,
      timeframe,
      openTime,
      closeTime: openTime + intervalMs - 1,
      open,
      high,
      low,
      close,
      volume: Number.isFinite(volCcy) && volCcy >= 0 ? volCcy : 0,
      confirmed: confirmFlag !== '0',
    });
  }

  candles.sort((a, b) => a.openTime - b.openTime);
  return candles;
}

export function parseOkxSwapInstruments(
  rows: readonly Record<string, unknown>[],
  opts?: { excludeTradFi?: boolean }
): BybitLinearInstrument[] {
  const excludeTradFi = opts?.excludeTradFi !== false;
  const out: BybitLinearInstrument[] = [];

  for (const row of rows) {
    const instId = String(row.instId ?? '');
    const state = String(row.state ?? '');
    const ctType = String(row.ctType ?? '');
    const settleCcy = String(row.settleCcy ?? '');
    if (state !== 'live' || ctType !== 'linear' || settleCcy !== 'USDT') continue;

    const symbol = okxSwapInstIdToSymbol(instId);
    if (!symbol) continue;
    if (excludeTradFi && isTradFiOrNonCryptoSymbol(symbol)) continue;

    const tickSize = Number(row.tickSz);
    const lotSz = Number(row.lotSz);
    const minSz = Number(row.minSz);
    const ctVal = Number(row.ctVal);
    const lever = Number(row.lever);
    const listTime = Number(row.listTime ?? 0);
    const expTime = Number(row.expTime ?? 0);

    const qtyMultiplier = Number.isFinite(ctVal) && ctVal > 0 ? ctVal : 1;
    const qtyStep =
      Number.isFinite(lotSz) && lotSz > 0 ? Number((lotSz * qtyMultiplier).toPrecision(8)) : 0.001;
    const minOrderQty =
      Number.isFinite(minSz) && minSz > 0 ? Number((minSz * qtyMultiplier).toPrecision(8)) : qtyStep;

    out.push({
      symbol,
      qtyStep: qtyStep > 0 ? qtyStep : 0.001,
      minOrderQty: minOrderQty > 0 ? minOrderQty : 0.001,
      tickSize: Number.isFinite(tickSize) && tickSize > 0 ? tickSize : 0.01,
      maxLeverage: Number.isFinite(lever) && lever > 0 ? Math.min(100, lever) : 25,
      launchTime: Number.isFinite(listTime) && listTime > 0 ? listTime : 0,
      deliveryTime: Number.isFinite(expTime) && expTime > 0 ? expTime : 0,
      fundingIntervalHour: 8,
      status: 'Trading',
      contractType: 'LinearPerpetual',
      quoteCoin: 'USDT',
    });
  }

  return out;
}

export function parseOkxSwapTickers(rows: readonly Record<string, unknown>[]): OkxSwapTicker[] {
  const out: OkxSwapTicker[] = [];

  for (const row of rows) {
    const instId = String(row.instId ?? '');
    const symbol = okxSwapInstIdToSymbol(instId);
    if (!symbol) continue;

    const lastPrice = Number(row.last);
    if (!Number.isFinite(lastPrice) || lastPrice <= 0) continue;

    const open24h = Number(row.open24h);
    const ret24h =
      Number.isFinite(open24h) && open24h > 0 ? (lastPrice - open24h) / open24h : 0;
    const price24hPct = ret24h * 100;

    const bidPrice = Number(row.bidPx);
    const askPrice = Number(row.askPx);
    const bidSize = Number(row.bidSz);
    const askSize = Number(row.askSz);
    const effectiveBid = Number.isFinite(bidPrice) && bidPrice > 0 ? bidPrice : lastPrice;
    const effectiveAsk =
      Number.isFinite(askPrice) && askPrice >= effectiveBid ? askPrice : effectiveBid;
    const mid = (effectiveBid + effectiveAsk) / 2;
    const spreadBps =
      mid > 0 ? Number((((effectiveAsk - effectiveBid) / mid) * 10_000).toFixed(2)) : 0;

    const volCcy24h = Number(row.volCcy24h);
    const turnover24h =
      Number.isFinite(volCcy24h) && volCcy24h > 0 ? volCcy24h * lastPrice : 0;
    const ts = Number(row.ts);

    out.push({
      symbol,
      lastPrice,
      ret24h,
      price24hPct: Number(price24hPct.toFixed(2)),
      turnover24h,
      bid1Price: effectiveBid,
      ask1Price: effectiveAsk,
      spreadBps: Math.max(0, spreadBps),
      fundingRate: 0,
      fundingIntervalHour: 8,
      bidPrice: effectiveBid,
      bidSize: Number.isFinite(bidSize) && bidSize > 0 ? bidSize : 1,
      askPrice: effectiveAsk,
      askSize: Number.isFinite(askSize) && askSize > 0 ? askSize : 1,
      timestamp: Number.isFinite(ts) && ts > 0 ? ts : Date.now(),
    });
  }

  return out;
}

export class OkxPublicFallbackClient {
  constructor(
    private readonly baseUrl: string = OKX_BASE_URL,
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  private async request<T>(path: string, query: Record<string, string | number> = {}): Promise<T[]> {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      params.set(k, String(v));
    }
    const qs = params.toString();
    const url = `${this.baseUrl}${path}${qs ? `?${qs}` : ''}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`OKX HTTP ${res.status} on ${path}`);
      }
      const payload = (await res.json()) as OkxResponse<T>;
      if (payload.code !== '0') {
        throw new Error(`OKX API error (${payload.code}): ${payload.msg || 'unknown'}`);
      }
      return Array.isArray(payload.data) ? payload.data : [];
    } finally {
      clearTimeout(timer);
    }
  }

  public async syncServerTime(): Promise<{
    serverTimeMs: number;
    latencyMs: number;
    clockSkewMs: number;
  }> {
    const t0 = Date.now();
    const data = await this.request<{ ts: string }>('/api/v5/public/time');
    const t1 = Date.now();
    const serverTimeMs = Number(data[0]?.ts ?? t1);
    const latencyMs = Math.max(1, t1 - t0);
    const clockSkewMs = Number.isFinite(serverTimeMs) ? serverTimeMs - (t0 + Math.floor(latencyMs / 2)) : 0;
    return { serverTimeMs, latencyMs, clockSkewMs };
  }

  public async fetchAllLinearInstruments(opts?: {
    excludeTradFi?: boolean;
  }): Promise<BybitLinearInstrument[]> {
    const rows = await this.request<Record<string, unknown>>('/api/v5/public/instruments', {
      instType: 'SWAP',
    });
    return parseOkxSwapInstruments(rows, opts);
  }

  public async fetchInstrumentsInfo(symbols: readonly TradingSymbol[]): Promise<InstrumentInfo[]> {
    const all = await this.fetchAllLinearInstruments({ excludeTradFi: false });
    const wanted = new Set(symbols);
    return all
      .filter((inst) => wanted.has(inst.symbol))
      .map((inst) => ({
        symbol: inst.symbol,
        qtyStep: inst.qtyStep,
        minOrderQty: inst.minOrderQty,
        tickSize: inst.tickSize,
        maxLeverage: inst.maxLeverage,
        deliveryTime: inst.deliveryTime > 0 ? inst.deliveryTime : undefined,
      }));
  }

  public async fetchAllLinearTickers(): Promise<OkxSwapTicker[]> {
    const rows = await this.request<Record<string, unknown>>('/api/v5/market/tickers', {
      instType: 'SWAP',
    });
    return parseOkxSwapTickers(rows);
  }

  public async fetchOrderbookL1(symbol: TradingSymbol): Promise<BybitOrderbookL1Event | null> {
    const rows = await this.request<Record<string, unknown>>('/api/v5/market/ticker', {
      instId: symbolToOkxSwapInstId(symbol),
    });
    const parsed = parseOkxSwapTickers(rows)[0];
    if (!parsed) return null;
    return {
      symbol: parsed.symbol,
      bidPrice: parsed.bidPrice,
      bidSize: parsed.bidSize,
      askPrice: parsed.askPrice,
      askSize: parsed.askSize,
      timestamp: parsed.timestamp,
    };
  }

  public async fetchKlines(
    symbol: TradingSymbol,
    timeframe: Timeframe,
    limit: number = 260
  ): Promise<Candle[]> {
    const capped = Math.max(1, Math.min(300, Math.floor(limit)));
    const rows = await this.request<string[]>('/api/v5/market/candles', {
      instId: symbolToOkxSwapInstId(symbol),
      bar: timeframeToOkxBar(timeframe),
      limit: capped,
    });
    return parseOkxCandles(symbol, timeframe, rows);
  }

  public async fetchFundingHistory(
    symbol: TradingSymbol,
    limit: number = 30
  ): Promise<BybitFundingHistoryPoint[]> {
    const capped = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = await this.request<Record<string, unknown>>('/api/v5/public/funding-rate-history', {
      instId: symbolToOkxSwapInstId(symbol),
      limit: capped,
    });
    const out: BybitFundingHistoryPoint[] = [];
    for (const row of rows) {
      const rate = Number(row.realizedRate ?? row.fundingRate);
      const ts = Number(row.fundingTime);
      if (!Number.isFinite(rate) || !Number.isFinite(ts) || ts <= 0) continue;
      out.push({ symbol, fundingRate: rate, fundingTime: ts });
    }
    out.sort((a, b) => a.fundingTime - b.fundingTime);
    return out;
  }
}
