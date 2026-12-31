import type { InstrumentInfo, TradingSymbol } from '../../../shared/schemas/trading';
import {
  isTradFiOrNonCryptoSymbol,
  isTradFiSymbolType,
  type BybitV5Client,
} from '../market-data/bybitClient';
import type { MarketDataService } from '../market-data/marketDataService';
import { alignTo4hUtcOpen, FOUR_HOURS_MS, type PremDataService } from './premDataService';
import type { UtaBar } from './utaPortfolioEngine';
import type { UtaBacktestDataset } from './utaPortfolioLabRunner';
import type { Prem4hBar } from './utaPortfolioRepo';

export const ONE_DAY_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_UTA_BYBIT_UNIVERSE: readonly string[] = [
  'BTCUSDT',
  'ETHUSDT',
  'SOLUSDT',
  'XRPUSDT',
  'DOGEUSDT',
  'BNBUSDT',
  'AVAXUSDT',
  'LINKUSDT',
  'ADAUSDT',
  'SUIUSDT',
  'ARBUSDT',
  'OPUSDT',
  'NEARUSDT',
  'APTUSDT',
  'WIFUSDT',
  '1000PEPEUSDT',
];

interface BybitV5Envelope<T> {
  retCode: number;
  retMsg: string;
  result?: T;
}

export interface RealBybitDatasetLoadResult {
  dataset: UtaBacktestDataset;
  symbolsLoaded: string[];
  premBarsUsed: number;
  fundingPointsUsed: number;
  note: string;
}

export interface LoadRealBybitUtaDatasetOptions {
  publicBybitClient: Pick<BybitV5Client, 'getPublicRestBaseUrl'>;
  premData: PremDataService;
  marketData?: Pick<MarketDataService, 'getInstrument' | 'getTickers'>;
  days: number;
  symbols?: readonly string[];
  refreshPrem4h?: boolean;
  fetchImpl?: typeof fetch;
  minRequestIntervalMs?: number;
}

async function fetchJsonWithBackoff<T>(
  url: string,
  fetchImpl: typeof fetch,
  maxRetries: number = 3
): Promise<T> {
  let attempt = 0;
  let delayMs = 250;
  while (true) {
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(9000),
      });
      if (!res.ok) {
        const nonRetryable = res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404;
        const err = new Error(`Bybit HTTP ${res.status} on ${url.split('?')[0]}`);
        if (nonRetryable) throw err;
        throw Object.assign(err, { retryable: true });
      }
      const envelope = (await res.json()) as BybitV5Envelope<T>;
      if (envelope.retCode !== 0 || !envelope.result) {
        const retryable = envelope.retCode === 10006 || envelope.retCode === 10018;
        const err = new Error(
          `Bybit API error ${envelope.retCode}: ${envelope.retMsg || 'empty result'}`
        );
        if (!retryable) throw err;
        throw Object.assign(err, { retryable: true });
      }
      return envelope.result;
    } catch (err) {
      const isRetryable =
        !(err instanceof Error) ||
        (err as { retryable?: boolean }).retryable === true ||
        err.name === 'AbortError' ||
        err.name === 'TimeoutError' ||
        err.name === 'TypeError';
      attempt += 1;
      if (!isRetryable || attempt >= maxRetries) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      delayMs *= 2;
    }
  }
}

function createSharedPacer(minIntervalMs: number): () => Promise<void> {
  let nextSlotAt = 0;
  return async () => {
    if (minIntervalMs <= 0) return;
    const now = Date.now();
    const scheduled = Math.max(now, nextSlotAt);
    nextSlotAt = scheduled + minIntervalMs;
    const waitMs = scheduled - now;
    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  };
}

/**
 * Fetches strictly confirmed closed Bybit V5 linear klines (`240` = 4H or `D` = 1D)
 * by paginating backwards until `barsNeeded` closed bars are gathered.
 */
