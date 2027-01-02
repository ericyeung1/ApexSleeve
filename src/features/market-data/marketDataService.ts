import {
  DEFAULT_TRADING_SYMBOLS,
  SUPPORTED_TRADING_SYMBOLS,
  type Candle,
  type InstrumentInfo,
  type MarketFeedPreference,
  type OrderbookQuote,
  type TickerPrice,
  type Timeframe,
  type TradingMode,
  type TradingSymbol,
  type WsHealth,
} from '../../../shared/schemas/trading';
import type { StrategyRankBy } from '../../../shared/schemas/strategySpec';
import { createSeededRng } from '../../../shared/utils/math';
import { timeframeToMs } from '../../../shared/utils/timeframes';
export { timeframeToMs };
import {
  BybitV5Client,
  type BybitFundingHistoryPoint,
  type BybitOrderbookL1Event,
} from './bybitClient';
import { DEFAULT_BYBIT_INSTRUMENTS, MarketDataRepository } from './marketDataRepository';
import {
  isBybitGeoBlockedError,
  OkxPublicFallbackClient,
} from './okxPublicFallback';

export const TRACKED_SYMBOLS: readonly TradingSymbol[] = DEFAULT_TRADING_SYMBOLS;

export interface SymbolFundingSnapshot {
  symbol: TradingSymbol;
  latestRate: number;
  fundingIntervalHour: number;
  sumFunding24h: number;
  history: BybitFundingHistoryPoint[];
  updatedAt: number;
}

export interface DynamicScanCandidate {
  symbol: TradingSymbol;
  lastPrice: number;
  ret24h: number;
  price24hPct: number;
  turnover24h: number;
  spreadBps: number;
  listingAgeDays: number;
  fundingRate: number;
  fundingIntervalHour: number;
  instrument: InstrumentInfo;
}

const BASE_FALLBACK_PRICES: Record<string, { price: number; vol: number; change24h: number }> = {
  BTCUSDT: { price: 94250, vol: 0.0115, change24h: 1.42 },
  ETHUSDT: { price: 3340, vol: 0.0145, change24h: 2.18 },
  SOLUSDT: { price: 214.5, vol: 0.021, change24h: 3.64 },
  DOGEUSDT: { price: 0.362, vol: 0.026, change24h: -0.84 },
  XRPUSDT: { price: 2.38, vol: 0.024, change24h: 2.95 },
  BNBUSDT: { price: 692.5, vol: 0.0135, change24h: 0.88 },
  AVAXUSDT: { price: 41.2, vol: 0.023, change24h: 1.76 },
  LINKUSDT: { price: 24.6, vol: 0.022, change24h: 3.12 },
  ADAUSDT: { price: 0.96, vol: 0.025, change24h: -0.62 },
  SUIUSDT: { price: 4.18, vol: 0.028, change24h: 4.35 },
  ARBUSDT: { price: 0.89, vol: 0.024, change24h: -1.14 },
  OPUSDT: { price: 2.14, vol: 0.023, change24h: 1.28 },
};

function getFallbackPriceConfig(symbol: TradingSymbol): { price: number; vol: number; change24h: number } {
  const known = BASE_FALLBACK_PRICES[symbol];
  if (known) return known;
  const hash = symbol.split('').reduce((acc, ch) => acc * 31 + ch.charCodeAt(0), 11);
  const price = Number((0.5 + (Math.abs(hash) % 4500) / 100).toFixed(4));
  const change24h = Number((((Math.abs(hash) % 1600) - 800) / 100).toFixed(2));
  return { price, vol: 0.025, change24h };
}


function timeframeSeedOffset(timeframe: Timeframe): number {
  switch (timeframe) {
    case '1H':
      return 5;
    case '2H':
      return 9;
    case '4H':
      return 13;
    case '12H':
      return 77;
    case '1D':
      return 131;
  }
}

function generateDeterministicCandles(
  symbol: TradingSymbol,
  timeframe: Timeframe,
  count: number,
  nowMs: number
): Candle[] {
  const intervalMs = timeframeToMs(timeframe);
  const currentBucketOpen = Math.floor(nowMs / intervalMs) * intervalMs;
  const seedBase =
    symbol.split('').reduce((acc, ch) => acc * 31 + ch.charCodeAt(0), 17) +
    timeframeSeedOffset(timeframe);
  const rand = createSeededRng(seedBase);
  const cfg = getFallbackPriceConfig(symbol);

  // Build trend waves + pullbacks so both Keltner breakouts and Supertrend regimes appear cleanly
  const prices: number[] = new Array(count);
  let p = cfg.price * 0.72;
  for (let i = 0; i < count; i += 1) {
    const phase = i / count;
    const macroWave =
      Math.sin(phase * Math.PI * 3.4) * 0.0045 +
      Math.cos(phase * Math.PI * 7.2) * 0.0028 +
      0.0012;
    const noise = (rand() - 0.49) * cfg.vol * 1.45;
    p = Math.max(cfg.price * 0.25, p * (1 + macroWave + noise));
    prices[i] = p;
  }

  // Scale series so final closed bar lands near current market anchor
  const scale = cfg.price / prices[count - 1];
  const candles: Candle[] = [];

  for (let i = 0; i < count; i += 1) {
    const barsBack = count - 1 - i;
    const openTime = currentBucketOpen - barsBack * intervalMs;
    const closeTime = openTime + intervalMs - 1;
    const close = Number((prices[i] * scale).toPrecision(6));
    const open = i === 0 ? close * 0.996 : Number((prices[i - 1] * scale).toPrecision(6));
    const wickUp = Math.abs(rand() * cfg.vol * 0.9) * Math.max(open, close);
    const wickDown = Math.abs(rand() * cfg.vol * 0.9) * Math.min(open, close);
    const high = Number((Math.max(open, close) + wickUp).toPrecision(6));
    const low = Number(Math.max(0.00001, Math.min(open, close) - wickDown).toPrecision(6));
    const volume = Math.round((1500 + rand() * 8500) * (cfg.price > 1000 ? 1 : 250));

    candles.push({
      symbol,
      timeframe,
      openTime,
      closeTime,
      open,
      high,
      low,
      close,
      volume,
      confirmed: barsBack > 0,
    });
  }

  return candles;
}

function buildOrderbookQuote(params: {
  symbol: TradingSymbol;
  bidPrice: number;
  bidSize: number;
  askPrice: number;
  askSize: number;
  updatedAt: number;
}): OrderbookQuote {
  const bidPrice = params.bidPrice;
  const askPrice = Math.max(bidPrice, params.askPrice);
  const midPrice = Number(((bidPrice + askPrice) / 2).toPrecision(7));
  const spreadBps =
    midPrice > 0 ? Number((((askPrice - bidPrice) / midPrice) * 10_000).toFixed(2)) : 0;
  const totalSize = params.bidSize + params.askSize;
  const imbalance =
    totalSize > 0
      ? Number(((params.bidSize - params.askSize) / totalSize).toFixed(3))
      : 0;
  return {
    symbol: params.symbol,
    bidPrice,
    bidSize: Number(params.bidSize.toFixed(4)),
    askPrice,
    askSize: Number(params.askSize.toFixed(4)),
    midPrice,
    spreadBps: Math.max(0, spreadBps),
    imbalance: Math.max(-1, Math.min(1, imbalance)),
    updatedAt: params.updatedAt,
  };
}

