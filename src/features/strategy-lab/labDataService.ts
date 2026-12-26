import {
  SymbolSchema,
  type LabBulkImportInput,
  type LabSymbolStatus,
  type Timeframe,
  type TradingSymbol,
} from '../../../shared/schemas/trading';
import type { LabCandle, LabFundingRate, LabRepository, LabSymbolMetadata } from './labRepository';

const BYBIT_PUBLIC_BASE_URL = 'https://api.bybit.com';
const MAX_CSV_BYTES = 15 * 1024 * 1024;
const BYBIT_KLINE_PAGE_LIMIT = 1000;
const BYBIT_FUNDING_PAGE_LIMIT = 200;
const RATE_LIMIT_DELAY_MS = 120;

export function sanitizeImportFilename(rawName: string): string {
  const base = rawName.replace(/\\/g, '/').split('/').pop() ?? 'dataset.csv';
  const cleaned = base
    .replace(/\.\./g, '')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 128);
  return cleaned.length > 0 ? cleaned : 'dataset.csv';
}

export function sanitizeCsvCell(raw: string): string {
  let cell = raw.trim().replace(/^"|"$/g, '').trim();
  // Strip spreadsheet formula injection prefixes while preserving signed numbers
  if (/^[=@\t\r]/.test(cell)) {
    cell = cell.replace(/^[=@\t\r]+/, '').trim();
  }
  return cell;
}

export function inferSymbolFromFilename(filename: string): TradingSymbol | null {
  const safe = sanitizeImportFilename(filename).replace(/\.[^.]+$/, '');
  const tokens = safe.toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
  for (const token of tokens) {
    const parsed = SymbolSchema.safeParse(token);
    if (parsed.success) {
      return parsed.data;
    }
  }
  const compact = safe.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const match = compact.match(/([A-Z0-9]{2,16}USDT)/);
  if (match) {
    const parsed = SymbolSchema.safeParse(match[1]);
    if (parsed.success) return parsed.data;
  }
  return null;
}

export function parseFundingCsvText(symbol: TradingSymbol, csvText: string): LabFundingRate[] {
  const byteLength = Buffer.byteLength(csvText, 'utf8');
  if (byteLength > 5 * 1024 * 1024) {
    throw new Error('Funding CSV payload exceeds the 5 MB limit');
  }
  const lines = csvText
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));

  if (lines.length < 2) {
    return [];
  }

  const rawHeaders = lines[0]
    .split(',')
    .map((h) => sanitizeCsvCell(h).toLowerCase());
  const findCol = (aliases: readonly string[]): number =>
    rawHeaders.findIndex((h) => aliases.includes(h));

  const tsCol = findCol([
    'funding_time',
    'fundingtime',
    'fundingratetimestamp',
    'timestamp',
    'time',
    'date',
    'datetime',
    'ts',
  ]);
  const rateCol = findCol(['funding_rate', 'fundingrate', 'rate', 'funding']);

  if (tsCol === -1 || rateCol === -1) {
    throw new Error(
      'Funding CSV header must include funding_time (or timestamp/date) and funding_rate (or rate)'
    );
  }

  const rates: LabFundingRate[] = [];
  for (let i = 1; i < lines.length; i += 1) {
    const cols = lines[i].split(',').map(sanitizeCsvCell);
    const rawTs = cols[tsCol];
    const rawRate = cols[rateCol];
    if (!rawTs || rawRate === undefined || rawRate === '') continue;

    let fundingTime: number;
    const numericTs = Number(rawTs);
    if (Number.isFinite(numericTs) && rawTs !== '') {
      fundingTime = numericTs > 1e11 ? Math.floor(numericTs) : Math.floor(numericTs * 1000);
    } else {
      const parsedDate = Date.parse(rawTs);
      if (!Number.isFinite(parsedDate)) {
        throw new Error(`Funding CSV row ${i + 1}: invalid timestamp "${rawTs}"`);
      }
      fundingTime = parsedDate;
    }
    const fundingRate = Number(rawRate);
    if (!Number.isFinite(fundingTime) || fundingTime <= 0 || !Number.isFinite(fundingRate)) {
      throw new Error(`Funding CSV row ${i + 1}: invalid funding rate or timestamp`);
    }
    rates.push({ symbol, fundingTime, fundingRate });
  }

  return rates;
}

