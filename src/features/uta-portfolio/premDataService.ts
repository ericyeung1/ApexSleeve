import type { BybitV5Client } from '../market-data/bybitClient';
import type { Prem4hBar, UtaPortfolioRepository } from './utaPortfolioRepo';

export const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;

export interface CausalPremStat {
  openTime: number;
  close: number | null;
  low: number | null;
  premAvg6: number | null;
  premLowMin3: number | null;
  premZ540: number | null;
  premZ540Min3: number | null;
}

interface BybitPremiumKlineResponse {
  retCode: number;
  retMsg: string;
  result?: {
    symbol?: string;
    category?: string;
    list?: string[][];
  };
}

/**
 * Aligns a timestamp down to its exact 4H UTC candle open boundary
 * (00:00, 04:00, 08:00, 12:00, 16:00, 20:00 UTC).
 */
export function alignTo4hUtcOpen(timestampMs: number): number {
  return Math.floor(timestampMs / FOUR_HOURS_MS) * FOUR_HOURS_MS;
}

/**
 * Aligns fetched 4H premium bars onto a reference array of 4H UTC open timestamps.
 * Only bars strictly matching the UTC 4H boundary are mapped (no forward-fill of future bars).
 */
export function alignPrem4hSeries(
  referenceOpenTimes: readonly number[],
  premBars: readonly Prem4hBar[]
): Array<Prem4hBar | null> {
  const byOpen = new Map<number, Prem4hBar>();
  for (const bar of premBars) {
    const aligned = alignTo4hUtcOpen(bar.openTime);
    if (aligned === bar.openTime) {
      byOpen.set(bar.openTime, bar);
    }
  }
  return referenceOpenTimes.map((t) => byOpen.get(alignTo4hUtcOpen(t)) ?? null);
}

/**
 * Computes strictly causal premium index features over aligned 4H bars:
 * - premAvg6: 6-bar rolling mean of premium close [i-5 .. i]
 * - premLowMin3: 3-bar rolling min of premium low [i-2 .. i] (for any(prem_low <= -0.15%, 3))
 * - premZ540: rolling z-score of premium close over `zLookback` bars [i-zLookback+1 .. i]
 * - premZ540Min3: 3-bar rolling min of premZ540 [i-2 .. i] (for any(prem_z540 <= -2.5, 3))
 */
export function computeCausalPremStats(
  alignedBars: readonly (Prem4hBar | null)[],
  referenceOpenTimes: readonly number[],
  zLookback: number = 540
): CausalPremStat[] {
  const n = referenceOpenTimes.length;
  const out: CausalPremStat[] = new Array(n);
  const zSeries: Array<number | null> = new Array(n).fill(null);

  for (let i = 0; i < n; i += 1) {
    const bar = alignedBars[i] ?? null;
    const close = bar && Number.isFinite(bar.close) ? bar.close : null;
    const low = bar && Number.isFinite(bar.low) ? bar.low : null;

    // 6-bar causal mean of close
    let premAvg6: number | null = null;
    if (i >= 5) {
      let sum = 0;
      let valid = 0;
      for (let j = i - 5; j <= i; j += 1) {
        const b = alignedBars[j];
        if (b && Number.isFinite(b.close)) {
          sum += b.close;
          valid += 1;
        }
      }
      if (valid >= 5) {
        premAvg6 = sum / valid;
      }
    }

    // 3-bar causal min of low
    let premLowMin3: number | null = null;
    {
      const start = Math.max(0, i - 2);
      let minLow = Infinity;
      for (let j = start; j <= i; j += 1) {
        const b = alignedBars[j];
        if (b && Number.isFinite(b.low) && b.low < minLow) {
          minLow = b.low;
        }
      }
      if (Number.isFinite(minLow)) {
        premLowMin3 = minLow;
      }
    }

    // Causal rolling z-score over `zLookback` bars (allows >= 95% gap tolerance, ddof=1)
    let premZ540: number | null = null;
    if (close !== null && i + 1 >= zLookback) {
      let sum = 0;
      let valid = 0;
      const start = i - zLookback + 1;
      for (let j = start; j <= i; j += 1) {
        const b = alignedBars[j];
        if (b && Number.isFinite(b.close)) {
          sum += b.close;
          valid += 1;
        }
      }
      const minRequired = Math.max(2, Math.floor(zLookback * 0.95));
      if (valid >= minRequired) {
        const mean = sum / valid;
        let sqDiff = 0;
        for (let j = start; j <= i; j += 1) {
          const b = alignedBars[j];
          if (b && Number.isFinite(b.close)) {
            const d = b.close - mean;
            sqDiff += d * d;
          }
        }
        const std = Math.sqrt(sqDiff / (valid - 1));
        premZ540 = std > 1e-9 ? (close - mean) / std : 0;
      }
    }
    zSeries[i] = premZ540;

    // 3-bar causal min of premZ540
    let premZ540Min3: number | null = null;
    {
      const start = Math.max(0, i - 2);
      let minZ = Infinity;
      for (let j = start; j <= i; j += 1) {
        const z = zSeries[j];
        if (z !== null && Number.isFinite(z) && z < minZ) {
          minZ = z;
        }
      }
      if (Number.isFinite(minZ)) {
        premZ540Min3 = minZ;
      }
    }

    out[i] = {
      openTime: referenceOpenTimes[i],
      close,
      low,
      premAvg6,
      premLowMin3,
      premZ540,
      premZ540Min3,
    };
  }

  return out;
}