function buildSyntheticQuote(
  symbol: TradingSymbol,
  price: number,
  tickSize: number,
  now: number,
  imbalanceHint: number = 0
): OrderbookQuote {
  const halfSpread = Math.max(tickSize, price * (symbol === 'BTCUSDT' ? 0.00004 : symbol === 'ETHUSDT' ? 0.00006 : 0.00012));
  const decimals = tickSize < 0.001 ? 5 : tickSize < 0.1 ? 2 : 1;
  const bidPrice = Number(Math.max(tickSize, price - halfSpread).toFixed(decimals));
  const askPrice = Number(Math.max(bidPrice + tickSize, price + halfSpread).toFixed(decimals));
  const baseQty = symbol === 'BTCUSDT' ? 4.2 : symbol === 'ETHUSDT' ? 48 : symbol === 'SOLUSDT' ? 420 : 185000;
  const skew = Math.max(-0.55, Math.min(0.55, imbalanceHint));
  const bidSize = Math.max(0.1, baseQty * (1 + skew));
  const askSize = Math.max(0.1, baseQty * (1 - skew));
  return buildOrderbookQuote({
    symbol,
    bidPrice,
    bidSize,
    askPrice,
    askSize,
    updatedAt: now,
  });
}

export interface MarketDataListeners {
  onPriceTick: (symbol: TradingSymbol, price: number) => void;
  onCandleClosed: (candle: Candle) => void;
  onLog: (level: 'INFO' | 'WARN' | 'ERROR', component: string, message: string) => void;
}

export function resolveFeedSourceForMode(
  mode: TradingMode
): 'BYBIT_LIVE' | 'BYBIT_TESTNET' | 'BYBIT_DEMO' {
  if (mode === 'DEMO') return 'BYBIT_DEMO';
  if (mode === 'TESTNET') return 'BYBIT_TESTNET';
  return 'BYBIT_LIVE';
}

export class MarketDataService {
  private readonly tickers: Record<TradingSymbol, TickerPrice>;
  private readonly orderbooks: Record<TradingSymbol, OrderbookQuote>;
  private readonly lastLiveOrderbookAt = new Map<TradingSymbol, number>();
  private readonly fundingSnapshots = new Map<TradingSymbol, SymbolFundingSnapshot>();
  private readonly wsHealth: WsHealth;
  private fallbackTimer: NodeJS.Timeout | null = null;
  private okxPollTimer: NodeJS.Timeout | null = null;
  private okxPollInFlight = false;
  private okxPromotionInFlight = false;
  private currentMode: TradingMode;
  private preferredFeed: MarketFeedPreference;
  private readonly lastClosedOpenTime = new Map<string, number>();
  private readonly hydratedRealCandleKeys = new Set<string>();
  private readonly deliveryTimeBySymbol = new Map<TradingSymbol, number>();

  private readonly activeSymbols = new Set<TradingSymbol>(DEFAULT_TRADING_SYMBOLS);
  private readonly activeTimeframes = new Set<Timeframe>(['4H', '1D']);

  constructor(
    private readonly repo: MarketDataRepository,
    private readonly bybit: BybitV5Client,
    private readonly listeners: MarketDataListeners,
    initialMode: TradingMode,
    private readonly okxFallback: OkxPublicFallbackClient = new OkxPublicFallbackClient()
  ) {
    this.currentMode = initialMode;
    this.preferredFeed = this.repo.getPreferredMarketFeed();
    const now = Date.now();
    this.tickers = {} as Record<TradingSymbol, TickerPrice>;
    this.orderbooks = {} as Record<TradingSymbol, OrderbookQuote>;
    for (const sym of SUPPORTED_TRADING_SYMBOLS) {
      const cfg = BASE_FALLBACK_PRICES[sym];
      this.tickers[sym] = {
        symbol: sym,
        price: cfg.price,
        change24hPct: cfg.change24h,
        updatedAt: now,
      };
      this.orderbooks[sym] = buildSyntheticQuote(
        sym,
        cfg.price,
        DEFAULT_BYBIT_INSTRUMENTS[sym].tickSize,
        now,
        cfg.change24h >= 0 ? 0.1 : -0.08
      );
    }

    this.wsHealth = {
      publicWsConnected: false,
      privateWsConnected: false,
      privateWsAuthenticated: false,
      preferredFeed: this.preferredFeed,
      feedSource:
        this.preferredFeed === 'OKX'
          ? 'OKX_PUBLIC_FALLBACK'
          : resolveFeedSourceForMode(initialMode),
      lastTickAt: null,
      lastPrivateEventAt: null,
      clockSkewMs: 0,
      reconnectCount: 0,
      privateReconnectCount: 0,
      latencyMs: 0,
    };
  }

  public getPreferredFeed(): MarketFeedPreference {
    return this.preferredFeed;
  }

  public async setPreferredFeed(preferredFeed: MarketFeedPreference): Promise<WsHealth> {
    this.preferredFeed = preferredFeed;
    this.wsHealth.preferredFeed = preferredFeed;
    this.repo.setPreferredMarketFeed(preferredFeed);
    await this.bootstrap(this.currentMode);
    return this.getWsHealth();
  }

  public getTickers(): Record<TradingSymbol, TickerPrice> {
    return { ...this.tickers };
  }

  public getOrderbooks(): Record<TradingSymbol, OrderbookQuote> {
    return { ...this.orderbooks };
  }

  public getOrderbook(symbol: TradingSymbol): OrderbookQuote {
    const existing = this.orderbooks[symbol];
    if (existing) return existing;
    const price = this.getPrice(symbol);
    const inst = this.repo.getInstrument(symbol);
    const quote = buildSyntheticQuote(symbol, price, inst.tickSize, Date.now(), 0);
    this.orderbooks[symbol] = quote;
    return quote;
  }

  public getPrice(symbol: TradingSymbol): number {
    const existing = this.tickers[symbol];
    if (existing) return existing.price;
    const cfg = getFallbackPriceConfig(symbol);
    this.tickers[symbol] = {
      symbol,
      price: cfg.price,
      change24hPct: cfg.change24h,
      updatedAt: Date.now(),
    };
    return cfg.price;
  }

  public getFundingSnapshot(symbol: TradingSymbol): SymbolFundingSnapshot | null {
    return this.fundingSnapshots.get(symbol) ?? null;
  }

  public getFundingHistory(symbol: TradingSymbol): BybitFundingHistoryPoint[] {
    return this.fundingSnapshots.get(symbol)?.history ?? [];
  }

  public getTrailing24hFundingSum(symbol: TradingSymbol): number | null {
    const snap = this.fundingSnapshots.get(symbol);
    return snap ? snap.sumFunding24h : null;
  }