export function timeframeToMs(timeframe: Timeframe): number {
  switch (timeframe) {
    case '1H':
      return 60 * 60 * 1000;
    case '2H':
      return 2 * 60 * 60 * 1000;
    case '4H':
      return 4 * 60 * 60 * 1000;
    case '12H':
      return 12 * 60 * 60 * 1000;
    case '1D':
      return 24 * 60 * 60 * 1000;
  }
}

export function timeframeToBybitInterval(timeframe: Timeframe): string {
  switch (timeframe) {
    case '1H':
      return '60';
    case '2H':
      return '120';
    case '4H':
      return '240';
    case '12H':
      return '720';
    case '1D':
      return 'D';
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Sync aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Sync aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isValidOhlc(
  open: number,
  high: number,
  low: number,
  close: number,
  volume: number
): boolean {
  return (
    Number.isFinite(open) &&
    Number.isFinite(high) &&
    Number.isFinite(low) &&
    Number.isFinite(close) &&
    Number.isFinite(volume) &&
    open > 0 &&
    high > 0 &&
    low > 0 &&
    close > 0 &&
    volume >= 0 &&
    high >= low &&
    high >= open &&
    high >= close &&
    low <= open &&
    low <= close
  );
}

export interface SyncProgressEvent {
  symbol: TradingSymbol;
  stage: 'DISCOVERY' | 'KLINES' | 'FUNDING';
  fetchedBars: number;
  fetchedFunding: number;
  completedSymbols: number;
  totalSymbols: number;
}

export interface SyncSymbolResult {
  symbol: TradingSymbol;
  timeframe: Timeframe;
  fetchedBars: number;
  fetchedFunding: number;
  skippedUpToDate: boolean;
  warnings: string[];
}

export interface SyncDatasetsResult {
  symbols: SyncSymbolResult[];
  discoveredSymbols?: number;
  totalBarsUpserted: number;
  totalFundingUpserted: number;
  durationMs: number;
}

export interface CsvImportResult {
  symbol: TradingSymbol;
  timeframe: Timeframe;
  importedBars: number;
  importedFundingRates: number;
  minOpenTime: number | null;
  maxOpenTime: number | null;
  status: LabSymbolStatus;
  listingTime: number | null;
}

export interface BulkImportFileOutcome {
  filename: string;
  symbol: TradingSymbol | null;
  ok: boolean;
  importedBars: number;
  importedFundingRates: number;
  status?: LabSymbolStatus;
  error?: string;
}

export interface BulkImportResult {
  importedCount: number;
  failedCount: number;
  totalBarsImported: number;
  totalFundingImported: number;
  results: BulkImportFileOutcome[];
}

interface BybitApiEnvelope<T> {
  retCode: number;
  retMsg: string;
  result?: T;
}

interface BybitKlineResult {
  list?: string[][];
}

interface BybitFundingResult {
  list?: Array<{
    symbol: string;
    fundingRate: string;
    fundingRateTimestamp: string;
  }>;
}

interface BybitInstrumentsInfoResult {
  nextPageCursor?: string;
  list?: Array<{
    symbol: string;
    contractType?: string;
    status?: string;
    quoteCoin?: string;
    launchTime?: string;
  }>;
}

/**
 * Isolated public-only historical data fetcher & CSV importer for Strategy Lab.
 * Uses ONLY Bybit V5 public REST market endpoints (no auth keys, no private/order APIs).
 */
export class LabDataService {
  constructor(
    private readonly repo: LabRepository,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly baseUrl: string = BYBIT_PUBLIC_BASE_URL
  ) {}

  private async fetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    const onParentAbort = () => controller.abort();
    signal?.addEventListener('abort', onParentAbort, { once: true });

    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`Bybit public API HTTP ${response.status}`);
      }
      const data = (await response.json()) as BybitApiEnvelope<T>;
      if (data.retCode !== 0 || !data.result) {
        throw new Error(`Bybit public API error (${data.retCode}): ${data.retMsg}`);
      }
      return data.result;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', onParentAbort);
    }
  }

  private async fetchKlineRange(
    symbol: TradingSymbol,
    timeframe: Timeframe,
    rangeStart: number,
    rangeEnd: number,
    signal?: AbortSignal,
    onBatch?: (count: number) => void
  ): Promise<number> {
    const tfMs = timeframeToMs(timeframe);
    const interval = timeframeToBybitInterval(timeframe);
    const now = Date.now();
    let cursorEnd = Math.min(rangeEnd, now - tfMs);
    if (cursorEnd < rangeStart) return 0;

    let totalUpserted = 0;
    let safetyPages = 0;
    const maxPages = 60;

    while (cursorEnd >= rangeStart && safetyPages < maxPages) {
      if (signal?.aborted) {
        throw new Error('Sync aborted');
      }
      safetyPages += 1;

      const params = new URLSearchParams({
        category: 'linear',
        symbol,
        interval,
        start: String(Math.floor(rangeStart)),
        end: String(Math.floor(cursorEnd)),
        limit: String(BYBIT_KLINE_PAGE_LIMIT),
      });

      const url = `${this.baseUrl}/v5/market/kline?${params.toString()}`;
      const result = await this.fetchJson<BybitKlineResult>(url, signal);
      const list = result.list ?? [];
      if (list.length === 0) {
        break;
      }

      const batch: LabCandle[] = [];
      let minOpenTime = Infinity;

      for (const item of list) {
        const openTime = Number(item[0]);
        const open = Number(item[1]);
        const high = Number(item[2]);
        const low = Number(item[3]);
        const close = Number(item[4]);
        const volume = Number(item[5]);
        const turnover = Number(item[6]);

        if (!Number.isFinite(openTime)) continue;
        if (openTime < minOpenTime) minOpenTime = openTime;

        const closeTime = openTime + tfMs - 1;
        // Strictly confirmed closed bars only
        if (closeTime >= now) continue;
        if (openTime < rangeStart || openTime > rangeEnd) continue;
        if (!isValidOhlc(open, high, low, close, volume)) continue;

        const quoteVolume =
          Number.isFinite(turnover) && turnover >= 0 ? turnover : volume * close;

        batch.push({
          symbol,
          timeframe,
          openTime,
          closeTime,
          open,
          high,
          low,
          close,
          volume,
          confirmed: true,
          quoteVolume,
          source: 'BYBIT_PUBLIC',
        });
      }

      if (batch.length > 0) {
        this.repo.upsertCandles(batch);
        totalUpserted += batch.length;
        onBatch?.(totalUpserted);
      }

      if (!Number.isFinite(minOpenTime) || minOpenTime <= rangeStart || minOpenTime > cursorEnd) {
        break;
      }
      const nextCursorEnd = minOpenTime - 1;
      if (nextCursorEnd >= cursorEnd) {
        break;
      }
      cursorEnd = nextCursorEnd;

      if (list.length < BYBIT_KLINE_PAGE_LIMIT) {
        break;
      }

      await sleepAbortable(RATE_LIMIT_DELAY_MS, signal);
    }

    return totalUpserted;
  }

  private async fetchFundingRange(
    symbol: TradingSymbol,
    rangeStart: number,
    rangeEnd: number,
    signal?: AbortSignal,
    onBatch?: (count: number) => void
  ): Promise<number> {
    const now = Date.now();
    let cursorEnd = Math.min(rangeEnd, now);
    if (cursorEnd < rangeStart) return 0;

    let totalUpserted = 0;
    let safetyPages = 0;
    const maxPages = 60;

    while (cursorEnd >= rangeStart && safetyPages < maxPages) {
      if (signal?.aborted) {
        throw new Error('Sync aborted');
      }
      safetyPages += 1;

      const params = new URLSearchParams({
        category: 'linear',
        symbol,
        startTime: String(Math.floor(rangeStart)),
        endTime: String(Math.floor(cursorEnd)),
        limit: String(BYBIT_FUNDING_PAGE_LIMIT),
      });

      const url = `${this.baseUrl}/v5/market/funding/history?${params.toString()}`;
      const result = await this.fetchJson<BybitFundingResult>(url, signal);
      const list = result.list ?? [];
      if (list.length === 0) {
        break;
      }

      const batch: LabFundingRate[] = [];
      let minFundingTime = Infinity;

      for (const item of list) {
        const fundingTime = Number(item.fundingRateTimestamp);
        const fundingRate = Number(item.fundingRate);
        if (!Number.isFinite(fundingTime) || !Number.isFinite(fundingRate)) continue;
        if (fundingTime < minFundingTime) minFundingTime = fundingTime;
        if (fundingTime < rangeStart || fundingTime > rangeEnd) continue;

        batch.push({
          symbol,
          fundingTime,
          fundingRate,
        });
      }

      if (batch.length > 0) {
        this.repo.upsertFundingRates(batch);
        totalUpserted += batch.length;
        onBatch?.(totalUpserted);
      }

      if (
        !Number.isFinite(minFundingTime) ||
        minFundingTime <= rangeStart ||
        minFundingTime > cursorEnd
      ) {
        break;
      }
      const nextCursorEnd = minFundingTime - 1;
      if (nextCursorEnd >= cursorEnd) {
        break;
      }
      cursorEnd = nextCursorEnd;

      if (list.length < BYBIT_FUNDING_PAGE_LIMIT) {
        break;
      }

      await sleepAbortable(RATE_LIMIT_DELAY_MS, signal);
    }

    return totalUpserted;
  }

  public async fetchAllActiveLinearUsdtPerps(
    signal?: AbortSignal
  ): Promise<Array<{ symbol: TradingSymbol; listingTime: number | null }>> {
    const discovered = new Map<TradingSymbol, number | null>();
    let cursor = '';
    let safetyPages = 0;
    const maxPages = 15;

    while (safetyPages < maxPages) {
      if (signal?.aborted) {
        throw new Error('Sync aborted');
      }
      safetyPages += 1;
      const params = new URLSearchParams({
        category: 'linear',
        limit: '1000',
      });
      if (cursor) {
        params.set('cursor', cursor);
      }
      const url = `${this.baseUrl}/v5/market/instruments-info?${params.toString()}`;
      const result = await this.fetchJson<BybitInstrumentsInfoResult>(url, signal);
      const list = result.list ?? [];
      for (const item of list) {
        if (item.quoteCoin !== 'USDT') continue;
        if (item.contractType && item.contractType !== 'LinearPerpetual') continue;
        if (item.status && item.status !== 'Trading') continue;
        const parsedSym = SymbolSchema.safeParse(item.symbol);
        if (!parsedSym.success) continue;
        const rawLaunch = item.launchTime ? Number(item.launchTime) : NaN;
        const listingTime = Number.isFinite(rawLaunch) && rawLaunch > 0 ? Math.floor(rawLaunch) : null;
        discovered.set(parsedSym.data, listingTime);
      }
      const nextCursor = result.nextPageCursor?.trim() ?? '';
      if (!nextCursor || nextCursor === cursor || list.length === 0) {
        break;
      }
      cursor = nextCursor;
      await sleepAbortable(RATE_LIMIT_DELAY_MS, signal);
    }

    return Array.from(discovered.entries()).map(([symbol, listingTime]) => ({
      symbol,
      listingTime,
    }));
  }

  public async syncFromBybitPublic(params: {
    symbols: readonly TradingSymbol[];
    syncAllActiveLinearPerps?: boolean;
    timeframe: Timeframe;
    startTs: number;
    endTs: number;
    includeFunding: boolean;
    signal?: AbortSignal;
    onProgress?: (event: SyncProgressEvent) => void;
  }): Promise<SyncDatasetsResult> {
    if (params.endTs <= params.startTs) {
      throw new Error('endTs must be greater than startTs');
    }

    const startedAt = Date.now();
    const tfMs = timeframeToMs(params.timeframe);
    let uniqueSymbols = Array.from(new Set(params.symbols));
    const listingTimeMap = new Map<TradingSymbol, number | null>();
    let discoveredSymbols: number | undefined;

    if (params.syncAllActiveLinearPerps) {
      params.onProgress?.({
        symbol: 'BTCUSDT',
        stage: 'DISCOVERY',
        fetchedBars: 0,
        fetchedFunding: 0,
        completedSymbols: 0,
        totalSymbols: 0,
      });
      const activePerps = await this.fetchAllActiveLinearUsdtPerps(params.signal);
      discoveredSymbols = activePerps.length;
      const merged = new Set<TradingSymbol>(uniqueSymbols);
      const metaBatch: LabSymbolMetadata[] = [];
      const nowMs = Date.now();
      for (const item of activePerps) {
        merged.add(item.symbol);
        listingTimeMap.set(item.symbol, item.listingTime);
        metaBatch.push({
          symbol: item.symbol,
          listingTime: item.listingTime,
          status: 'ACTIVE',
          source: 'BYBIT_PUBLIC',
          updatedAt: nowMs,
        });
      }
      if (metaBatch.length > 0) {
        this.repo.upsertSymbolMetadataBatch(metaBatch);
      }
      uniqueSymbols = Array.from(merged).slice(0, 1500);
    }

    const results: SyncSymbolResult[] = [];
    let totalBarsUpserted = 0;
    let totalFundingUpserted = 0;

    for (let idx = 0; idx < uniqueSymbols.length; idx += 1) {
      if (params.signal?.aborted) {
        throw new Error('Sync aborted');
      }
      const symbol = uniqueSymbols[idx];
      const warnings: string[] = [];
      let fetchedBars = 0;
      let fetchedFunding = 0;
      let skippedUpToDate = false;

      const bounds = this.repo.getCandleTimeBounds(symbol, params.timeframe);
      const expectedInExisting =
        bounds.minOpenTime !== null && bounds.maxOpenTime !== null
          ? Math.max(1, Math.floor((bounds.maxOpenTime - bounds.minOpenTime) / tfMs) + 1)
          : 0;
      const existingDense =
        bounds.count > 0 && expectedInExisting > 0 && bounds.count >= expectedInExisting * 0.92;

      const segments: Array<[number, number]> = [];
      if (existingDense && bounds.minOpenTime !== null && bounds.maxOpenTime !== null) {
        if (params.startTs < bounds.minOpenTime - tfMs) {
          segments.push([params.startTs, bounds.minOpenTime - 1]);
        }
        if (params.endTs > bounds.maxOpenTime + tfMs) {
          segments.push([bounds.maxOpenTime + tfMs, params.endTs]);
        }
        if (segments.length === 0) {
          skippedUpToDate = true;
        }
      } else {
        segments.push([params.startTs, params.endTs]);
      }

      try {
        for (const [segStart, segEnd] of segments) {
          const count = await this.fetchKlineRange(
            symbol,
            params.timeframe,
            segStart,
            segEnd,
            params.signal,
            (barsSoFar) => {
              params.onProgress?.({
                symbol,
                stage: 'KLINES',
                fetchedBars: fetchedBars + barsSoFar,
                fetchedFunding,
                completedSymbols: idx,
                totalSymbols: uniqueSymbols.length,
              });
            }
          );
          fetchedBars += count;
        }
      } catch (err) {
        if (params.signal?.aborted) throw err;
        if (!params.syncAllActiveLinearPerps) throw err;
        warnings.push(
          `Kline sync skipped for ${symbol}: ${err instanceof Error ? err.message : 'unknown error'}`
        );
      }

      if (params.includeFunding) {
        try {
          fetchedFunding = await this.fetchFundingRange(
            symbol,
            params.startTs,
            params.endTs,
            params.signal,
            (fundingSoFar) => {
              params.onProgress?.({
                symbol,
                stage: 'FUNDING',
                fetchedBars,
                fetchedFunding: fundingSoFar,
                completedSymbols: idx,
                totalSymbols: uniqueSymbols.length,
              });
            }
          );
        } catch (err) {
          if (params.signal?.aborted) throw err;
          warnings.push(
            `Funding sync skipped for ${symbol}: ${err instanceof Error ? err.message : 'unknown error'}`
          );
        }
      }

      if (fetchedBars > 0 || skippedUpToDate) {
        this.repo.upsertSymbolMetadataBatch([
          {
            symbol,
            listingTime: listingTimeMap.get(symbol) ?? null,
            status: 'ACTIVE',
            source: 'BYBIT_PUBLIC',
            updatedAt: Date.now(),
          },
        ]);
      }

      totalBarsUpserted += fetchedBars;
      totalFundingUpserted += fetchedFunding;
      results.push({
        symbol,
        timeframe: params.timeframe,
        fetchedBars,
        fetchedFunding,
        skippedUpToDate,
        warnings,
      });

      params.onProgress?.({
        symbol,
        stage: params.includeFunding ? 'FUNDING' : 'KLINES',
        fetchedBars,
        fetchedFunding,
        completedSymbols: idx + 1,
        totalSymbols: uniqueSymbols.length,
      });
    }

    return {
      symbols: results,
      discoveredSymbols,
      totalBarsUpserted,
      totalFundingUpserted,
      durationMs: Date.now() - startedAt,
    };
  }

  public importCsvToLab(params: {
    symbol: TradingSymbol;
    timeframe: Timeframe;
    csvText: string;
    fundingCsvText?: string;
    status?: LabSymbolStatus;
    listingTime?: number | null;
  }): CsvImportResult {
    const byteLength = Buffer.byteLength(params.csvText, 'utf8');
    if (byteLength > MAX_CSV_BYTES) {
      throw new Error('CSV payload exceeds the 15 MB limit');
    }

    const lines = params.csvText
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#'));

    if (lines.length < 2) {
      throw new Error('CSV must contain a header row and at least one OHLCV data row');
    }

    const rawHeaders = lines[0]
      .split(',')
      .map((h) => sanitizeCsvCell(h).toLowerCase());

    const findCol = (aliases: readonly string[]): number =>
      rawHeaders.findIndex((h) => aliases.includes(h));

    const tsCol = findCol(['open_time', 'opentime', 'timestamp', 'time', 'date', 'datetime', 'ts']);
    const openCol = findCol(['open', 'o']);
    const highCol = findCol(['high', 'h']);
    const lowCol = findCol(['low', 'l']);
    const closeCol = findCol(['close', 'c']);
    const volCol = findCol(['volume', 'vol', 'v']);
    const qvCol = findCol(['quote_volume', 'quote_vol', 'turnover', 'quotevolume']);
    const fundingCol = findCol(['funding_rate', 'funding', 'fundingrate']);

    if (
      tsCol === -1 ||
      openCol === -1 ||
      highCol === -1 ||
      lowCol === -1 ||
      closeCol === -1 ||
      volCol === -1
    ) {
      throw new Error(
        'CSV header must include open_time (or timestamp/date), open, high, low, close, volume'
      );
    }

    const tfMs = timeframeToMs(params.timeframe);
    const candles: LabCandle[] = [];
    const fundingRates: LabFundingRate[] = [];
    let minOpenTime = Infinity;
    let maxOpenTime = -Infinity;

    for (let i = 1; i < lines.length; i += 1) {
      const cols = lines[i].split(',').map(sanitizeCsvCell);
      const rawTs = cols[tsCol];
      if (!rawTs) {
        throw new Error(`Row ${i + 1}: missing timestamp`);
      }

      let openTime: number;
      const numericTs = Number(rawTs);
      if (Number.isFinite(numericTs) && rawTs !== '') {
        // Auto-convert Unix seconds to milliseconds
        openTime = numericTs > 1e11 ? Math.floor(numericTs) : Math.floor(numericTs * 1000);
      } else {
        const parsedDate = Date.parse(rawTs);
        if (!Number.isFinite(parsedDate)) {
          throw new Error(`Row ${i + 1}: invalid timestamp "${rawTs}"`);
        }
        openTime = parsedDate;
      }

      if (!Number.isFinite(openTime) || openTime <= 0) {
        throw new Error(`Row ${i + 1}: timestamp must be a positive epoch or ISO date`);
      }

      const open = Number(cols[openCol]);
      const high = Number(cols[highCol]);
      const low = Number(cols[lowCol]);
      const close = Number(cols[closeCol]);
      const volume = Number(cols[volCol]);

      if (!isValidOhlc(open, high, low, close, volume)) {
        throw new Error(
          `Row ${i + 1}: invalid OHLCV values (NaN, non-positive price, negative volume, or high < low)`
        );
      }

      let quoteVolume = volume * close;
      if (qvCol !== -1 && cols[qvCol] !== undefined && cols[qvCol] !== '') {
        const parsedQv = Number(cols[qvCol]);
        if (!Number.isFinite(parsedQv) || parsedQv < 0) {
          throw new Error(`Row ${i + 1}: invalid quote_volume "${cols[qvCol]}"`);
        }
        quoteVolume = parsedQv;
      }

      if (fundingCol !== -1 && cols[fundingCol] !== undefined && cols[fundingCol] !== '') {
        const parsedFunding = Number(cols[fundingCol]);
        if (!Number.isFinite(parsedFunding)) {
          throw new Error(`Row ${i + 1}: invalid funding_rate "${cols[fundingCol]}"`);
        }
        fundingRates.push({
          symbol: params.symbol,
          fundingTime: openTime,
          fundingRate: parsedFunding,
        });
      }

      if (openTime < minOpenTime) minOpenTime = openTime;
      if (openTime > maxOpenTime) maxOpenTime = openTime;

      candles.push({
        symbol: params.symbol,
        timeframe: params.timeframe,
        openTime,
        closeTime: openTime + tfMs - 1,
        open,
        high,
        low,
        close,
        volume,
        confirmed: true,
        quoteVolume,
        source: 'CSV_IMPORT',
      });
    }

    if (params.fundingCsvText && params.fundingCsvText.trim().length > 0) {
      const extraFunding = parseFundingCsvText(params.symbol, params.fundingCsvText);
      fundingRates.push(...extraFunding);
    }

    this.repo.upsertCandles(candles);
    if (fundingRates.length > 0) {
      this.repo.upsertFundingRates(fundingRates);
    }

    const effectiveStatus: LabSymbolStatus = params.status ?? 'IMPORTED';
    const effectiveListingTime =
      params.listingTime !== undefined
        ? params.listingTime
        : Number.isFinite(minOpenTime)
          ? minOpenTime
          : null;

    this.repo.upsertSymbolMetadataBatch([
      {
        symbol: params.symbol,
        listingTime: effectiveListingTime,
        status: effectiveStatus,
        source: 'CSV_IMPORT',
        updatedAt: Date.now(),
      },
    ]);

    return {
      symbol: params.symbol,
      timeframe: params.timeframe,
      importedBars: candles.length,
      importedFundingRates: fundingRates.length,
      minOpenTime: Number.isFinite(minOpenTime) ? minOpenTime : null,
      maxOpenTime: Number.isFinite(maxOpenTime) ? maxOpenTime : null,
      status: effectiveStatus,
      listingTime: effectiveListingTime,
    };
  }

  public importBulkToLab(input: LabBulkImportInput): BulkImportResult {
    const results: BulkImportFileOutcome[] = [];
    let importedCount = 0;
    let failedCount = 0;
    let totalBarsImported = 0;
    let totalFundingImported = 0;

    for (const file of input.files) {
      const safeFilename = sanitizeImportFilename(file.filename);
      const resolvedSymbol = file.symbol ?? inferSymbolFromFilename(safeFilename);
      if (!resolvedSymbol) {
        failedCount += 1;
        results.push({
          filename: safeFilename,
          symbol: null,
          ok: false,
          importedBars: 0,
          importedFundingRates: 0,
          error: `Could not infer a valid *USDT symbol from "${safeFilename}"`,
        });
        continue;
      }

      const inferredDelisted = /delist|closed|inactive/i.test(safeFilename);
      const effectiveStatus: LabSymbolStatus =
        file.status ?? (inferredDelisted ? 'DELISTED' : input.defaultStatus);

      try {
        const res = this.importCsvToLab({
          symbol: resolvedSymbol,
          timeframe: file.timeframe ?? input.defaultTimeframe,
          csvText: file.csvText,
          fundingCsvText: file.fundingCsvText,
          status: effectiveStatus,
          listingTime: file.listingTime,
        });
        importedCount += 1;
        totalBarsImported += res.importedBars;
        totalFundingImported += res.importedFundingRates;
        results.push({
          filename: safeFilename,
          symbol: resolvedSymbol,
          ok: true,
          importedBars: res.importedBars,
          importedFundingRates: res.importedFundingRates,
          status: res.status,
        });
      } catch (err) {
        failedCount += 1;
        results.push({
          filename: safeFilename,
          symbol: resolvedSymbol,
          ok: false,
          importedBars: 0,
          importedFundingRates: 0,
          error: err instanceof Error ? err.message : 'Bulk CSV import failed',
        });
      }
    }

    return {
      importedCount,
      failedCount,
      totalBarsImported,
      totalFundingImported,
      results,
    };
  }
}