/**
 * Lazy Bybit V5 4H Premium Index (`prem_4h`) service.
 * NEVER runs automatically on startup; only fetches when the UTA 7-Engine
 * portfolio is explicitly active or invoked by a UTA Lab backtest run.
 */
export class PremDataService {
  private lastFetchAt = 0;
  private inFlightCount = 0;
  private readonly minRequestIntervalMs = 120;

  constructor(
    private readonly repo: UtaPortfolioRepository,
    private readonly publicBybitClient: Pick<BybitV5Client, 'getPublicRestBaseUrl'>,
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  public getIsIdle(): boolean {
    return this.inFlightCount === 0;
  }

  public getCacheStats(): { symbols: number; bars: number } {
    return this.repo.getPremCacheStats();
  }

  public getCachedPrem4h(symbol: string, limit: number = 700): Prem4hBar[] {
    return this.repo.getPrem4hBars(symbol.toUpperCase(), limit);
  }

  private async paceRateLimit(): Promise<void> {
    const now = Date.now();
    const scheduledAt = Math.max(now, this.lastFetchAt + this.minRequestIntervalMs);
    const waitMs = scheduledAt - now;
    // Advance lastFetchAt BEFORE awaiting so concurrent callers reserve distinct slots
    this.lastFetchAt = scheduledAt;
    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }

  /**
   * Fetches confirmed closed 4H premium index bars from Bybit V5
   * `/v5/market/premium-index-price-kline` with exponential backoff and backward
   * cursor pagination (up to 6,000 bars), storing them strictly in `uta_portfolio_prem_cache`.
   */
  public async fetchPrem4hForSymbol(
    symbol: string,
    opts?: { limit?: number; endTimeMs?: number; maxRetries?: number }
  ): Promise<Prem4hBar[]> {
    const cleanSymbol = symbol.trim().toUpperCase();
    const targetBars = Math.max(1, Math.min(6000, opts?.limit ?? 600));
    const maxRetries = opts?.maxRetries ?? 3;
    const baseUrl = this.publicBybitClient.getPublicRestBaseUrl();
    const currentOpen = alignTo4hUtcOpen(Date.now());
    const maxPages = Math.min(6, Math.ceil(targetBars / 950) + (targetBars > 1000 ? 1 : 0));

    this.inFlightCount += 1;
    try {
      const byOpen = new Map<number, Prem4hBar>();
      let endCursorMs: number | undefined =
        opts?.endTimeMs && Number.isFinite(opts.endTimeMs)
          ? Math.floor(opts.endTimeMs)
          : currentOpen - 1;

      for (let page = 0; page < maxPages && byOpen.size < targetBars; page += 1) {
        const pageLimit = Math.min(1000, Math.max(1, targetBars - byOpen.size + (page > 0 ? 5 : 0)));
        let attempt = 0;
        let delayMs = 300;
        let rawList: string[][] = [];

        while (true) {
          try {
            await this.paceRateLimit();
            const params = new URLSearchParams({
              category: 'linear',
              symbol: cleanSymbol,
              interval: '240',
              limit: String(pageLimit),
            });
            if (endCursorMs !== undefined && endCursorMs > 0) {
              params.set('end', String(endCursorMs));
            }

            const url = `${baseUrl}/v5/market/premium-index-price-kline?${params.toString()}`;
            const res = await this.fetchImpl(url, {
              method: 'GET',
              headers: { Accept: 'application/json' },
              signal: AbortSignal.timeout(7000),
            });

            if (!res.ok) {
              const err = new Error(`Bybit premium kline HTTP ${res.status}`);
              if (res.status === 400 || res.status === 404) {
                throw Object.assign(err, { nonRetryable: true });
              }
              throw err;
            }
            const body = (await res.json()) as BybitPremiumKlineResponse;
            if (body.retCode !== 0) {
              const err = new Error(`Bybit premium kline error ${body.retCode}: ${body.retMsg}`);
              if (body.retCode === 10001) {
                throw Object.assign(err, { nonRetryable: true });
              }
              throw err;
            }
            rawList = body.result?.list ?? [];
            break;
          } catch (err) {
            const nonRetryable =
              err instanceof Error && (err as { nonRetryable?: boolean }).nonRetryable === true;
            attempt += 1;
            if (nonRetryable || attempt >= maxRetries) {
              if (page >= 1) {
                this.repo.appendLog(
                  'ERROR',
                  'PremData',
                  `Prem4h pagination failed on page ${page + 1} for ${cleanSymbol} (${byOpen.size} partial bars discarded): ${err instanceof Error ? err.message : String(err)}`
                );
              }
              throw err;
            }
            await new Promise((resolve) => setTimeout(resolve, delayMs));
            delayMs *= 2;
          }
        }

        if (rawList.length === 0) break;

        let oldestInPage = Infinity;
        let added = 0;
        for (const row of rawList) {
          if (!Array.isArray(row) || row.length < 5) continue;
          const openTime = Number(row[0]);
          const open = Number(row[1]);
          const high = Number(row[2]);
          const low = Number(row[3]);
          const close = Number(row[4]);
          if (
            !Number.isFinite(openTime) ||
            !Number.isFinite(open) ||
            !Number.isFinite(high) ||
            !Number.isFinite(low) ||
            !Number.isFinite(close)
          ) {
            continue;
          }
          if (openTime < oldestInPage) oldestInPage = openTime;
          // Enforce exact 4H UTC boundary and strictly confirmed (closed) bars
          if (openTime % FOUR_HOURS_MS !== 0 || openTime >= currentOpen) {
            continue;
          }
          if (!byOpen.has(openTime)) {
            byOpen.set(openTime, {
              symbol: cleanSymbol,
              openTime,
              closeTime: openTime + FOUR_HOURS_MS - 1,
              open,
              high,
              low,
              close,
            });
            added += 1;
          }
        }

        if (!Number.isFinite(oldestInPage) || added === 0) break;
        endCursorMs = oldestInPage - 1;
      }

      const parsed = Array.from(byOpen.values()).sort((a, b) => a.openTime - b.openTime);
      if (parsed.length > 0) {
        this.repo.upsertPrem4hBars(parsed);
      }
      return parsed;
    } finally {
      this.inFlightCount = Math.max(0, this.inFlightCount - 1);
    }
  }

  public async fetchPrem4hBatch(
    symbols: readonly string[],
    opts?: { limit?: number }
  ): Promise<Map<string, Prem4hBar[]>> {
    const out = new Map<string, Prem4hBar[]>();
    for (const sym of symbols) {
      try {
        const bars = await this.fetchPrem4hForSymbol(sym, opts);
        out.set(sym.toUpperCase(), bars);
      } catch {
        // Fallback to cached bars if network fetch fails for a symbol
        out.set(sym.toUpperCase(), this.getCachedPrem4h(sym, opts?.limit ?? 700));
      }
    }
    return out;
  }
}