  public updateFundingFromTicker(
    symbol: TradingSymbol,
    fundingRate?: number,
    fundingIntervalHour?: number
  ): void {
    if (fundingRate === undefined || !Number.isFinite(fundingRate)) return;
    const prev = this.fundingSnapshots.get(symbol);
    const interval = fundingIntervalHour ?? prev?.fundingIntervalHour ?? 8;
    const settlementsPer24h = Math.max(1, Math.round(24 / Math.max(1, interval)));
    const sumFunding24h =
      prev && prev.history.length > 0
        ? prev.sumFunding24h
        : fundingRate * settlementsPer24h;
    this.fundingSnapshots.set(symbol, {
      symbol,
      latestRate: fundingRate,
      fundingIntervalHour: interval,
      sumFunding24h,
      history: prev?.history ?? [],
      updatedAt: Date.now(),
    });
  }

  public async refreshFundingSnapshot(
    symbol: TradingSymbol,
    knownIntervalHour?: number
  ): Promise<SymbolFundingSnapshot | null> {
    try {
      const history = this.isUsingOkxFallback()
        ? await this.okxFallback.fetchFundingHistory(symbol, 30)
        : await this.bybit.fetchFundingHistory(symbol, 30);
      const now = Date.now();
      const cutoff24h = now - 24 * 3600 * 1000;
      const recent24h = history.filter((p) => p.fundingTime > cutoff24h && p.fundingTime <= now);
      let inferredInterval = knownIntervalHour ?? this.fundingSnapshots.get(symbol)?.fundingIntervalHour ?? 8;
      if (!knownIntervalHour && history.length >= 2) {
        const dtHours =
          (history[history.length - 1].fundingTime - history[history.length - 2].fundingTime) /
          (3600 * 1000);
        if (dtHours > 0.5 && dtHours <= 1.5) inferredInterval = 1;
        else if (dtHours > 1.5 && dtHours <= 5) inferredInterval = 4;
        else if (dtHours > 5) inferredInterval = 8;
      }
      const latestRate = history.at(-1)?.fundingRate ?? this.fundingSnapshots.get(symbol)?.latestRate ?? 0;
      const settlementsPer24h = Math.max(1, Math.round(24 / Math.max(1, inferredInterval)));
      const sumFunding24h =
        recent24h.length > 0
          ? recent24h.reduce((acc, p) => acc + p.fundingRate, 0)
          : latestRate * settlementsPer24h;
      const snap: SymbolFundingSnapshot = {
        symbol,
        latestRate,
        fundingIntervalHour: inferredInterval,
        sumFunding24h,
        history,
        updatedAt: now,
      };
      this.fundingSnapshots.set(symbol, snap);
      return snap;
    } catch {
      return this.fundingSnapshots.get(symbol) ?? null;
    }
  }

  public async refreshFundingSnapshotsBatch(
    symbols: readonly TradingSymbol[],
    knownIntervalBySymbol?: ReadonlyMap<TradingSymbol, number>,
    concurrency: number = 6
  ): Promise<Map<TradingSymbol, SymbolFundingSnapshot>> {
    const unique = Array.from(new Set(symbols));
    const results = new Map<TradingSymbol, SymbolFundingSnapshot>();
    const step = Math.max(1, Math.floor(concurrency));
    for (let i = 0; i < unique.length; i += step) {
      const chunk = unique.slice(i, i + step);
      const batch = await Promise.all(
        chunk.map(async (sym) => {
          const snap = await this.refreshFundingSnapshot(sym, knownIntervalBySymbol?.get(sym));
          return { sym, snap };
        })
      );
      for (const { sym, snap } of batch) {
        if (snap) results.set(sym, snap);
      }
    }
    return results;
  }

  public async fetchFundingHistoryRange(
    symbol: TradingSymbol,
    startTime: number,
    endTime: number,
    limit: number = 200
  ): Promise<BybitFundingHistoryPoint[]> {
    try {
      const points = await this.bybit.fetchFundingHistory(symbol, limit, startTime, endTime);
      if (points.length > 0) {
        const existing = this.fundingSnapshots.get(symbol);
        const byTime = new Map<number, BybitFundingHistoryPoint>();
        for (const p of existing?.history ?? []) byTime.set(p.fundingTime, p);
        for (const p of points) byTime.set(p.fundingTime, p);
        const merged = Array.from(byTime.values()).sort((a, b) => a.fundingTime - b.fundingTime);
        const now = Date.now();
        const cutoff24h = now - 24 * 3600 * 1000;
        const recent24h = merged.filter((p) => p.fundingTime > cutoff24h && p.fundingTime <= now);
        const interval = existing?.fundingIntervalHour ?? 8;
        const latestRate = merged.at(-1)?.fundingRate ?? existing?.latestRate ?? 0;
        const sumFunding24h =
          recent24h.length > 0
            ? recent24h.reduce((acc, p) => acc + p.fundingRate, 0)
            : (existing?.sumFunding24h ?? latestRate * Math.max(1, Math.round(24 / Math.max(1, interval))));
        this.fundingSnapshots.set(symbol, {
          symbol,
          latestRate,
          fundingIntervalHour: interval,
          sumFunding24h,
          history: merged.slice(-200),
          updatedAt: now,
        });
      }
      return points;
    } catch {
      const existing = this.fundingSnapshots.get(symbol)?.history ?? [];
      return existing.filter((p) => p.fundingTime > startTime && p.fundingTime <= endTime);
    }
  }