export async function fetchPaginatedBybitLinearKlines(opts: {
  baseUrl: string;
  symbol: string;
  interval: '240' | 'D';
  barsNeeded: number;
  spreadBps?: number;
  fetchImpl?: typeof fetch;
  minRequestIntervalMs?: number;
  nowMs?: number;
  paceRequest?: () => Promise<void>;
}): Promise<UtaBar[]> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const intervalMs = opts.interval === '240' ? FOUR_HOURS_MS : ONE_DAY_MS;
  const nowMs = opts.nowMs ?? Date.now();
  const currentBarOpen =
    opts.interval === '240'
      ? alignTo4hUtcOpen(nowMs)
      : Math.floor(nowMs / ONE_DAY_MS) * ONE_DAY_MS;
  const cleanSymbol = opts.symbol.trim().toUpperCase();
  const spreadBps = opts.spreadBps ?? 4.0;
  const paceMs = opts.minRequestIntervalMs ?? 60;

  const byOpen = new Map<number, UtaBar>();
  let endCursorMs: number | undefined = currentBarOpen - 1;
  const maxPages = Math.min(12, Math.ceil(opts.barsNeeded / 950) + 2);

  for (let page = 0; page < maxPages && byOpen.size < opts.barsNeeded; page += 1) {
    if (opts.paceRequest) {
      await opts.paceRequest();
    } else if (page > 0 && paceMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, paceMs));
    }
    const pageLimit = Math.min(1000, Math.max(50, opts.barsNeeded - byOpen.size + 10));
    const params = new URLSearchParams({
      category: 'linear',
      symbol: cleanSymbol,
      interval: opts.interval,
      limit: String(pageLimit),
    });
    if (endCursorMs !== undefined && endCursorMs > 0) {
      params.set('end', String(Math.floor(endCursorMs)));
    }

    const url = `${opts.baseUrl}/v5/market/kline?${params.toString()}`;
    const result = await fetchJsonWithBackoff<{ list?: string[][] }>(url, fetchImpl);
    const rows = result.list ?? [];
    if (rows.length === 0) break;

    let oldestInPage = Infinity;
    let added = 0;
    for (const row of rows) {
      if (!Array.isArray(row) || row.length < 6) continue;
      const openTime = Number(row[0]);
      const open = Number(row[1]);
      const high = Number(row[2]);
      const low = Number(row[3]);
      const close = Number(row[4]);
      const volume = Number(row[5]);
      const turnoverRaw = row.length >= 7 ? Number(row[6]) : NaN;
      if (
        !Number.isFinite(openTime) ||
        !Number.isFinite(open) ||
        !Number.isFinite(high) ||
        !Number.isFinite(low) ||
        !Number.isFinite(close) ||
        !Number.isFinite(volume) ||
        open <= 0 ||
        close <= 0
      ) {
        continue;
      }
      if (openTime < oldestInPage) oldestInPage = openTime;
      // Enforce exact UTC boundary and strictly closed confirmed bars (causal)
      if (openTime % intervalMs !== 0 || openTime >= currentBarOpen) {
        continue;
      }
      const quoteVolume =
        Number.isFinite(turnoverRaw) && turnoverRaw >= 0 ? turnoverRaw : volume * close;
      if (!byOpen.has(openTime)) {
        byOpen.set(openTime, {
          symbol: cleanSymbol,
          openTime,
          closeTime: openTime + intervalMs - 1,
          open,
          high,
          low,
          close,
          volume,
          quoteVolume,
          spreadBps,
        });
        added += 1;
      }
    }

    if (!Number.isFinite(oldestInPage) || added === 0) break;
    endCursorMs = oldestInPage - 1;
  }

  return Array.from(byOpen.values()).sort((a, b) => a.openTime - b.openTime);
}

/**
 * Fetches real Bybit V5 linear funding history (supports both 8h and 1h settlement intervals)
 * and aggregates settlements into exact UTC-day 24h funding sums.
 */
