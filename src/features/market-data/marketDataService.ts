import {
  DEFAULT_TRADING_SYMBOLS,
  SUPPORTED_TRADING_SYMBOLS,
  type Candle,
  type InstrumentInfo,
  type OrderbookQuote,
  type TickerPrice,
  type Timeframe,
  type TradingMode,
  type TradingSymbol,
  type WsHealth,
} from '../../../shared/schemas/trading';
import type { StrategyRankBy } from '../../../shared/schemas/strategySpec';
import {
  BybitV5Client,
  type BybitFundingHistoryPoint,
  type BybitOrderbookL1Event,
} from './bybitClient';
import { DEFAULT_BYBIT_INSTRUMENTS, MarketDataRepository } from './marketDataRepository';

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

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function timeframeToMs(timeframe: Timeframe): number {
  switch (timeframe) {
    case '1H':
      return 1 * 3600 * 1000;
    case '2H':
      return 2 * 3600 * 1000;
    case '4H':
      return 4 * 3600 * 1000;
    case '12H':
      return 12 * 3600 * 1000;
    case '1D':
      return 24 * 3600 * 1000;
  }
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
  const rand = mulberry32(seedBase);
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

export class MarketDataService {
  private readonly tickers: Record<TradingSymbol, TickerPrice>;
  private readonly orderbooks: Record<TradingSymbol, OrderbookQuote>;
  private readonly lastLiveOrderbookAt = new Map<TradingSymbol, number>();
  private readonly fundingSnapshots = new Map<TradingSymbol, SymbolFundingSnapshot>();
  private readonly wsHealth: WsHealth;
  private fallbackTimer: NodeJS.Timeout | null = null;
  private readonly lastClosedOpenTime = new Map<string, number>();

  private readonly activeSymbols = new Set<TradingSymbol>(DEFAULT_TRADING_SYMBOLS);

  constructor(
    private readonly repo: MarketDataRepository,
    private readonly bybit: BybitV5Client,
    private readonly listeners: MarketDataListeners,
    initialMode: TradingMode
  ) {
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
      feedSource: initialMode === 'TESTNET' ? 'BYBIT_TESTNET' : 'BYBIT_LIVE',
      lastTickAt: null,
      lastPrivateEventAt: null,
      clockSkewMs: 0,
      reconnectCount: 0,
      privateReconnectCount: 0,
      latencyMs: 0,
    };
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
      const history = await this.bybit.fetchFundingHistory(symbol, 30);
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
      const [instruments, tickers] = await Promise.all([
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

  public getCandles(symbol: TradingSymbol, timeframe: Timeframe, limit: number = 280): Candle[] {
    let existing = this.repo.getCandles(symbol, timeframe, limit);
    if (existing.length < 220) {
      const generated = generateDeterministicCandles(symbol, timeframe, Math.max(260, limit), Date.now());
      this.repo.upsertCandles(generated);
      existing = this.repo.getCandles(symbol, timeframe, limit);
    }
    return existing;
  }

  public getActiveSymbols(): TradingSymbol[] {
    return Array.from(this.activeSymbols);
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
    const added: TradingSymbol[] = [];
    for (const sym of symbols) {
      if (!this.activeSymbols.has(sym)) {
        this.activeSymbols.add(sym);
        added.push(sym);
      }
      const existing4h = this.repo.getCandles(sym, '4H', 260);
      if (existing4h.length < 220) {
        const generated = generateDeterministicCandles(sym, '4H', 260, now);
        this.repo.upsertCandles(generated);
      }
      if (timeframe !== '4H') {
        const existingTf = this.repo.getCandles(sym, timeframe, 280);
        if (existingTf.length < 220) {
          const generatedTf = generateDeterministicCandles(sym, timeframe, 280, now);
          this.repo.upsertCandles(generatedTf);
        }
      }
      const series = this.repo.getCandles(sym, '4H', 260);
      const latest = series.at(-1);
      const prev6 = series.at(-7);
      if (latest && !this.lastLiveOrderbookAt.has(sym)) {
        const change24h = prev6 ? ((latest.close - prev6.close) / prev6.close) * 100 : 0;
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

    if (added.length > 0 && this.wsHealth.feedSource !== 'SIMULATED_FALLBACK') {
      void Promise.all(
        added.map(async (sym) => {
          try {
            const [insts, candles4h, obL1] = await Promise.all([
              this.bybit.fetchInstrumentsInfo([sym]),
              this.bybit.fetchKlines(sym, '4H', 260),
              this.bybit.fetchOrderbookL1(sym).catch(() => null),
            ]);
            if (insts.length > 0) this.repo.upsertInstruments(insts);
            if (candles4h.length > 0) this.repo.upsertCandles(candles4h);
            if (obL1) this.handleIncomingOrderbook(obL1);
          } catch {
            // Deterministic fallback candles are already hydrated above
          }
        })
      );
    }
  }

  public updateWsHealth(patch: Partial<WsHealth>): void {
    Object.assign(this.wsHealth, patch);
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
    this.stopFallbackFeed();
    this.bybit.setMode(mode);

    let liveSuccess = false;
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
        const [candles4h, obL1] = await Promise.all([
          this.bybit.fetchKlines(symbol, '4H', 260),
          this.bybit.fetchOrderbookL1(symbol).catch(() => null),
        ]);
        void this.refreshFundingSnapshot(symbol);
        this.repo.upsertCandles(candles4h);
        if (obL1) {
          this.handleIncomingOrderbook(obL1);
        }
        const lastConfirmed = candles4h.filter((c) => c.confirmed).at(-1);
        if (lastConfirmed) {
          this.lastClosedOpenTime.set(`${symbol}:4H`, lastConfirmed.openTime);
        }
      }
      const btc12h = await this.bybit.fetchKlines('BTCUSDT', '12H', 260);
      this.repo.upsertCandles(btc12h);
      const lastBtc12h = btc12h.filter((c) => c.confirmed).at(-1);
      if (lastBtc12h) {
        this.lastClosedOpenTime.set('BTCUSDT:12H', lastBtc12h.openTime);
      }

      this.wsHealth.feedSource = mode === 'TESTNET' ? 'BYBIT_TESTNET' : 'BYBIT_LIVE';
      this.wsHealth.lastTickAt = Date.now();
      this.bybit.connectPublicWs(TRACKED_SYMBOLS);
      liveSuccess = true;
      this.listeners.onLog(
        'INFO',
        'MarketData',
        `Loaded live Bybit V5 instruments & 260 closed candles per sleeve (${this.wsHealth.feedSource})`
      );
    } catch (err) {
      this.listeners.onLog(
        'WARN',
        'MarketData',
        `Bybit V5 unreachable (${err instanceof Error ? err.message : 'network error'}); using cached/deterministic fallback feed for PAPER engine`
      );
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

      this.wsHealth.feedSource = 'SIMULATED_FALLBACK';
      this.wsHealth.publicWsConnected = true;
      this.wsHealth.lastTickAt = now;
      this.wsHealth.latencyMs = 18;
      this.startFallbackFeed();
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
  }

  public shutdown(): void {
    this.stopFallbackFeed();
    this.bybit.disconnect();
  }
}