  /**
   * Exchange-wide linear perpetual scanner for DYNAMIC_TOP_N strategies (e.g. IDLS-v2).
   * Queries Bybit v5 instruments-info + tickers, filters by listing age, 24h quote turnover,
   * and top-of-book spread bps, caches instrument metadata in SQLite, and ranks candidates.
   */
  public async scanDynamicUniverse(opts: {
    topN?: number;
    minListingAgeDays?: number;
    minDailyQuoteVolumeUsdt?: number;
    maxSpreadBps?: number;
    excludeTradFi?: boolean;
    rankBy?: StrategyRankBy;
  } = {}): Promise<DynamicScanCandidate[]> {
    const topN = Math.max(1, Math.min(200, opts.topN ?? 10));
    const minListingAgeDays = opts.minListingAgeDays ?? 5;
    const minQuoteVol = opts.minDailyQuoteVolumeUsdt ?? 10_000_000;
    const maxSpreadBps = opts.maxSpreadBps ?? 10;
    const excludeTradFi = opts.excludeTradFi !== false;
    const rankBy = opts.rankBy ?? 'LOSER_RET_24H';
    const now = Date.now();

    try {
      const [instruments, tickers] = this.isUsingOkxFallback()
        ? await Promise.all([
            this.okxFallback.fetchAllLinearInstruments({ excludeTradFi }),
            this.okxFallback.fetchAllLinearTickers(),
          ])
        : await Promise.all([
            this.bybit.fetchAllLinearInstruments({ excludeTradFi }),
            this.bybit.fetchAllLinearTickers(),
          ]);

      const instBySymbol = new Map(instruments.map((inst) => [inst.symbol, inst]));
      const candidates: DynamicScanCandidate[] = [];

      for (const ticker of tickers) {
        const inst = instBySymbol.get(ticker.symbol);
        if (!inst) continue;
        const listingAgeDays =
          inst.launchTime > 0 ? Math.max(0, (now - inst.launchTime) / (24 * 3600 * 1000)) : 365;
        if (listingAgeDays < minListingAgeDays) continue;
        if (ticker.turnover24h < minQuoteVol) continue;
        if (ticker.spreadBps > maxSpreadBps) continue;

        if (inst.deliveryTime > 0) {
          this.deliveryTimeBySymbol.set(inst.symbol, inst.deliveryTime);
        }
        const fundingIntervalHour = ticker.fundingIntervalHour ?? inst.fundingIntervalHour ?? 8;
        candidates.push({
          symbol: ticker.symbol,
          lastPrice: ticker.lastPrice,
          ret24h: ticker.ret24h,
          price24hPct: ticker.price24hPct,
          turnover24h: ticker.turnover24h,
          spreadBps: ticker.spreadBps,
          listingAgeDays: Number(listingAgeDays.toFixed(1)),
          fundingRate: ticker.fundingRate,
          fundingIntervalHour,
          instrument: {
            symbol: inst.symbol,
            qtyStep: inst.qtyStep,
            minOrderQty: inst.minOrderQty,
            tickSize: inst.tickSize,
            maxLeverage: inst.maxLeverage,
            deliveryTime: inst.deliveryTime > 0 ? inst.deliveryTime : undefined,
          },
        });
      }

      if (rankBy === 'LOSER_RET_24H') {
        candidates.sort((a, b) => a.ret24h - b.ret24h);
      } else if (rankBy === 'MOMENTUM') {
        candidates.sort((a, b) => b.ret24h - a.ret24h);
      } else {
        candidates.sort((a, b) => b.turnover24h - a.turnover24h);
      }

      // Cache instrument metadata & ticker/funding snapshots for top scanned candidates (buffer 3x topN)
      const cacheSlice = candidates.slice(0, Math.min(candidates.length, Math.max(topN * 3, 30)));
      if (cacheSlice.length > 0) {
        this.repo.upsertInstruments(cacheSlice.map((c) => c.instrument));
        for (const c of cacheSlice) {
          this.tickers[c.symbol] = {
            symbol: c.symbol,
            price: c.lastPrice,
            change24hPct: Number(c.price24hPct.toFixed(2)),
            updatedAt: now,
          };
          this.updateFundingFromTicker(c.symbol, c.fundingRate, c.fundingIntervalHour);
        }
      }

      return candidates;
    } catch {
      // Deterministic offline fallback over the 12 tracked pairs
      const fallback: DynamicScanCandidate[] = SUPPORTED_TRADING_SYMBOLS.map((sym) => {
        const ticker = this.tickers[sym] ?? {
          symbol: sym,
          price: getFallbackPriceConfig(sym).price,
          change24hPct: getFallbackPriceConfig(sym).change24h,
          updatedAt: now,
        };
        const ob = this.getOrderbook(sym);
        const inst = this.repo.getInstrument(sym);
        return {
          symbol: sym,
          lastPrice: ticker.price,
          ret24h: ticker.change24hPct / 100,
          price24hPct: ticker.change24hPct,
          turnover24h: 150_000_000,
          spreadBps: ob.spreadBps,
          listingAgeDays: 365,
          fundingRate: this.fundingSnapshots.get(sym)?.latestRate ?? 0.0001,
          fundingIntervalHour: this.fundingSnapshots.get(sym)?.fundingIntervalHour ?? 8,
          instrument: inst,
        };
      });
      if (rankBy === 'LOSER_RET_24H') {
        fallback.sort((a, b) => a.ret24h - b.ret24h);
      } else if (rankBy === 'MOMENTUM') {
        fallback.sort((a, b) => b.ret24h - a.ret24h);
      }
      return fallback;
    }
  }

  public getWsHealth(): WsHealth {
    return { ...this.wsHealth };
  }

  public getInstrument(symbol: TradingSymbol): InstrumentInfo {
    return this.repo.getInstrument(symbol);
  }

  public getAllInstruments(): InstrumentInfo[] {
    return this.repo.getAllInstruments();
  }

  public hasHydratedRealCandles(symbol: TradingSymbol, timeframe: Timeframe): boolean {
    return this.hydratedRealCandleKeys.has(`${symbol}:${timeframe}`);
  }

  public getCandles(symbol: TradingSymbol, timeframe: Timeframe, limit: number = 280): Candle[] {
    let existing = this.repo.getCandles(symbol, timeframe, limit);
    if (existing.length === 0 || (existing.length < 220 && !this.hydratedRealCandleKeys.has(`${symbol}:${timeframe}`))) {
      const generated = generateDeterministicCandles(symbol, timeframe, Math.max(260, limit), Date.now());
      this.repo.upsertCandles(generated);
      existing = this.repo.getCandles(symbol, timeframe, limit);
    }
    return existing;
  }

  public getClosedCandleCount(symbol: TradingSymbol, timeframe: Timeframe, limit: number = 280): number {
    const series = this.repo.getCandles(symbol, timeframe, limit);
    return series.filter((c) => c.confirmed).length;
  }

  public getActiveSymbols(): TradingSymbol[] {
    return Array.from(this.activeSymbols);
  }

  private isUsingOkxFallback(): boolean {
    return this.wsHealth.feedSource === 'OKX_PUBLIC_FALLBACK';
  }

  public syncPublicWsSubscriptions(desiredSymbols: readonly TradingSymbol[]): void {
    if (
      this.wsHealth.feedSource === 'SIMULATED_FALLBACK' ||
      this.wsHealth.feedSource === 'OKX_PUBLIC_FALLBACK'
    ) {
      return;
    }
    const desired = new Set<TradingSymbol>([...TRACKED_SYMBOLS, ...desiredSymbols]);
    this.bybit.subscribePublicSymbols(Array.from(desired));
    const current = this.bybit.getSubscribedPublicSymbols();
    const toRemove = current.filter((sym) => !desired.has(sym));
    if (toRemove.length > 0) {
      this.bybit.unsubscribePublicSymbols(toRemove);
    }
  }