export async function fetchDailyFundingSumsBybit(opts: {
  baseUrl: string;
  symbol: string;
  startTimeMs: number;
  endTimeMs: number;
  fetchImpl?: typeof fetch;
  minRequestIntervalMs?: number;
  paceRequest?: () => Promise<void>;
}): Promise<{ funding24hByDayOpenMs: Map<number, number>; pointsCount: number }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const paceMs = opts.minRequestIntervalMs ?? 50;
  const cleanSymbol = opts.symbol.trim().toUpperCase();
  const seen = new Map<number, number>();
  let endCursor = Math.floor(opts.endTimeMs);

  const maxPages = Math.max(
    24,
    Math.ceil(((opts.endTimeMs - opts.startTimeMs) / 3_600_000 + 48) / 200)
  );
  for (let page = 0; page < maxPages && endCursor >= opts.startTimeMs; page += 1) {
    if (opts.paceRequest) {
      await opts.paceRequest();
    } else if (page > 0 && paceMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, paceMs));
    }
    const params = new URLSearchParams({
      category: 'linear',
      symbol: cleanSymbol,
      limit: '200',
      endTime: String(endCursor),
    });
    const url = `${opts.baseUrl}/v5/market/funding/history?${params.toString()}`;
    const result = await fetchJsonWithBackoff<{
      list?: Array<{ fundingRate?: string; fundingRateTimestamp?: string }>;
    }>(url, fetchImpl);
    const rows = result.list ?? [];
    if (rows.length === 0) break;

    let oldest = Infinity;
    let added = 0;
    for (const row of rows) {
      const ts = Number(row.fundingRateTimestamp);
      const rate = Number(row.fundingRate);
      if (!Number.isFinite(ts) || !Number.isFinite(rate)) continue;
      if (ts < oldest) oldest = ts;
      if (ts >= opts.startTimeMs && ts <= opts.endTimeMs && !seen.has(ts)) {
        seen.set(ts, rate);
        added += 1;
      }
    }
    if (!Number.isFinite(oldest) || oldest < opts.startTimeMs || added === 0) break;
    endCursor = oldest - 1;
  }

  const funding24hByDayOpenMs = new Map<number, number>();
  for (const [ts, rate] of seen.entries()) {
    const dayOpen = Math.floor(ts / ONE_DAY_MS) * ONE_DAY_MS;
    funding24hByDayOpenMs.set(dayOpen, (funding24hByDayOpenMs.get(dayOpen) ?? 0) + rate);
  }
  return { funding24hByDayOpenMs, pointsCount: seen.size };
}

/**
 * Fetches Bybit V5 linear instruments and returns the set of USDT symbols
 * classified as non-crypto/TradFi via `symbolType` (e.g. stock, etf, commodity, forex).
 * Non-fatal: returns an empty set if the metadata call fails.
 */
export async function fetchBybitTradFiSymbolSet(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch
): Promise<Set<string>> {
  const tradFi = new Set<string>();
  try {
    let cursor = '';
    for (let page = 0; page < 10; page += 1) {
      const params = new URLSearchParams({ category: 'linear', limit: '1000' });
      if (cursor) params.set('cursor', cursor);
      const url = `${baseUrl}/v5/market/instruments-info?${params.toString()}`;
      const result = await fetchJsonWithBackoff<{
        list?: Array<{ symbol?: string; symbolType?: string }>;
        nextPageCursor?: string;
      }>(url, fetchImpl, 2);
      for (const item of result.list ?? []) {
        const sym = String(item.symbol ?? '').trim().toUpperCase();
        if (!sym) continue;
        if (isTradFiSymbolType(item.symbolType)) tradFi.add(sym);
      }
      cursor = String(result.nextPageCursor ?? '').trim();
      if (!cursor) break;
    }
  } catch {
    // Non-fatal: fall back to regex-based isTradFiOrNonCryptoSymbol filtering
  }
  return tradFi;
}

/**
 * Fetches current Bybit V5 linear tickers to derive real L1 spreads (bps) and rank
 * pure-crypto symbols by 24h USDT turnover.
 */
async function fetchBybitLinearTickerMeta(
  baseUrl: string,
  fetchImpl: typeof fetch
): Promise<{
  tickers: Map<string, { spreadBps: number; turnover24h: number; fundingRate: number }>;
  tradFiSymbols: Set<string>;
}> {
  const out = new Map<string, { spreadBps: number; turnover24h: number; fundingRate: number }>();
  const tradFiSymbols = await fetchBybitTradFiSymbolSet(baseUrl, fetchImpl);
  try {
    const url = `${baseUrl}/v5/market/tickers?category=linear`;
    const result = await fetchJsonWithBackoff<{
      list?: Array<{
        symbol?: string;
        lastPrice?: string;
        bid1Price?: string;
        ask1Price?: string;
        turnover24h?: string;
        fundingRate?: string;
      }>;
    }>(url, fetchImpl, 2);

    for (const t of result.list ?? []) {
      const sym = String(t.symbol ?? '').trim().toUpperCase();
      if (!sym || tradFiSymbols.has(sym) || isTradFiOrNonCryptoSymbol(sym)) continue;
      const last = Number(t.lastPrice ?? 0);
      const bid = Number(t.bid1Price ?? last);
      const ask = Number(t.ask1Price ?? last);
      const turnover24h = Number(t.turnover24h ?? 0);
      const fundingRate = Number(t.fundingRate ?? 0);
      const mid = bid > 0 && ask >= bid ? (bid + ask) / 2 : last;
      const spreadBps =
        mid > 0 && bid > 0 && ask >= bid ? Math.max(0, ((ask - bid) / mid) * 10_000) : 4.0;
      out.set(sym, {
        spreadBps: Number(spreadBps.toFixed(2)),
        turnover24h: Number.isFinite(turnover24h) ? turnover24h : 0,
        fundingRate: Number.isFinite(fundingRate) ? fundingRate : 0,
      });
    }
  } catch {
    // Non-fatal: fall back to default universe & default spreads if ticker snapshot fails
  }
  return { tickers: out, tradFiSymbols };
}

