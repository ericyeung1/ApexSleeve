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
import { BybitV5Client, type BybitOrderbookL1Event } from './bybitClient';
import { DEFAULT_BYBIT_INSTRUMENTS, MarketDataRepository } from './marketDataRepository';

export const TRACKED_SYMBOLS: readonly TradingSymbol[] = DEFAULT_TRADING_SYMBOLS;

const BASE_FALLBACK_PRICES: Record<TradingSymbol, { price: number; vol: number; change24h: number }> = {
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
  const cfg = BASE_FALLBACK_PRICES[symbol];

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
    return this.orderbooks[symbol];
  }

  public getPrice(symbol: TradingSymbol): number {
    return this.tickers[symbol].price;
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
    const bidSize = ev.bidSize > 0 ? ev.bidSize : prev.bidSize;
    const askSize = ev.askSize > 0 ? ev.askSize : prev.askSize;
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

  public handleIncomingTicker(symbol: TradingSymbol, price: number, change24hPct: number): void {
    const now = Date.now();
    const prevPrice = this.tickers[symbol].price;
    this.tickers[symbol] = {
      symbol,
      price,
      change24hPct,
      updatedAt: now,
    };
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
      }

      for (const symbol of TRACKED_SYMBOLS) {
        const [candles4h, obL1] = await Promise.all([
          this.bybit.fetchKlines(symbol, '4H', 260),
          this.bybit.fetchOrderbookL1(symbol).catch(() => null),
        ]);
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