  /**
   * Awaits genuine Bybit REST hydration for the requested timeframe (e.g. '1D' for IDLS-v2),
   * instruments metadata, and L1 orderbook, and subscribes Public WS topics for all symbols.
   */
  public async hydrateSymbolsForTimeframe(
    symbols: readonly TradingSymbol[],
    timeframe: Timeframe,
    minBars: number = 260,
    concurrency: number = 6
  ): Promise<{ hydrated: TradingSymbol[]; failed: TradingSymbol[] }> {
    const unique = Array.from(new Set(symbols));
    const hydrated: TradingSymbol[] = [];
    const failed: TradingSymbol[] = [];
    const now = Date.now();
    const barLimit = Math.max(200, Math.min(300, minBars));

    this.activeTimeframes.add(timeframe);
    if (typeof this.bybit.subscribePublicTimeframe === 'function') {
      this.bybit.subscribePublicTimeframe(timeframe);
    }

    for (const sym of unique) {
      this.activeSymbols.add(sym);
    }

    if (this.wsHealth.feedSource === 'SIMULATED_FALLBACK') {
      for (const sym of unique) {
        const existingTf = this.repo.getCandles(sym, timeframe, barLimit);
        if (existingTf.length < Math.min(220, barLimit)) {
          this.repo.upsertCandles(generateDeterministicCandles(sym, timeframe, Math.max(260, barLimit), now));
        }
        hydrated.push(sym);
      }
      return { hydrated, failed };
    }

    const useOkx = this.isUsingOkxFallback();
    const step = Math.max(1, Math.floor(concurrency));
    for (let i = 0; i < unique.length; i += step) {
      const chunk = unique.slice(i, i + step);
      await Promise.all(
        chunk.map(async (sym) => {
          try {
            const [insts, candlesTf, obL1] = useOkx
              ? await Promise.all([
                  this.okxFallback.fetchInstrumentsInfo([sym]).catch(() => []),
                  this.okxFallback.fetchKlines(sym, timeframe, barLimit),
                  this.okxFallback.fetchOrderbookL1(sym).catch(() => null),
                ])
              : await Promise.all([
                  this.bybit.fetchInstrumentsInfo([sym]).catch(() => []),
                  this.bybit.fetchKlines(sym, timeframe, barLimit),
                  this.bybit.fetchOrderbookL1(sym).catch(() => null),
                ]);
            if (insts.length > 0) this.repo.upsertInstruments(insts);
            if (candlesTf.length > 0) {
              this.repo.upsertCandles(candlesTf);
              this.hydratedRealCandleKeys.add(`${sym}:${timeframe}`);
              const lastConfirmed = candlesTf.filter((c) => c.confirmed).at(-1);
              if (lastConfirmed) {
                const key = `${sym}:${timeframe}`;
                const prev = this.lastClosedOpenTime.get(key) ?? 0;
                if (lastConfirmed.openTime > prev) {
                  this.lastClosedOpenTime.set(key, lastConfirmed.openTime);
                }
              }
              const latest = candlesTf.at(-1);
              if (latest && !this.tickers[sym]) {
                this.tickers[sym] = {
                  symbol: sym,
                  price: latest.close,
                  change24hPct: 0,
                  updatedAt: now,
                };
              }
            }
            if (obL1) this.handleIncomingOrderbook(obL1);
            hydrated.push(sym);
          } catch {
            failed.push(sym);
            const existingTf = this.repo.getCandles(sym, timeframe, barLimit);
            if (existingTf.length === 0) {
              this.repo.upsertCandles(
                generateDeterministicCandles(sym, timeframe, Math.max(260, barLimit), now)
              );
            }
          }
        })
      );
    }

    if (!useOkx) {
      this.bybit.subscribePublicSymbols(unique);
    }
    return { hydrated, failed };
  }

  /**
   * Ensures instruments, 260 closed candles, tickers, and orderbook quotes are loaded
   * for any custom trading pairs added to an account.
   */
  public ensureSymbolsLoaded(
    symbols: readonly TradingSymbol[],
    timeframe: Timeframe = '4H'
  ): void {
    const now = Date.now();
    this.activeTimeframes.add(timeframe);
    if (typeof this.bybit.subscribePublicTimeframe === 'function') {
      this.bybit.subscribePublicTimeframe(timeframe);
    }
    const needsLiveHydration: TradingSymbol[] = [];
    for (const sym of symbols) {
      const wasActive = this.activeSymbols.has(sym);
      if (!wasActive) {
        this.activeSymbols.add(sym);
      }
      if (!wasActive || !this.hydratedRealCandleKeys.has(`${sym}:${timeframe}`)) {
        needsLiveHydration.push(sym);
      }
      const existing4h = this.repo.getCandles(sym, '4H', 260);
      if (existing4h.length < 220 && !this.hydratedRealCandleKeys.has(`${sym}:4H`)) {
        const generated = generateDeterministicCandles(sym, '4H', 260, now);
        this.repo.upsertCandles(generated);
      }
      if (timeframe !== '4H') {
        const existingTf = this.repo.getCandles(sym, timeframe, 280);
        if (existingTf.length < 220 && !this.hydratedRealCandleKeys.has(`${sym}:${timeframe}`)) {
          const generatedTf = generateDeterministicCandles(sym, timeframe, 280, now);
          this.repo.upsertCandles(generatedTf);
        }
      }
      const series = this.repo.getCandles(sym, timeframe, 260);
      const latest = series.at(-1);
      const prevBar = timeframe === '1D' ? series.at(-2) : series.at(-7);
      if (latest && !this.lastLiveOrderbookAt.has(sym) && !this.tickers[sym]) {
        const change24h = prevBar && prevBar.close > 0 ? ((latest.close - prevBar.close) / prevBar.close) * 100 : 0;
        this.tickers[sym] = {
          symbol: sym,
          price: latest.close,
          change24hPct: Number(change24h.toFixed(2)),
          updatedAt: now,
        };
        const inst = this.repo.getInstrument(sym);
        this.orderbooks[sym] = buildSyntheticQuote(
          sym,
          latest.close,
          inst.tickSize,
          now,
          change24h >= 0 ? 0.12 : -0.12
        );
      }
    }

    if (needsLiveHydration.length > 0 && this.wsHealth.feedSource !== 'SIMULATED_FALLBACK') {
      const useOkx = this.isUsingOkxFallback();
      if (!useOkx) {
        this.bybit.subscribePublicSymbols(needsLiveHydration);
      }
      void Promise.all(
        needsLiveHydration.map(async (sym) => {
          try {
            const [insts, candles4h, candlesTf, obL1] = useOkx
              ? await Promise.all([
                  this.okxFallback.fetchInstrumentsInfo([sym]).catch(() => []),
                  this.okxFallback.fetchKlines(sym, '4H', 260),
                  timeframe !== '4H'
                    ? this.okxFallback.fetchKlines(sym, timeframe, 260)
                    : Promise.resolve<Candle[]>([]),
                  this.okxFallback.fetchOrderbookL1(sym).catch(() => null),
                ])
              : await Promise.all([
                  this.bybit.fetchInstrumentsInfo([sym]),
                  this.bybit.fetchKlines(sym, '4H', 260),
                  timeframe !== '4H'
                    ? this.bybit.fetchKlines(sym, timeframe, 260)
                    : Promise.resolve<Candle[]>([]),
                  this.bybit.fetchOrderbookL1(sym).catch(() => null),
                ]);
            if (insts.length > 0) this.repo.upsertInstruments(insts);
            if (candles4h.length > 0) {
              this.repo.upsertCandles(candles4h);
              this.hydratedRealCandleKeys.add(`${sym}:4H`);
            }
            if (candlesTf.length > 0) {
              this.repo.upsertCandles(candlesTf);
              this.hydratedRealCandleKeys.add(`${sym}:${timeframe}`);
            }
            if (obL1) this.handleIncomingOrderbook(obL1);
          } catch {
            // Deterministic fallback candles are already hydrated above
          }
        })
      );
    }
  }