/**
 * Loads a real Bybit V5 historical dataset (4H/1D OHLCV, 8h/1h funding history,
 * real `prem_4h` bars via `PremDataService`, and instrument precision) for
 * `BYBIT_REAL` UTA Lab backtests.
 *
 * STRICTLY FAIL-CLOSED: never silently falls back to `buildDeterministicUtaDataset()`.
 * Throws a clear error if real BTCUSDT or universe bars cannot be loaded.
 */
export async function loadRealBybitUtaDataset(
  opts: LoadRealBybitUtaDatasetOptions
): Promise<RealBybitDatasetLoadResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const baseUrl = opts.publicBybitClient.getPublicRestBaseUrl();
  const nowMs = Date.now();
  const paceRequest = createSharedPacer(opts.minRequestIntervalMs ?? 50);
  const warmupDays = 100; // 600 4H bars for EMA200 / qv_med20 / prem_z540 warmup
  const totalDaysNeeded = warmupDays + Math.max(30, opts.days);
  const total4hBarsNeeded = totalDaysNeeded * 6;

  // 1. Resolve symbol universe (pure crypto USDT perpetuals only, always starting with BTCUSDT)
  const { tickers: tickerMeta, tradFiSymbols } = await fetchBybitLinearTickerMeta(baseUrl, fetchImpl);
  let targetSymbols: string[];
  if (opts.symbols && opts.symbols.length > 0) {
    const cleaned = opts.symbols
      .map((s) => s.trim().toUpperCase())
      .filter(
        (s) =>
          /^[A-Z0-9]{2,20}USDT$/.test(s) &&
          !tradFiSymbols.has(s) &&
          !isTradFiOrNonCryptoSymbol(s)
      );
    targetSymbols = Array.from(new Set(['BTCUSDT', ...cleaned]));
  } else {
    const topFromTickers = Array.from(tickerMeta.entries())
      .filter(([, m]) => m.turnover24h >= 5_000_000)
      .sort((a, b) => b[1].turnover24h - a[1].turnover24h)
      .slice(0, 18)
      .map(([sym]) => sym);
    targetSymbols = Array.from(
      new Set(['BTCUSDT', ...DEFAULT_UTA_BYBIT_UNIVERSE, ...topFromTickers])
    ).slice(0, 20);
  }

  // 2. Fetch BTCUSDT anchor bars first — fail closed if unavailable
  const btcSpread = tickerMeta.get('BTCUSDT')?.spreadBps ?? 1.5;
  const btc4h = await fetchPaginatedBybitLinearKlines({
    baseUrl,
    symbol: 'BTCUSDT',
    interval: '240',
    barsNeeded: total4hBarsNeeded,
    spreadBps: btcSpread,
    fetchImpl,
    minRequestIntervalMs: opts.minRequestIntervalMs,
    nowMs,
    paceRequest,
  });
  const btc1d = await fetchPaginatedBybitLinearKlines({
    baseUrl,
    symbol: 'BTCUSDT',
    interval: 'D',
    barsNeeded: totalDaysNeeded,
    spreadBps: btcSpread,
    fetchImpl,
    minRequestIntervalMs: opts.minRequestIntervalMs,
    nowMs,
    paceRequest,
  });

  if (btc1d.length < 35 || btc4h.length < 120) {
    throw new Error(
      `BYBIT_REAL backtest aborted: insufficient real Bybit historical bars for BTCUSDT (got ${btc4h.length} 4H bars, ${btc1d.length} 1D bars; need >=120 4H and >=35 1D). Check Bybit public REST connectivity or explicitly select dataSourceMode="SYNTHETIC_DEMO".`
    );
  }

  const timestamps4h = btc4h.map((b) => b.openTime);
  const timestamps1d = btc1d.map((b) => b.openTime);
  const rangeStartMs = timestamps1d[0];
  const rangeEndMs = timestamps1d[timestamps1d.length - 1] + ONE_DAY_MS - 1;

  const bars4hBySymbol: Record<string, UtaBar[]> = {};
  const bars1dBySymbol: Record<string, UtaBar[]> = {};
  const prem4hBySymbol: Record<string, Prem4hBar[]> = {};
  const instrumentsBySymbol: Record<
    string,
    Pick<InstrumentInfo, 'qtyStep' | 'minOrderQty' | 'tickSize' | 'maxLeverage'>
  > = {};

  const attachInstrument = (sym: string): void => {
    if (!opts.marketData) return;
    try {
      const inst = opts.marketData.getInstrument(sym as TradingSymbol);
      if (inst && inst.qtyStep > 0 && inst.tickSize > 0) {
        instrumentsBySymbol[sym] = {
          qtyStep: inst.qtyStep,
          minOrderQty: inst.minOrderQty,
          tickSize: inst.tickSize,
          maxLeverage: inst.maxLeverage,
        };
      }
    } catch {
      // Optional fallback handled by runner's defaultInstrumentForPrice
    }
  };

  let totalPremBarsUsed = 0;
  let totalFundingPointsUsed = 0;
  const missingFundingSymbols: string[] = [];
  const loadedSymbols: string[] = [];

  // Helper to fetch/load prem_4h from PremDataService & pass directly into dataset
  const earliestBtc4hOpen = btc4h[0]?.openTime ?? 0;
  const latestBtc4hOpen = btc4h[btc4h.length - 1]?.openTime ?? 0;
  const loadPrem4hForSymbol = async (sym: string): Promise<Prem4hBar[]> => {
    const premTarget = Math.min(6000, Math.max(700, total4hBarsNeeded));
    let cached = opts.premData.getCachedPrem4h(sym, premTarget);
    const earliestCachedOpen = cached.length > 0 ? cached[0].openTime : Infinity;
    const latestCachedOpen = cached.length > 0 ? cached[cached.length - 1].openTime : 0;
    const needsFetch =
      opts.refreshPrem4h === true ||
      cached.length === 0 ||
      earliestCachedOpen > earliestBtc4hOpen ||
      latestCachedOpen < latestBtc4hOpen;
    if (needsFetch) {
      try {
        await opts.premData.fetchPrem4hForSymbol(sym, { limit: premTarget });
        cached = opts.premData.getCachedPrem4h(sym, premTarget);
      } catch {
        // Keep whatever cached bars exist in SQLite if single-symbol fetch errors
      }
    }
    return cached;
  };

  // Attach BTCUSDT funding + prem_4h
  const btcFunding = await fetchDailyFundingSumsBybit({
    baseUrl,
    symbol: 'BTCUSDT',
    startTimeMs: rangeStartMs,
    endTimeMs: rangeEndMs,
    fetchImpl,
    minRequestIntervalMs: opts.minRequestIntervalMs,
    paceRequest,
  }).catch(() => ({ funding24hByDayOpenMs: new Map<number, number>(), pointsCount: 0 }));
  totalFundingPointsUsed += btcFunding.pointsCount;
  if (btcFunding.pointsCount === 0 || btcFunding.funding24hByDayOpenMs.size < Math.floor(btc1d.length * 0.5)) {
    missingFundingSymbols.push('BTCUSDT');
  }

  bars4hBySymbol['BTCUSDT'] = btc4h;
  bars1dBySymbol['BTCUSDT'] = btc1d.map((b) => ({
    ...b,
    funding24h: btcFunding.funding24hByDayOpenMs.get(b.openTime) ?? 0,
  }));
  const btcPrem = await loadPrem4hForSymbol('BTCUSDT');
  prem4hBySymbol['BTCUSDT'] = btcPrem;
  totalPremBarsUsed += btcPrem.length;
  attachInstrument('BTCUSDT');
  loadedSymbols.push('BTCUSDT');

  // 3. Fetch altcoins and align strictly to BTC timestamps (no forward-fill of future bars)
  for (const sym of targetSymbols) {
    if (sym === 'BTCUSDT') continue;
    try {
      const spreadBps = tickerMeta.get(sym)?.spreadBps ?? 4.5;
      const [raw4h, raw1d, fundingRes] = await Promise.all([
        fetchPaginatedBybitLinearKlines({
          baseUrl,
          symbol: sym,
          interval: '240',
          barsNeeded: total4hBarsNeeded,
          spreadBps,
          fetchImpl,
          minRequestIntervalMs: opts.minRequestIntervalMs,
          nowMs,
          paceRequest,
        }),
        fetchPaginatedBybitLinearKlines({
          baseUrl,
          symbol: sym,
          interval: 'D',
          barsNeeded: totalDaysNeeded,
          spreadBps,
          fetchImpl,
          minRequestIntervalMs: opts.minRequestIntervalMs,
          nowMs,
          paceRequest,
        }),
        fetchDailyFundingSumsBybit({
          baseUrl,
          symbol: sym,
          startTimeMs: rangeStartMs,
          endTimeMs: rangeEndMs,
          fetchImpl,
          minRequestIntervalMs: opts.minRequestIntervalMs,
          paceRequest,
        }).catch(() => ({ funding24hByDayOpenMs: new Map<number, number>(), pointsCount: 0 })),
      ]);

      if (raw4h.length < 30 || raw1d.length < 15) continue;
      totalFundingPointsUsed += fundingRes.pointsCount;
      if (
        fundingRes.pointsCount === 0 ||
        fundingRes.funding24hByDayOpenMs.size < Math.floor(raw1d.length * 0.5)
      ) {
        missingFundingSymbols.push(sym);
      }

      const map4h = new Map<number, UtaBar>();
      for (const b of raw4h) map4h.set(b.openTime, b);
      const map1d = new Map<number, UtaBar>();
      for (const b of raw1d) {
        map1d.set(b.openTime, {
          ...b,
          funding24h: fundingRes.funding24hByDayOpenMs.get(b.openTime) ?? 0,
        });
      }

      // Align to canonical timestamp grid; pre-listing bars are represented with close=0 so runner skips cleanly
      const aligned4h: UtaBar[] = timestamps4h.map((t) => {
        const hit = map4h.get(t);
        if (hit) return hit;
        return {
          symbol: sym,
          openTime: t,
          closeTime: t + FOUR_HOURS_MS - 1,
          open: 0,
          high: 0,
          low: 0,
          close: 0,
          volume: 0,
          quoteVolume: 0,
          spreadBps,
        };
      });

      const aligned1d: UtaBar[] = timestamps1d.map((t) => {
        const hit = map1d.get(t);
        if (hit) return hit;
        return {
          symbol: sym,
          openTime: t,
          closeTime: t + ONE_DAY_MS - 1,
          open: 0,
          high: 0,
          low: 0,
          close: 0,
          volume: 0,
          quoteVolume: 0,
          spreadBps,
          funding24h: 0,
        };
      });

      const symPrem = await loadPrem4hForSymbol(sym);
      bars4hBySymbol[sym] = aligned4h;
      bars1dBySymbol[sym] = aligned1d;
      prem4hBySymbol[sym] = symPrem;
      totalPremBarsUsed += symPrem.length;
      attachInstrument(sym);
      loadedSymbols.push(sym);
    } catch {
      // Skip individual unavailable symbol without poisoning entire dataset
    }
  }

  if (loadedSymbols.length < 2) {
    throw new Error(
      `BYBIT_REAL backtest aborted: only ${loadedSymbols.length} symbol(s) loaded from Bybit V5 public REST. Ensure network access to ${baseUrl} or explicitly select dataSourceMode="SYNTHETIC_DEMO".`
    );
  }

  const startDate = new Date(timestamps1d[0]).toISOString().slice(0, 10);
  const endDate = new Date(timestamps1d[timestamps1d.length - 1]).toISOString().slice(0, 10);
  const fundingCoverageNote =
    missingFundingSymbols.length > 0
      ? ` · partial/missing funding history on ${missingFundingSymbols.length} symbol(s): ${missingFundingSymbols.slice(0, 5).join(', ')}${missingFundingSymbols.length > 5 ? '…' : ''}`
      : '';
  const note = `Real Bybit V5 linear (${loadedSymbols.length} active perps, max 20 — survivorship-biased, no delisted coins; live-pipeline validation only, not full multi-year Colab BY_FULL_INV_D benchmark · ${btc4h.length} 4H / ${btc1d.length} 1D bars, ${totalPremBarsUsed} prem_4h bars, ${totalFundingPointsUsed} funding settlements, ${startDate}..${endDate}${fundingCoverageNote})`;

  return {
    dataset: {
      timestamps4h,
      timestamps1d,
      bars4hBySymbol,
      bars1dBySymbol,
      prem4hBySymbol,
      instrumentsBySymbol,
    },
    symbolsLoaded: loadedSymbols,
    premBarsUsed: totalPremBarsUsed,
    fundingPointsUsed: totalFundingPointsUsed,
    note,
  };
}