  public updateWsHealth(patch: Partial<WsHealth>): void {
    const wasOkxFallback =
      this.wsHealth.feedSource === 'OKX_PUBLIC_FALLBACK' && this.okxPollTimer !== null;

    // If Bybit Public WS reconnects while running on OKX fallback in AUTO mode, hand back cleanly to Bybit WS
    if (patch.publicWsConnected === true && wasOkxFallback && this.preferredFeed !== 'OKX') {
      this.stopFallbackFeed();
      Object.assign(this.wsHealth, patch, {
        preferredFeed: this.preferredFeed,
        feedSource: resolveFeedSourceForMode(this.currentMode),
        publicWsConnected: true,
      });
      this.listeners.onLog(
        'INFO',
        'MarketData',
        `Bybit Public WS reconnected; switched back from OKX fallback to ${this.wsHealth.feedSource}`
      );
      return;
    }

    Object.assign(this.wsHealth, patch);
    this.wsHealth.preferredFeed = this.preferredFeed;

    // While live OKX fallback is actively streaming, ignore Bybit WS background disconnect flaps
    if (wasOkxFallback && patch.publicWsConnected === false) {
      this.wsHealth.publicWsConnected = true;
      return;
    }

    // In AUTO mode only: if Bybit Public WS fails repeatedly at runtime, promote to live OKX V5 fallback polling
    if (
      this.preferredFeed === 'AUTO' &&
      this.wsHealth.feedSource !== 'OKX_PUBLIC_FALLBACK' &&
      this.wsHealth.feedSource !== 'SIMULATED_FALLBACK' &&
      !this.wsHealth.publicWsConnected &&
      this.wsHealth.reconnectCount >= 2 &&
      !this.okxPromotionInFlight
    ) {
      void this.promoteToOkxFallbackOnWsFailure();
    }
  }

  private async promoteToOkxFallbackOnWsFailure(): Promise<void> {
    if (this.okxPromotionInFlight || this.okxPollTimer !== null) return;
    this.okxPromotionInFlight = true;
    try {
      const timeInfo = await this.okxFallback.syncServerTime();
      // Abort promotion if Bybit WS already recovered while probing OKX
      if (this.wsHealth.publicWsConnected && this.wsHealth.feedSource !== 'OKX_PUBLIC_FALLBACK') {
        return;
      }
      this.wsHealth.feedSource = 'OKX_PUBLIC_FALLBACK';
      this.wsHealth.publicWsConnected = true;
      this.wsHealth.clockSkewMs = timeInfo.clockSkewMs;
      this.wsHealth.latencyMs = timeInfo.latencyMs;
      this.wsHealth.lastTickAt = Date.now();
      this.startOkxLivePollLoop();
      await this.pollOkxLiveTick();
      this.listeners.onLog(
        'INFO',
        'MarketData',
        `Bybit Public WS disconnected (${this.wsHealth.reconnectCount} reconnects); activated live OKX V5 USDT-Perp fallback feed`
      );
    } catch {
      // OKX probe failed; keep existing Bybit WS reconnect loop active
    } finally {
      this.okxPromotionInFlight = false;
    }
  }

  public setDeliveryTime(symbol: TradingSymbol, deliveryTimeMs: number): void {
    if (deliveryTimeMs > 0) {
      this.deliveryTimeBySymbol.set(symbol, deliveryTimeMs);
    } else {
      this.deliveryTimeBySymbol.delete(symbol);
    }
  }

  public getDeliveryTimeMs(symbol: TradingSymbol): number | null {
    const dt = this.deliveryTimeBySymbol.get(symbol);
    return dt && dt > 0 ? dt : null;
  }

  public getHoursUntilDelisting(symbol: TradingSymbol, nowMs: number = Date.now()): number | null {
    const dt = this.deliveryTimeBySymbol.get(symbol);
    if (!dt || dt <= 0) return null;
    return Number(((dt - nowMs) / (3600 * 1000)).toFixed(2));
  }

  public getSpreadBps(symbol: TradingSymbol): number {
    const ob = this.orderbooks[symbol];
    if (ob && Number.isFinite(ob.spreadBps)) return ob.spreadBps;
    return 0;
  }

  public handleIncomingOrderbook(ev: BybitOrderbookL1Event): void {
    const prev = this.orderbooks[ev.symbol];
    const bidSize = ev.bidSize > 0 ? ev.bidSize : prev?.bidSize ?? 1;
    const askSize = ev.askSize > 0 ? ev.askSize : prev?.askSize ?? 1;
    this.orderbooks[ev.symbol] = buildOrderbookQuote({
      symbol: ev.symbol,
      bidPrice: ev.bidPrice,
      bidSize,
      askPrice: ev.askPrice,
      askSize,
      updatedAt: ev.timestamp,
    });
    this.lastLiveOrderbookAt.set(ev.symbol, ev.timestamp);
  }

  public handleIncomingTicker(
    symbol: TradingSymbol,
    price: number,
    change24hPct: number,
    fundingRate?: number,
    fundingIntervalHour?: number
  ): void {
    const now = Date.now();
    const prevPrice = this.tickers[symbol]?.price ?? price;
    this.tickers[symbol] = {
      symbol,
      price,
      change24hPct,
      updatedAt: now,
    };
    if (fundingRate !== undefined) {
      this.updateFundingFromTicker(symbol, fundingRate, fundingIntervalHour);
    }
    const lastLiveOb = this.lastLiveOrderbookAt.get(symbol) ?? 0;
    if (now - lastLiveOb > 10_000) {
      const inst = this.repo.getInstrument(symbol);
      const directionHint = price > prevPrice ? 0.18 : price < prevPrice ? -0.18 : 0.02;
      this.orderbooks[symbol] = buildSyntheticQuote(symbol, price, inst.tickSize, now, directionHint);
    }
    this.wsHealth.lastTickAt = now;
    this.listeners.onPriceTick(symbol, price);
  }

  public handleIncomingKline(candle: Candle): void {
    this.repo.upsertCandles([candle]);
    if (candle.confirmed) {
      const key = `${candle.symbol}:${candle.timeframe}`;
      const prev = this.lastClosedOpenTime.get(key) ?? 0;
      if (candle.openTime > prev) {
        this.lastClosedOpenTime.set(key, candle.openTime);
        this.listeners.onCandleClosed(candle);
      }
    }
  }

  public async bootstrap(mode: TradingMode): Promise<void> {
    this.currentMode = mode;
    this.wsHealth.preferredFeed = this.preferredFeed;
    this.stopFallbackFeed();
    this.bybit.setMode(mode);

    let liveSuccess = false;
    let bybitErr: unknown = null;

    const connectOkxLive = async (explicitUserSelection: boolean): Promise<boolean> => {
      if (typeof this.bybit.disconnectPublicWs === 'function') {
        this.bybit.disconnectPublicWs();
      }
      const timeInfo = await this.okxFallback.syncServerTime();
      const [instruments, allTickers] = await Promise.all([
        this.okxFallback.fetchInstrumentsInfo(TRACKED_SYMBOLS).catch(() => []),
        this.okxFallback.fetchAllLinearTickers(),
      ]);

      if (instruments.length > 0) {
        this.repo.upsertInstruments(instruments);
      } else {
        this.repo.upsertInstruments(Object.values(DEFAULT_BYBIT_INSTRUMENTS));
      }

      const tickerBySymbol = new Map(allTickers.map((t) => [t.symbol, t]));
      const matchedCount = TRACKED_SYMBOLS.filter((sym) => tickerBySymbol.has(sym)).length;
      if (matchedCount === 0) {
        throw new Error('OKX returned no matching USDT perpetual tickers');
      }

      for (const sym of TRACKED_SYMBOLS) {
        const t = tickerBySymbol.get(sym);
        if (!t) continue;
        this.tickers[sym] = {
          symbol: sym,
          price: t.lastPrice,
          change24hPct: Number(t.price24hPct.toFixed(2)),
          updatedAt: t.timestamp,
        };
        this.handleIncomingOrderbook({
          symbol: sym,
          bidPrice: t.bidPrice,
          bidSize: t.bidSize,
          askPrice: t.askPrice,
          askSize: t.askSize,
          timestamp: t.timestamp,
        });
      }

      await Promise.all(
        TRACKED_SYMBOLS.map(async (symbol) => {
          const [candles4h, candles1d] = await Promise.all([
            this.okxFallback.fetchKlines(symbol, '4H', 260),
            this.okxFallback.fetchKlines(symbol, '1D', 260),
          ]);
          if (candles4h.length > 0) {
            this.repo.upsertCandles(candles4h);
            this.hydratedRealCandleKeys.add(`${symbol}:4H`);
            const lastConfirmed4h = candles4h.filter((c) => c.confirmed).at(-1);
            if (lastConfirmed4h) {
              this.lastClosedOpenTime.set(`${symbol}:4H`, lastConfirmed4h.openTime);
            }
          }
          if (candles1d.length > 0) {
            this.repo.upsertCandles(candles1d);
            this.hydratedRealCandleKeys.add(`${symbol}:1D`);
            const lastConfirmed1d = candles1d.filter((c) => c.confirmed).at(-1);
            if (lastConfirmed1d) {
              this.lastClosedOpenTime.set(`${symbol}:1D`, lastConfirmed1d.openTime);
            }
          }
        })
      );

      const btc12h = await this.okxFallback.fetchKlines('BTCUSDT', '12H', 260).catch(() => []);
      if (btc12h.length > 0) {
        this.repo.upsertCandles(btc12h);
        this.hydratedRealCandleKeys.add('BTCUSDT:12H');
        const lastBtc12h = btc12h.filter((c) => c.confirmed).at(-1);
        if (lastBtc12h) {
          this.lastClosedOpenTime.set('BTCUSDT:12H', lastBtc12h.openTime);
        }
      }

      this.wsHealth.preferredFeed = this.preferredFeed;
      this.wsHealth.feedSource = 'OKX_PUBLIC_FALLBACK';
      this.wsHealth.publicWsConnected = true;
      this.wsHealth.lastTickAt = Date.now();
      this.wsHealth.latencyMs = timeInfo.latencyMs;
      this.wsHealth.clockSkewMs = timeInfo.clockSkewMs;
      for (const symbol of TRACKED_SYMBOLS) {
        void this.refreshFundingSnapshot(symbol);
      }
      this.startOkxLivePollLoop();
      if (explicitUserSelection) {
        this.listeners.onLog(
          'INFO',
          'MarketData',
          'Connected directly to live OKX V5 USDT-Perp market feed (selected by operator)'
        );
      } else {
        const reason = isBybitGeoBlockedError(bybitErr)
          ? 'Bybit V5 public market feed is region-restricted here'
          : 'Bybit V5 public market feed unavailable';
        this.listeners.onLog(
          'INFO',
          'MarketData',
          `${reason}; connected to live OKX V5 USDT-Perp market feed (260 real candles per sleeve)`
        );
      }
      return true;
    };

    if (this.preferredFeed === 'OKX') {
      try {
        liveSuccess = await connectOkxLive(true);
      } catch (okxErr) {
        this.listeners.onLog(
          mode === 'PAPER' ? 'INFO' : 'WARN',
          'MarketData',
          `Selected OKX V5 public market feed unavailable (${okxErr instanceof Error ? okxErr.message : 'OKX error'}); using cached/deterministic offline feed for ${mode} engine`
        );
      }
    } else {
      try {
        await this.bybit.syncServerTime();
        const instruments = await this.bybit.fetchInstrumentsInfo(TRACKED_SYMBOLS);
        if (instruments.length > 0) {
          this.repo.upsertInstruments(instruments);
        } else {
          this.repo.upsertInstruments(Object.values(DEFAULT_BYBIT_INSTRUMENTS));
        }

        const liveTickers = await this.bybit.fetchTickers(TRACKED_SYMBOLS);
        for (const t of liveTickers) {
          this.tickers[t.symbol] = {
            symbol: t.symbol,
            price: t.lastPrice,
            change24hPct: Number(t.price24hPcnt.toFixed(2)),
            updatedAt: t.timestamp,
          };
          if (t.fundingRate !== undefined) {
            this.updateFundingFromTicker(t.symbol, t.fundingRate, t.fundingIntervalHour);
          }
        }

        for (const symbol of TRACKED_SYMBOLS) {
          const [candles4h, candles1d, obL1] = await Promise.all([
            this.bybit.fetchKlines(symbol, '4H', 260),
            this.bybit.fetchKlines(symbol, '1D', 260),
            this.bybit.fetchOrderbookL1(symbol).catch(() => null),
          ]);
          void this.refreshFundingSnapshot(symbol);
          if (candles4h.length > 0) {
            this.repo.upsertCandles(candles4h);
            this.hydratedRealCandleKeys.add(`${symbol}:4H`);
          }
          if (candles1d.length > 0) {
            this.repo.upsertCandles(candles1d);
            this.hydratedRealCandleKeys.add(`${symbol}:1D`);
          }
          if (obL1) {
            this.handleIncomingOrderbook(obL1);
          }
          const lastConfirmed4h = candles4h.filter((c) => c.confirmed).at(-1);
          if (lastConfirmed4h) {
            this.lastClosedOpenTime.set(`${symbol}:4H`, lastConfirmed4h.openTime);
          }
          const lastConfirmed1d = candles1d.filter((c) => c.confirmed).at(-1);
          if (lastConfirmed1d) {
            this.lastClosedOpenTime.set(`${symbol}:1D`, lastConfirmed1d.openTime);
          }
        }
        const btc12h = await this.bybit.fetchKlines('BTCUSDT', '12H', 260);
        if (btc12h.length > 0) {
          this.repo.upsertCandles(btc12h);
          this.hydratedRealCandleKeys.add('BTCUSDT:12H');
        }
        const lastBtc12h = btc12h.filter((c) => c.confirmed).at(-1);
        if (lastBtc12h) {
          this.lastClosedOpenTime.set('BTCUSDT:12H', lastBtc12h.openTime);
        }

        this.wsHealth.preferredFeed = this.preferredFeed;
        this.wsHealth.feedSource = resolveFeedSourceForMode(mode);
        this.wsHealth.lastTickAt = Date.now();
        this.bybit.connectPublicWs(TRACKED_SYMBOLS);
        liveSuccess = true;
        this.listeners.onLog(
          'INFO',
          'MarketData',
          `Loaded live Bybit V5 instruments & 260 closed candles per sleeve (${this.wsHealth.feedSource})`
        );
      } catch (err) {
        bybitErr = err;
        if (this.preferredFeed === 'AUTO') {
          try {
            liveSuccess = await connectOkxLive(false);
          } catch (okxErr) {
            this.listeners.onLog(
              mode === 'PAPER' ? 'INFO' : 'WARN',
              'MarketData',
              `Live public market feeds unavailable (${bybitErr instanceof Error ? bybitErr.message : 'Bybit error'}; ${okxErr instanceof Error ? okxErr.message : 'OKX error'}); using cached/deterministic offline feed for ${mode} engine`
            );
          }
        } else {
          // Operator pinned public WS to BYBIT: do NOT auto-switch to OKX
          this.wsHealth.preferredFeed = 'BYBIT';
          this.wsHealth.feedSource = resolveFeedSourceForMode(mode);
          this.wsHealth.publicWsConnected = false;
          this.listeners.onLog(
            'WARN',
            'MarketData',
            `Bybit V5 public feed unreachable while pinned to Bybit WS (${bybitErr instanceof Error ? bybitErr.message : 'network error'}). Switch feed to Auto or OKX Live for real-time prices.`
          );
          this.bybit.connectPublicWs(TRACKED_SYMBOLS);
        }
      }
    }

    if (!liveSuccess) {
      this.repo.upsertInstruments(Object.values(DEFAULT_BYBIT_INSTRUMENTS));
      const now = Date.now();
      for (const symbol of TRACKED_SYMBOLS) {
        const existing = this.repo.getCandles(symbol, '4H', 260);
        if (existing.length < 220) {
          const generated = generateDeterministicCandles(symbol, '4H', 260, now);
          this.repo.upsertCandles(generated);
        }
        const series = this.repo.getCandles(symbol, '4H', 260);
        const latest = series.at(-1);
        const prev6 = series.at(-7);
        if (latest) {
          const change24h = prev6 ? ((latest.close - prev6.close) / prev6.close) * 100 : 0;
          this.tickers[symbol] = {
            symbol,
            price: latest.close,
            change24hPct: Number(change24h.toFixed(2)),
            updatedAt: now,
          };
          const inst = this.repo.getInstrument(symbol);
          this.orderbooks[symbol] = buildSyntheticQuote(
            symbol,
            latest.close,
            inst.tickSize,
            now,
            change24h >= 0 ? 0.12 : -0.12
          );
          const confirmed = series.filter((c) => c.confirmed).at(-1);
          if (confirmed) {
            this.lastClosedOpenTime.set(`${symbol}:4H`, confirmed.openTime);
          }
        }
      }

      const existingBtc12h = this.repo.getCandles('BTCUSDT', '12H', 260);
      if (existingBtc12h.length < 220) {
        this.repo.upsertCandles(generateDeterministicCandles('BTCUSDT', '12H', 260, now));
      }

      if (this.preferredFeed !== 'BYBIT') {
        this.wsHealth.feedSource = 'SIMULATED_FALLBACK';
        this.wsHealth.publicWsConnected = true;
        this.wsHealth.lastTickAt = now;
        this.wsHealth.latencyMs = 18;
        this.startFallbackFeed();
      }
    }
  }

  private startOkxLivePollLoop(): void {
    this.stopFallbackFeed();
    this.okxPollTimer = setInterval(() => {
      if (this.okxPollInFlight) return;
      this.okxPollInFlight = true;
      void this.pollOkxLiveTick().finally(() => {
        this.okxPollInFlight = false;
      });
    }, 4000);
  }

  private async pollOkxLiveTick(): Promise<void> {
    try {
      const t0 = Date.now();
      const allTickers = await this.okxFallback.fetchAllLinearTickers();
      const now = Date.now();
      this.wsHealth.latencyMs = Math.max(1, now - t0);
      this.wsHealth.publicWsConnected = true;

      const bySym = new Map(allTickers.map((t) => [t.symbol, t]));
      for (const sym of this.activeSymbols) {
        const t = bySym.get(sym);
        if (!t) continue;
        this.handleIncomingOrderbook({
          symbol: sym,
          bidPrice: t.bidPrice,
          bidSize: t.bidSize,
          askPrice: t.askPrice,
          askSize: t.askSize,
          timestamp: t.timestamp,
        });
        this.handleIncomingTicker(sym, t.lastPrice, Number(t.price24hPct.toFixed(2)));
      }

      // Detect newly closed bars across all active timeframes (1H, 2H, 4H, 12H, 1D) and emit confirmed candles
      const checkTimeframes = Array.from(this.activeTimeframes);
      for (const tf of checkTimeframes) {
        const intervalMs = timeframeToMs(tf);
        const expectedLatestClosedOpen = Math.floor(now / intervalMs) * intervalMs - intervalMs;
        for (const sym of this.activeSymbols) {
          const key = `${sym}:${tf}`;
          const prevClosedOpen = this.lastClosedOpenTime.get(key) ?? 0;
          if (prevClosedOpen > 0 && expectedLatestClosedOpen > prevClosedOpen) {
            const recent = await this.okxFallback.fetchKlines(sym, tf, 3).catch(() => []);
            for (const c of recent) {
              this.handleIncomingKline(c);
            }
          }
        }
      }
    } catch {
      // Transient OKX poll error; keep last live prices and retry on next interval
    }
  }

  private startFallbackFeed(): void {
    this.stopFallbackFeed();
    let step = 0;
    this.fallbackTimer = setInterval(() => {
      step += 1;
      for (const symbol of this.activeSymbols) {
        const current = this.tickers[symbol];
        if (!current) continue;
        const inst = this.repo.getInstrument(symbol);
        const drift = Math.sin(step * 0.25 + symbol.length) * 0.0006 + (Math.random() - 0.5) * 0.0009;
        const rawNext = Math.max(inst.tickSize * 10, current.price * (1 + drift));
        const decimals = inst.tickSize < 0.001 ? 5 : inst.tickSize < 0.1 ? 2 : 1;
        const nextPrice = Number(rawNext.toFixed(decimals));
        this.handleIncomingTicker(symbol, nextPrice, current.change24hPct);
      }
    }, 2500);
  }

  private stopFallbackFeed(): void {
    if (this.fallbackTimer) {
      clearInterval(this.fallbackTimer);
      this.fallbackTimer = null;
    }
    if (this.okxPollTimer) {
      clearInterval(this.okxPollTimer);
      this.okxPollTimer = null;
    }
  }

  public shutdown(): void {
    this.stopFallbackFeed();
    this.bybit.disconnect();
  }
}
