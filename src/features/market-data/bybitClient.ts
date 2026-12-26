import crypto from 'crypto';
import WebSocket from 'ws';
import {
  type Candle,
  type InstrumentInfo,
  type Timeframe,
  type TradingMode,
  type TradingSymbol,
} from '../../../shared/schemas/trading';
import { buildPartialTpslPayload } from '../execution/liveExecutionMath';

export interface BybitPositionSnapshot {
  symbol: TradingSymbol;
  side: 'Buy' | 'Sell' | 'None';
  size: number;
  avgPrice: number;
  markPrice: number;
  leverage: number;
  stopLoss: number | null;
  takeProfit: number | null;
  unrealisedPnl: number;
}

export interface BybitOrderResult {
  orderId: string;
  orderLinkId: string;
}

export interface BybitRealtimeOrder {
  orderId: string;
  orderLinkId: string;
  symbol: TradingSymbol;
  side: 'Buy' | 'Sell';
  orderStatus: string;
  qty: number;
  cumExecQty: number;
  leavesQty: number;
  avgPrice: number | null;
  price: number | null;
  stopOrderType: string;
  triggerPrice: number | null;
  reduceOnly: boolean;
}

export interface BybitCoinWalletBalance {
  coin: string;
  walletBalance: number;
  equity: number;
  borrowAmount: number;
  usdValue: number;
  availableToWithdraw: number;
  collateralSwitch?: boolean;
}

export interface BybitSpotCollateralInfo {
  currency: string;
  collateralSwitch: boolean;
  collateralRatio: number;
  borrowAmount: number;
  hourlyBorrowRate: number;
  estimatedBorrowAprPct: number;
}

export interface BybitLinearInstrument extends InstrumentInfo {
  launchTime: number;
  fundingIntervalHour: number;
  status: string;
  contractType: string;
  quoteCoin: string;
}

export interface BybitLinearTickerSnapshot {
  symbol: TradingSymbol;
  lastPrice: number;
  price24hPct: number;
  ret24h: number;
  turnover24h: number;
  bid1Price: number;
  ask1Price: number;
  spreadBps: number;
  fundingRate: number;
  fundingIntervalHour: number | null;
  timestamp: number;
}

export interface BybitFundingHistoryPoint {
  symbol: TradingSymbol;
  fundingRate: number;
  fundingTime: number;
}

export interface BybitWalletBalance {
  totalEquityUsdt: number;
  availableBalanceUsdt: number;
  totalMarginBalanceUsdt: number;
  coins?: BybitCoinWalletBalance[];
  btcSpotQty?: number;
  btcSpotValueUsdt?: number;
  collateralValueRatio?: number | null;
  usdtWalletBalance?: number;
  usdtBorrowBalance?: number;
  estimatedBorrowAprPct?: number | null;
  timestamp: number;
}

export interface BybitPrivateOrderEvent {
  orderId: string;
  orderLinkId: string;
  symbol: TradingSymbol;
  side: 'Buy' | 'Sell';
  orderStatus: string;
  qty: number;
  cumExecQty: number;
  leavesQty: number;
  avgPrice: number | null;
  price: number | null;
  stopOrderType: string;
  reduceOnly: boolean;
  updatedTime: number;
}

export interface BybitPrivateExecutionEvent {
  execId: string;
  orderId: string;
  orderLinkId: string;
  symbol: TradingSymbol;
  side: 'Buy' | 'Sell';
  execType: string;
  execQty: number;
  execPrice: number;
  execFee: number;
  feeRate: number;
  isMaker: boolean;
  stopOrderType: string;
  closedSize: number;
  execTime: number;
}

export interface BybitTickerEvent {
  symbol: TradingSymbol;
  lastPrice: number;
  price24hPcnt: number;
  fundingRate?: number;
  fundingIntervalHour?: number;
  turnover24h?: number;
  timestamp: number;
}

export interface BybitOrderbookL1Event {
  symbol: TradingSymbol;
  bidPrice: number;
  bidSize: number;
  askPrice: number;
  askSize: number;
  timestamp: number;
}

export interface BybitPrivateListeners {
  onPrivateOrder?: (ev: BybitPrivateOrderEvent) => void;
  onPrivateExecution?: (ev: BybitPrivateExecutionEvent) => void;
  onPrivatePosition?: (pos: BybitPositionSnapshot) => void;
  onPrivateWallet?: (wallet: BybitWalletBalance) => void;
  onPrivateReconnected?: () => void;
}

export interface BybitClientCallbacks {
  onTicker: (ticker: BybitTickerEvent) => void;
  onKline: (candle: Candle) => void;
  onOrderbook?: (quote: BybitOrderbookL1Event) => void;
  onWsHealthChange: (patch: {
    publicWsConnected?: boolean;
    privateWsConnected?: boolean;
    privateWsAuthenticated?: boolean;
    lastPrivateEventAt?: number | null;
    clockSkewMs?: number;
    reconnectCount?: number;
    privateReconnectCount?: number;
    latencyMs?: number;
  }) => void;
  onLog: (level: 'INFO' | 'WARN' | 'ERROR', component: string, message: string) => void;
}

interface BybitApiResponse<T> {
  retCode: number;
  retMsg: string;
  result: T;
  time: number;
}

const USDT_SYMBOL_RE = /^[A-Z0-9]{2,20}USDT$/;

const TRADFI_BASE_PATTERNS = [
  /^XAU/,
  /^XAG/,
  /^XPT/,
  /^XPD/,
  /^WTI/,
  /^BRENT/,
  /^USOIL/,
  /^UKOIL/,
  /^NATGAS/,
  /^GOLD/,
  /^SILVER/,
  /^COPPER/,
  /^(EUR|GBP|JPY|AUD|CAD|CHF|NZD|CNH|HKD|SGD|TRY|MXN|ZAR)$/,
  /^(SPX|NDX|DJI|US30|US100|US500|DE40|UK100|JP225|HK50|VIX|DXY)/,
  /^(AAPL|TSLA|NVDA|MSFT|AMZN|GOOG|GOOGL|META|NFLX|AMD|INTC|COIN|MSTR|SPY|QQQ|IWM|GLD|SLV)$/,
];

export function isTradFiOrNonCryptoSymbol(symbol: string): boolean {
  const upper = symbol.toUpperCase();
  if (!upper.endsWith('USDT')) return true;
  const base = upper.slice(0, -4);
  return TRADFI_BASE_PATTERNS.some((re) => re.test(base));
}

function asTradingSymbol(sym: unknown): TradingSymbol | null {
  const s = String(sym ?? '').trim().toUpperCase();
  return USDT_SYMBOL_RE.test(s) ? (s as TradingSymbol) : null;
}

export class BybitV5Client {
  private mode: TradingMode;
  private clockSkewMs = 0;
  private publicWs: WebSocket | null = null;
  private privateWs: WebSocket | null = null;
  private publicPingTimer: NodeJS.Timeout | null = null;
  private privatePingTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private privateReconnectTimer: NodeJS.Timeout | null = null;
  private reconnectCount = 0;
  private privateReconnectCount = 0;
  private stopped = false;
  private privateListeners: BybitPrivateListeners = {};

  private apiKey: string;
  private apiSecret: string;
  private recvWindow: number;

  constructor(
    initialMode: TradingMode,
    apiKey: string,
    apiSecret: string,
    recvWindow: number,
    private readonly callbacks: BybitClientCallbacks
  ) {
    this.mode = initialMode;
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.recvWindow = recvWindow;
  }

  public setMode(mode: TradingMode): void {
    this.mode = mode;
  }

  public hasCredentials(): boolean {
    return Boolean(this.apiKey && this.apiSecret);
  }

  public updateCredentials(
    mode: TradingMode,
    apiKey: string,
    apiSecret: string,
    recvWindow: number
  ): void {
    this.mode = mode;
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.recvWindow = recvWindow;
  }

  public disconnectPrivateWs(): void {
    this.closePrivateWs();
    this.callbacks.onWsHealthChange({
      privateWsConnected: false,
      privateWsAuthenticated: false,
    });
  }

  public setPrivateListeners(listeners: BybitPrivateListeners): void {
    this.privateListeners = listeners;
  }

  private getRestBaseUrl(): string {
    return this.mode === 'TESTNET' ? 'https://api-testnet.bybit.com' : 'https://api.bybit.com';
  }

  private getPublicWsUrl(): string {
    return this.mode === 'TESTNET'
      ? 'wss://stream-testnet.bybit.com/v5/public/linear'
      : 'wss://stream.bybit.com/v5/public/linear';
  }

  private getPrivateWsUrl(): string {
    return this.mode === 'TESTNET'
      ? 'wss://stream-testnet.bybit.com/v5/private'
      : 'wss://stream.bybit.com/v5/private';
  }

  public timeframeToBybitInterval(tf: Timeframe): string {
    switch (tf) {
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

  public bybitIntervalToTimeframe(interval: string): Timeframe | null {
    switch (interval) {
      case '60':
        return '1H';
      case '120':
        return '2H';
      case '240':
        return '4H';
      case '720':
        return '12H';
      case 'D':
        return '1D';
      default:
        return null;
    }
  }

  private sign(timestamp: string, payload: string): string {
    const prehash = `${timestamp}${this.apiKey}${this.recvWindow}${payload}`;
    return crypto.createHmac('sha256', this.apiSecret).update(prehash).digest('hex');
  }

  public async syncServerTime(): Promise<number> {
    const started = Date.now();
    const data = await this.publicGet<{ timeSecond: string; timeNano: string }>('/v5/market/time');
    const serverMs = Math.floor(Number(data.timeNano) / 1_000_000) || Number(data.timeSecond) * 1000;
    const latency = Date.now() - started;
    this.clockSkewMs = serverMs - Date.now();
    this.callbacks.onWsHealthChange({ clockSkewMs: this.clockSkewMs, latencyMs: latency });
    return this.clockSkewMs;
  }

  private async requestWithBackoff<T>(fn: () => Promise<T>, maxRetries: number = 3): Promise<T> {
    let attempt = 0;
    let delayMs = 350;
    while (true) {
      try {
        return await fn();
      } catch (err) {
        attempt += 1;
        if (attempt >= maxRetries) {
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        delayMs *= 2;
      }
    }
  }

  private async publicGet<T>(endpoint: string, params: Record<string, string> = {}): Promise<T> {
    const query = new URLSearchParams(params).toString();
    const url = `${this.getRestBaseUrl()}${endpoint}${query ? `?${query}` : ''}`;

    return this.requestWithBackoff(async () => {
      const response = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(7000),
      });
      if (!response.ok) {
        throw new Error(`Bybit HTTP ${response.status} on ${endpoint}`);
      }
      const body = (await response.json()) as BybitApiResponse<T>;
      if (body.retCode !== 0) {
        throw new Error(`Bybit API error ${body.retCode}: ${body.retMsg}`);
      }
      return body.result;
    });
  }

  private async privateRequest<T>(
    method: 'GET' | 'POST',
    endpoint: string,
    params: Record<string, unknown> = {}
  ): Promise<T> {
    if (!this.apiKey || !this.apiSecret) {
      throw new Error('Bybit API credentials are not configured');
    }

    return this.requestWithBackoff(async () => {
      const timestamp = String(Date.now() + this.clockSkewMs);
      let url = `${this.getRestBaseUrl()}${endpoint}`;
      let payload = '';
      let body: string | undefined;

      if (method === 'GET') {
        const qs = new URLSearchParams(
          Object.entries(params)
            .filter(([, v]) => v !== undefined && v !== null)
            .map(([k, v]) => [k, String(v)])
        ).toString();
        payload = qs;
        if (qs) {
          url = `${url}?${qs}`;
        }
      } else {
        payload = JSON.stringify(params);
        body = payload;
      }

      const signature = this.sign(timestamp, payload);
      const response = await fetch(url, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'X-BAPI-API-KEY': this.apiKey,
          'X-BAPI-TIMESTAMP': timestamp,
          'X-BAPI-RECV-WINDOW': String(this.recvWindow),
          'X-BAPI-SIGN': signature,
        },
        body,
        signal: AbortSignal.timeout(8000),
      });

      if (!response.ok) {
        throw new Error(`Bybit private HTTP ${response.status} on ${endpoint}`);
      }
      const parsed = (await response.json()) as BybitApiResponse<T>;
      if (parsed.retCode !== 0) {
        throw new Error(`Bybit private error ${parsed.retCode}: ${parsed.retMsg}`);
      }
      return parsed.result;
    });
  }

  public async fetchAllLinearInstruments(opts?: {
    excludeTradFi?: boolean;
  }): Promise<BybitLinearInstrument[]> {
    interface RawInstrument {
      symbol: string;
      status?: string;
      contractType?: string;
      quoteCoin?: string;
      launchTime?: string;
      fundingInterval?: number | string;
      lotSizeFilter: { qtyStep: string; minOrderQty: string };
      priceFilter: { tickSize: string };
      leverageFilter: { maxLeverage: string };
    }
    const excludeTradFi = opts?.excludeTradFi !== false;
    const all: BybitLinearInstrument[] = [];
    let cursor = '';
    for (let page = 0; page < 10; page += 1) {
      const params: Record<string, string> = { category: 'linear', limit: '1000' };
      if (cursor) params.cursor = cursor;
      const result = await this.publicGet<{ list: RawInstrument[]; nextPageCursor?: string }>(
        '/v5/market/instruments-info',
        params
      );
      for (const item of result.list ?? []) {
        const sym = asTradingSymbol(item.symbol);
        if (!sym) continue;
        if (item.status && item.status !== 'Trading') continue;
        if (item.contractType && item.contractType !== 'LinearPerpetual') continue;
        if (item.quoteCoin && item.quoteCoin !== 'USDT') continue;
        if (excludeTradFi && isTradFiOrNonCryptoSymbol(sym)) continue;
        const qtyStep = Number(item.lotSizeFilter?.qtyStep);
        const minOrderQty = Number(item.lotSizeFilter?.minOrderQty);
        const tickSize = Number(item.priceFilter?.tickSize);
        const maxLeverage = Number(item.leverageFilter?.maxLeverage);
        if (
          !Number.isFinite(qtyStep) ||
          qtyStep <= 0 ||
          !Number.isFinite(minOrderQty) ||
          minOrderQty <= 0 ||
          !Number.isFinite(tickSize) ||
          tickSize <= 0
        ) {
          continue;
        }
        const launchTime = Number(item.launchTime ?? 0);
        const fundingIntervalMinutes = Number(item.fundingInterval ?? 480);
        const fundingIntervalHour =
          Number.isFinite(fundingIntervalMinutes) && fundingIntervalMinutes > 0
            ? Math.max(1, Math.round(fundingIntervalMinutes / 60))
            : 8;
        all.push({
          symbol: sym,
          qtyStep,
          minOrderQty,
          tickSize,
          maxLeverage: Number.isFinite(maxLeverage) && maxLeverage > 0 ? maxLeverage : 20,
          launchTime: Number.isFinite(launchTime) && launchTime > 0 ? launchTime : 0,
          fundingIntervalHour,
          status: item.status ?? 'Trading',
          contractType: item.contractType ?? 'LinearPerpetual',
          quoteCoin: item.quoteCoin ?? 'USDT',
        });
      }
      if (!result.nextPageCursor || result.nextPageCursor === cursor) break;
      cursor = result.nextPageCursor;
    }
    return all;
  }

  public async fetchInstrumentsInfo(symbols: readonly TradingSymbol[]): Promise<InstrumentInfo[]> {
    const all = await this.fetchAllLinearInstruments({ excludeTradFi: false });
    const wanted = new Set<string>(symbols);
    return all
      .filter((item) => wanted.has(item.symbol))
      .map((item) => ({
        symbol: item.symbol,
        qtyStep: item.qtyStep,
        minOrderQty: item.minOrderQty,
        tickSize: item.tickSize,
        maxLeverage: item.maxLeverage,
      }));
  }

  public async fetchAllLinearTickers(): Promise<BybitLinearTickerSnapshot[]> {
    interface RawTicker {
      symbol: string;
      lastPrice: string;
      price24hPcnt?: string;
      turnover24h?: string;
      bid1Price?: string;
      ask1Price?: string;
      fundingRate?: string;
      fundingIntervalHour?: string;
    }
    const result = await this.publicGet<{ list: RawTicker[] }>('/v5/market/tickers', {
      category: 'linear',
    });
    const now = Date.now();
    const out: BybitLinearTickerSnapshot[] = [];
    for (const t of result.list ?? []) {
      const symbol = asTradingSymbol(t.symbol);
      if (!symbol) continue;
      const lastPrice = Number(t.lastPrice);
      if (!Number.isFinite(lastPrice) || lastPrice <= 0) continue;
      const ret24h = Number(t.price24hPcnt ?? 0);
      const turnover24h = Number(t.turnover24h ?? 0);
      const bid1Price = Number(t.bid1Price ?? lastPrice);
      const ask1Price = Number(t.ask1Price ?? lastPrice);
      const mid =
        Number.isFinite(bid1Price) && Number.isFinite(ask1Price) && bid1Price > 0 && ask1Price >= bid1Price
          ? (bid1Price + ask1Price) / 2
          : lastPrice;
      const spreadBps =
        mid > 0 && Number.isFinite(bid1Price) && Number.isFinite(ask1Price) && ask1Price >= bid1Price
          ? ((ask1Price - bid1Price) / mid) * 10_000
          : 0;
      const fundingRate = Number(t.fundingRate ?? 0);
      const intervalRaw = t.fundingIntervalHour ? Number(t.fundingIntervalHour) : NaN;
      out.push({
        symbol,
        lastPrice,
        price24hPct: Number.isFinite(ret24h) ? ret24h * 100 : 0,
        ret24h: Number.isFinite(ret24h) ? ret24h : 0,
        turnover24h: Number.isFinite(turnover24h) ? turnover24h : 0,
        bid1Price: Number.isFinite(bid1Price) && bid1Price > 0 ? bid1Price : lastPrice,
        ask1Price: Number.isFinite(ask1Price) && ask1Price > 0 ? ask1Price : lastPrice,
        spreadBps: Number(Math.max(0, spreadBps).toFixed(2)),
        fundingRate: Number.isFinite(fundingRate) ? fundingRate : 0,
        fundingIntervalHour:
          Number.isFinite(intervalRaw) && intervalRaw > 0 ? Math.round(intervalRaw) : null,
        timestamp: now,
      });
    }
    return out;
  }

  public async fetchFundingHistory(
    symbol: TradingSymbol,
    limit: number = 30,
    startTime?: number,
    endTime?: number
  ): Promise<BybitFundingHistoryPoint[]> {
    interface RawFunding {
      symbol: string;
      fundingRate: string;
      fundingRateTimestamp: string;
    }
    const params: Record<string, string> = {
      category: 'linear',
      symbol,
      limit: String(Math.max(1, Math.min(200, Math.floor(limit)))),
    };
    if (startTime !== undefined) params.startTime = String(Math.floor(startTime));
    if (endTime !== undefined) params.endTime = String(Math.floor(endTime));

    const result = await this.publicGet<{ list: RawFunding[] }>('/v5/market/funding/history', params);
    const points: BybitFundingHistoryPoint[] = [];
    for (const item of result.list ?? []) {
      const fundingTime = Number(item.fundingRateTimestamp);
      const fundingRate = Number(item.fundingRate);
      if (Number.isFinite(fundingTime) && Number.isFinite(fundingRate)) {
        points.push({ symbol, fundingRate, fundingTime });
      }
    }
    points.sort((a, b) => a.fundingTime - b.fundingTime);
    return points;
  }

  public async fetchKlines(
    symbol: TradingSymbol,
    timeframe: Timeframe,
    limit: number = 250
  ): Promise<Candle[]> {
    const interval = this.timeframeToBybitInterval(timeframe);
    const intervalHours =
      timeframe === '1H' ? 1 : timeframe === '2H' ? 2 : timeframe === '4H' ? 4 : timeframe === '12H' ? 12 : 24;
    const intervalMs = intervalHours * 3600 * 1000;
    const result = await this.publicGet<{ list: string[][] }>('/v5/market/kline', {
      category: 'linear',
      symbol,
      interval,
      limit: String(limit),
    });

    const now = Date.now() + this.clockSkewMs;
    return result.list
      .slice()
      .reverse()
      .map((row) => {
        const openTime = Number(row[0]);
        const closeTime = openTime + intervalMs - 1;
        return {
          symbol,
          timeframe,
          openTime,
          closeTime,
          open: Number(row[1]),
          high: Number(row[2]),
          low: Number(row[3]),
          close: Number(row[4]),
          volume: Number(row[5]),
          confirmed: closeTime < now,
        };
      });
  }

  public async fetchTickers(symbols: readonly TradingSymbol[]): Promise<BybitTickerEvent[]> {
    const all = await this.fetchAllLinearTickers();
    const wanted = new Set<string>(symbols);
    return all
      .filter((t) => wanted.has(t.symbol))
      .map((t) => ({
        symbol: t.symbol,
        lastPrice: t.lastPrice,
        price24hPcnt: t.price24hPct,
        fundingRate: t.fundingRate,
        fundingIntervalHour: t.fundingIntervalHour ?? undefined,
        turnover24h: t.turnover24h,
        timestamp: t.timestamp,
      }));
  }

  public async fetchOrderbookL1(symbol: TradingSymbol): Promise<BybitOrderbookL1Event | null> {
    interface RawOrderbook {
      s: string;
      b: Array<[string, string]>;
      a: Array<[string, string]>;
      ts: number;
    }
    const result = await this.publicGet<RawOrderbook>('/v5/market/orderbook', {
      category: 'linear',
      symbol,
      limit: '1',
    });
    const bestBid = result.b?.[0];
    const bestAsk = result.a?.[0];
    if (!bestBid || !bestAsk) return null;
    const bidPrice = Number(bestBid[0]);
    const bidSize = Number(bestBid[1]);
    const askPrice = Number(bestAsk[0]);
    const askSize = Number(bestAsk[1]);
    if (!Number.isFinite(bidPrice) || !Number.isFinite(askPrice) || bidPrice <= 0 || askPrice <= 0) {
      return null;
    }
    return {
      symbol,
      bidPrice,
      bidSize: Number.isFinite(bidSize) ? bidSize : 0,
      askPrice,
      askSize: Number.isFinite(askSize) ? askSize : 0,
      timestamp: Number(result.ts) || Date.now(),
    };
  }

  public async ensureMarginModeAndLeverage(
    symbol: TradingSymbol,
    leverage: number,
    marginMode: 'CROSS' | 'ISOLATED' = 'ISOLATED'
  ): Promise<void> {
    const tradeMode = marginMode === 'CROSS' ? 0 : 1;
    try {
      await this.privateRequest('POST', '/v5/position/switch-isolated', {
        category: 'linear',
        symbol,
        tradeMode,
        buyLeverage: String(leverage),
        sellLeverage: String(leverage),
      });
    } catch {
      // Bybit returns retCode 110026 when already in requested tradeMode — set leverage cleanly next
    }
    try {
      await this.privateRequest('POST', '/v5/position/set-leverage', {
        category: 'linear',
        symbol,
        buyLeverage: String(leverage),
        sellLeverage: String(leverage),
      });
    } catch {
      // Ignore leverage-not-modified error code
    }
  }

  public async ensureIsolatedMarginAndLeverage(
    symbol: TradingSymbol,
    leverage: number
  ): Promise<void> {
    return this.ensureMarginModeAndLeverage(symbol, leverage, 'ISOLATED');
  }

  public async placeOrder(params: {
    symbol: TradingSymbol;
    side: 'Buy' | 'Sell';
    orderType: 'Market' | 'Limit';
    qty: number;
    price?: number;
    stopLoss?: number;
    takeProfit?: number | null;
    tpslMode?: 'Partial' | 'Full';
    slTriggerBy?: 'MarkPrice' | 'LastPrice' | 'IndexPrice';
    tpOrderType?: 'Market' | 'Limit';
    tpLimitPrice?: number;
    reduceOnly?: boolean;
    postOnly?: boolean;
    orderLinkId: string;
  }): Promise<BybitOrderResult> {
    const body: Record<string, unknown> = {
      category: 'linear',
      symbol: params.symbol,
      side: params.side,
      orderType: params.orderType,
      qty: String(params.qty),
      positionIdx: 0,
      orderLinkId: params.orderLinkId,
      reduceOnly: Boolean(params.reduceOnly),
      timeInForce: params.postOnly ? 'PostOnly' : params.orderType === 'Market' ? 'IOC' : 'GTC',
    };
    if (params.price !== undefined && params.orderType === 'Limit') {
      body.price = String(params.price);
    }

    if (!params.reduceOnly && params.stopLoss !== undefined) {
      if ((params.tpslMode ?? 'Partial') === 'Partial') {
        Object.assign(
          body,
          buildPartialTpslPayload({
            qty: params.qty,
            stopLoss: params.stopLoss,
            takeProfit: params.takeProfit ?? null,
          })
        );
        body.slTriggerBy = params.slTriggerBy ?? 'MarkPrice';
        if (params.takeProfit !== undefined && params.takeProfit !== null && params.tpOrderType === 'Limit') {
          body.tpOrderType = 'Limit';
          body.tpLimitPrice = String(params.tpLimitPrice ?? params.takeProfit);
        }
      } else {
        body.stopLoss = String(params.stopLoss);
        body.tpslMode = 'Full';
        body.slOrderType = 'Market';
        body.slTriggerBy = params.slTriggerBy ?? 'MarkPrice';
        if (params.takeProfit !== undefined && params.takeProfit !== null) {
          body.takeProfit = String(params.takeProfit);
          if (params.tpOrderType === 'Limit') {
            body.tpOrderType = 'Limit';
            body.tpLimitPrice = String(params.tpLimitPrice ?? params.takeProfit);
          }
        }
      }
    }

    return this.privateRequest<BybitOrderResult>('POST', '/v5/order/create', body);
  }

  public async placeSpotMarketOrder(params: {
    symbol: TradingSymbol;
    side: 'Buy' | 'Sell';
    qty: number;
    marketUnit?: 'baseCoin' | 'quoteCoin';
    orderLinkId: string;
  }): Promise<BybitOrderResult> {
    const body: Record<string, unknown> = {
      category: 'spot',
      symbol: params.symbol,
      side: params.side,
      orderType: 'Market',
      qty: String(params.qty),
      marketUnit: params.marketUnit ?? (params.side === 'Buy' ? 'quoteCoin' : 'baseCoin'),
      orderLinkId: params.orderLinkId,
    };
    return this.privateRequest<BybitOrderResult>('POST', '/v5/order/create', body);
  }

  public async fetchSpotCollateralInfo(currency: string = 'BTC'): Promise<BybitSpotCollateralInfo | null> {
    interface RawCollateral {
      currency: string;
      collateralSwitch?: boolean;
      collateralRatio?: string;
      borrowAmount?: string;
      hourlyBorrowRate?: string;
    }
    const result = await this.privateRequest<{ list: RawCollateral[] }>(
      'GET',
      '/v5/spot-margin-trade/collateral',
      { currency }
    );
    const item = (result.list ?? []).find((c) => c.currency?.toUpperCase() === currency.toUpperCase()) ?? result.list?.[0];
    if (!item) return null;
    const collateralRatio = Number(item.collateralRatio ?? 0);
    const borrowAmount = Number(item.borrowAmount ?? 0);
    const hourlyBorrowRate = Number(item.hourlyBorrowRate ?? 0);
    const estimatedBorrowAprPct = Number.isFinite(hourlyBorrowRate) && hourlyBorrowRate >= 0
      ? Number((hourlyBorrowRate * 24 * 365 * 100).toFixed(2))
      : 0;
    return {
      currency: item.currency ?? currency,
      collateralSwitch: Boolean(item.collateralSwitch),
      collateralRatio: Number.isFinite(collateralRatio) ? collateralRatio : 0,
      borrowAmount: Number.isFinite(borrowAmount) ? borrowAmount : 0,
      hourlyBorrowRate: Number.isFinite(hourlyBorrowRate) ? hourlyBorrowRate : 0,
      estimatedBorrowAprPct,
    };
  }

  public async amendOrder(params: {
    symbol: TradingSymbol;
    orderId?: string;
    orderLinkId?: string;
    price?: number;
    qty?: number;
  }): Promise<BybitOrderResult> {
    const body: Record<string, unknown> = {
      category: 'linear',
      symbol: params.symbol,
    };
    if (params.orderId) body.orderId = params.orderId;
    if (params.orderLinkId) body.orderLinkId = params.orderLinkId;
    if (params.price !== undefined) body.price = String(params.price);
    if (params.qty !== undefined) body.qty = String(params.qty);
    return this.privateRequest<BybitOrderResult>('POST', '/v5/order/amend', body);
  }

  public async cancelOrder(params: {
    symbol: TradingSymbol;
    orderId?: string;
    orderLinkId?: string;
  }): Promise<void> {
    const body: Record<string, unknown> = {
      category: 'linear',
      symbol: params.symbol,
    };
    if (params.orderId) body.orderId = params.orderId;
    if (params.orderLinkId) body.orderLinkId = params.orderLinkId;
    await this.privateRequest('POST', '/v5/order/cancel', body);
  }

  public async cancelAllOrders(symbol?: TradingSymbol): Promise<void> {
    const params: Record<string, unknown> = { category: 'linear', settleCoin: 'USDT' };
    if (symbol) {
      params.symbol = symbol;
    }
    await this.privateRequest('POST', '/v5/order/cancel-all', params);
  }

  public async fetchRealtimeOrders(params?: {
    symbol?: TradingSymbol;
    orderId?: string;
    orderLinkId?: string;
    orderFilter?: 'Order' | 'StopOrder' | 'tpslOrder';
  }): Promise<BybitRealtimeOrder[]> {
    interface RawRealtimeOrder {
      orderId: string;
      orderLinkId: string;
      symbol: string;
      side: 'Buy' | 'Sell';
      orderStatus: string;
      qty: string;
      cumExecQty: string;
      leavesQty: string;
      avgPrice: string;
      price: string;
      stopOrderType: string;
      triggerPrice: string;
      reduceOnly: boolean;
    }
    const query: Record<string, unknown> = {
      category: 'linear',
      settleCoin: params?.symbol ? undefined : 'USDT',
      symbol: params?.symbol,
      orderId: params?.orderId,
      orderLinkId: params?.orderLinkId,
      orderFilter: params?.orderFilter,
    };
    const result = await this.privateRequest<{ list: RawRealtimeOrder[] }>(
      'GET',
      '/v5/order/realtime',
      query
    );
    const out: BybitRealtimeOrder[] = [];
    for (const item of result.list ?? []) {
      const symbol = asTradingSymbol(item.symbol);
      if (!symbol) continue;
      out.push({
        orderId: item.orderId,
        orderLinkId: item.orderLinkId ?? '',
        symbol,
        side: item.side,
        orderStatus: item.orderStatus,
        qty: Number(item.qty),
        cumExecQty: Number(item.cumExecQty ?? 0),
        leavesQty: Number(item.leavesQty ?? 0),
        avgPrice: item.avgPrice && Number(item.avgPrice) > 0 ? Number(item.avgPrice) : null,
        price: item.price && Number(item.price) > 0 ? Number(item.price) : null,
        stopOrderType: item.stopOrderType ?? '',
        triggerPrice:
          item.triggerPrice && Number(item.triggerPrice) > 0 ? Number(item.triggerPrice) : null,
        reduceOnly: Boolean(item.reduceOnly),
      });
    }
    return out;
  }

  public async setTradingStop(
    symbol: TradingSymbol,
    stopLoss: number,
    takeProfit: number | null,
    opts?: { tpslMode?: 'Partial' | 'Full'; size?: number }
  ): Promise<void> {
    const mode = opts?.tpslMode ?? (opts?.size && opts.size > 0 ? 'Partial' : 'Full');
    const body: Record<string, unknown> = {
      category: 'linear',
      symbol,
      positionIdx: 0,
    };
    if (mode === 'Partial' && opts?.size && opts.size > 0) {
      Object.assign(
        body,
        buildPartialTpslPayload({
          qty: opts.size,
          stopLoss,
          takeProfit,
        })
      );
    } else {
      body.tpslMode = 'Full';
      body.stopLoss = String(stopLoss);
      body.slOrderType = 'Market';
      if (takeProfit !== null) {
        body.takeProfit = String(takeProfit);
      }
    }
    await this.privateRequest('POST', '/v5/position/trading-stop', body);
  }

  public async fetchOpenPositions(): Promise<BybitPositionSnapshot[]> {
    interface RawPos {
      symbol: string;
      side: 'Buy' | 'Sell' | 'None';
      size: string;
      avgPrice: string;
      markPrice: string;
      leverage: string;
      stopLoss: string;
      takeProfit: string;
      unrealisedPnl: string;
    }
    const result = await this.privateRequest<{ list: RawPos[] }>('GET', '/v5/position/list', {
      category: 'linear',
      settleCoin: 'USDT',
    });
    const out: BybitPositionSnapshot[] = [];
    for (const p of result.list ?? []) {
      const symbol = asTradingSymbol(p.symbol);
      if (!symbol || Number(p.size) <= 0 || p.side === 'None') continue;
      out.push({
        symbol,
        side: p.side,
        size: Number(p.size),
        avgPrice: Number(p.avgPrice),
        markPrice: Number(p.markPrice),
        leverage: Number(p.leverage),
        stopLoss: p.stopLoss && Number(p.stopLoss) > 0 ? Number(p.stopLoss) : null,
        takeProfit: p.takeProfit && Number(p.takeProfit) > 0 ? Number(p.takeProfit) : null,
        unrealisedPnl: Number(p.unrealisedPnl),
      });
    }
    return out;
  }

  public async fetchWalletBalance(): Promise<BybitWalletBalance> {
    interface RawCoin {
      coin: string;
      equity: string;
      availableToWithdraw?: string;
      walletBalance: string;
      borrowAmount?: string;
      usdValue?: string;
      collateralSwitch?: boolean;
    }
    interface RawAccount {
      totalEquity: string;
      totalAvailableBalance: string;
      totalMarginBalance: string;
      coin?: RawCoin[];
    }
    const result = await this.privateRequest<{ list: RawAccount[] }>(
      'GET',
      '/v5/account/wallet-balance',
      {
        accountType: 'UNIFIED',
      }
    );
    const acct = result.list?.[0];
    const coins: BybitCoinWalletBalance[] = (acct?.coin ?? []).map((c) => ({
      coin: c.coin,
      walletBalance: Number(c.walletBalance ?? 0) || 0,
      equity: Number(c.equity ?? 0) || 0,
      borrowAmount: Math.max(0, Number(c.borrowAmount ?? 0) || 0),
      usdValue: Number(c.usdValue ?? 0) || 0,
      availableToWithdraw: Number(c.availableToWithdraw ?? 0) || 0,
      collateralSwitch: c.collateralSwitch,
    }));

    const usdtCoin = coins.find((c) => c.coin === 'USDT');
    const btcCoin = coins.find((c) => c.coin === 'BTC');
    const totalEquityUsdt = Number(acct?.totalEquity ?? usdtCoin?.equity ?? 0);
    const availableBalanceUsdt = Number(
      acct?.totalAvailableBalance ?? usdtCoin?.availableToWithdraw ?? usdtCoin?.walletBalance ?? 0
    );
    const totalMarginBalanceUsdt = Number(acct?.totalMarginBalance ?? totalEquityUsdt);

    const usdtWalletBalance = usdtCoin?.walletBalance ?? 0;
    const usdtBorrowBalance = Math.max(
      usdtCoin?.borrowAmount ?? 0,
      usdtWalletBalance < 0 ? Math.abs(usdtWalletBalance) : 0
    );
    const btcSpotQty = Math.max(0, btcCoin?.walletBalance ?? 0);
    const btcSpotValueUsdt = Math.max(0, btcCoin?.usdValue ?? 0);

    let collateralValueRatio: number | null = null;
    let estimatedBorrowAprPct: number | null = null;
    if (btcSpotQty > 0 || usdtBorrowBalance > 0) {
      const [btcCollat, usdtCollat] = await Promise.all([
        this.fetchSpotCollateralInfo('BTC').catch(() => null),
        this.fetchSpotCollateralInfo('USDT').catch(() => null),
      ]);
      if (btcCollat && btcCollat.collateralRatio > 0) {
        collateralValueRatio = btcCollat.collateralRatio;
      } else if (totalEquityUsdt > 0 && btcSpotValueUsdt > 0) {
        collateralValueRatio = Number(Math.min(1, btcSpotValueUsdt / totalEquityUsdt).toFixed(4));
      }
      if (usdtCollat && usdtCollat.estimatedBorrowAprPct >= 0) {
        estimatedBorrowAprPct = usdtCollat.estimatedBorrowAprPct;
      }
    }

    return {
      totalEquityUsdt: Number(totalEquityUsdt.toFixed(2)),
      availableBalanceUsdt: Number(availableBalanceUsdt.toFixed(2)),
      totalMarginBalanceUsdt: Number(totalMarginBalanceUsdt.toFixed(2)),
      coins,
      btcSpotQty: Number(btcSpotQty.toFixed(6)),
      btcSpotValueUsdt: Number(btcSpotValueUsdt.toFixed(2)),
      collateralValueRatio,
      usdtWalletBalance: Number(usdtWalletBalance.toFixed(2)),
      usdtBorrowBalance: Number(usdtBorrowBalance.toFixed(2)),
      estimatedBorrowAprPct,
      timestamp: Date.now(),
    };
  }

  public connectPublicWs(symbols: readonly TradingSymbol[]): void {
    this.stopped = false;
    this.closePublicWs();

    const ws = new WebSocket(this.getPublicWsUrl());
    this.publicWs = ws;

    ws.on('open', () => {
      this.callbacks.onWsHealthChange({ publicWsConnected: true });
      this.callbacks.onLog('INFO', 'BybitWS', `Connected to ${this.getPublicWsUrl()}`);

      const topics: string[] = [];
      for (const symbol of symbols) {
        topics.push(`tickers.${symbol}`);
        topics.push(`orderbook.1.${symbol}`);
        topics.push(`kline.240.${symbol}`);
        topics.push(`kline.D.${symbol}`);
        if (symbol === 'BTCUSDT') {
          topics.push(`kline.720.${symbol}`);
        }
      }
      // Bybit v5 caps subscribe args at 10 topics per message
      for (let i = 0; i < topics.length; i += 10) {
        ws.send(JSON.stringify({ op: 'subscribe', args: topics.slice(i, i + 10) }));
      }

      this.publicPingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ op: 'ping' }));
        }
      }, 20_000);
    });

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as {
          topic?: string;
          data?: Record<string, unknown> | Array<Record<string, unknown>>;
        };
        if (!msg.topic || !msg.data) {
          return;
        }
        if (msg.topic.startsWith('tickers.') && !Array.isArray(msg.data)) {
          const sym = asTradingSymbol(msg.topic.replace('tickers.', ''));
          if (!sym) return;
          const lastPrice = Number(msg.data.lastPrice);
          const pcnt = Number(msg.data.price24hPcnt ?? 0) * 100;
          const fundingRate = msg.data.fundingRate !== undefined ? Number(msg.data.fundingRate) : undefined;
          const fundingIntervalHour =
            msg.data.fundingIntervalHour !== undefined ? Number(msg.data.fundingIntervalHour) : undefined;
          const turnover24h = msg.data.turnover24h !== undefined ? Number(msg.data.turnover24h) : undefined;
          if (Number.isFinite(lastPrice) && lastPrice > 0) {
            this.callbacks.onTicker({
              symbol: sym,
              lastPrice,
              price24hPcnt: Number.isFinite(pcnt) ? pcnt : 0,
              fundingRate: fundingRate !== undefined && Number.isFinite(fundingRate) ? fundingRate : undefined,
              fundingIntervalHour:
                fundingIntervalHour !== undefined && Number.isFinite(fundingIntervalHour) && fundingIntervalHour > 0
                  ? Math.round(fundingIntervalHour)
                  : undefined,
              turnover24h: turnover24h !== undefined && Number.isFinite(turnover24h) ? turnover24h : undefined,
              timestamp: Date.now(),
            });
          }
        } else if (msg.topic.startsWith('orderbook.1.') && !Array.isArray(msg.data)) {
          const sym = asTradingSymbol(msg.topic.replace('orderbook.1.', ''));
          if (!sym) return;
          const bids = msg.data.b as Array<[string, string]> | undefined;
          const asks = msg.data.a as Array<[string, string]> | undefined;
          const bestBid = bids?.[0];
          const bestAsk = asks?.[0];
          const bidPrice = bestBid ? Number(bestBid[0]) : NaN;
          const bidSize = bestBid ? Number(bestBid[1]) : NaN;
          const askPrice = bestAsk ? Number(bestAsk[0]) : NaN;
          const askSize = bestAsk ? Number(bestAsk[1]) : NaN;
          if (
            Number.isFinite(bidPrice) &&
            bidPrice > 0 &&
            Number.isFinite(askPrice) &&
            askPrice > 0 &&
            askPrice >= bidPrice
          ) {
            this.callbacks.onOrderbook?.({
              symbol: sym,
              bidPrice,
              bidSize: Number.isFinite(bidSize) && bidSize >= 0 ? bidSize : 0,
              askPrice,
              askSize: Number.isFinite(askSize) && askSize >= 0 ? askSize : 0,
              timestamp: Date.now(),
            });
          }
        } else if (msg.topic.startsWith('kline.') && Array.isArray(msg.data)) {
          const parts = msg.topic.split('.');
          const tf = this.bybitIntervalToTimeframe(parts[1]);
          const sym = asTradingSymbol(parts[2]);
          if (!tf || !sym) return;
          for (const item of msg.data) {
            this.callbacks.onKline({
              symbol: sym,
              timeframe: tf,
              openTime: Number(item.start),
              closeTime: Number(item.end),
              open: Number(item.open),
              high: Number(item.high),
              low: Number(item.low),
              close: Number(item.close),
              volume: Number(item.volume),
              confirmed: Boolean(item.confirm),
            });
          }
        }
      } catch {
        // Ignore malformed frames
      }
    });

    ws.on('close', () => {
      this.callbacks.onWsHealthChange({ publicWsConnected: false });
      this.clearPublicPing();
      if (!this.stopped) {
        this.reconnectCount += 1;
        this.callbacks.onWsHealthChange({ reconnectCount: this.reconnectCount });
        const backoff = Math.min(30_000, 2000 * Math.pow(2, Math.min(4, this.reconnectCount)));
        this.reconnectTimer = setTimeout(() => this.connectPublicWs(symbols), backoff);
      }
    });

    ws.on('error', (err) => {
      this.callbacks.onLog('WARN', 'BybitWS', `Public WS error: ${err.message}`);
    });
  }

  public connectPrivateWs(): void {
    if (this.mode === 'PAPER' || !this.apiKey || !this.apiSecret) {
      this.callbacks.onWsHealthChange({
        privateWsConnected: false,
        privateWsAuthenticated: false,
      });
      return;
    }
    this.stopped = false;
    this.closePrivateWs();
    const ws = new WebSocket(this.getPrivateWsUrl());
    this.privateWs = ws;

    ws.on('open', () => {
      this.callbacks.onWsHealthChange({
        privateWsConnected: true,
        privateWsAuthenticated: false,
      });
      // Strict Bybit V5 execution order: authenticate first, await success ack, THEN subscribe
      const expires = Date.now() + this.clockSkewMs + 10_000;
      const signature = crypto
        .createHmac('sha256', this.apiSecret)
        .update(`GET/realtime${expires}`)
        .digest('hex');
      ws.send(JSON.stringify({ op: 'auth', args: [this.apiKey, expires, signature] }));

      this.privatePingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ op: 'ping' }));
        }
      }, 20_000);
    });

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as {
          op?: string;
          success?: boolean;
          ret_msg?: string;
          topic?: string;
          data?: Array<Record<string, unknown>>;
        };

        if (msg.op === 'auth') {
          if (msg.success) {
            this.callbacks.onWsHealthChange({
              privateWsConnected: true,
              privateWsAuthenticated: true,
              lastPrivateEventAt: Date.now(),
            });
            ws.send(
              JSON.stringify({
                op: 'subscribe',
                args: ['position', 'execution', 'order', 'wallet'],
              })
            );
            this.callbacks.onLog(
              'INFO',
              'BybitPrivateWS',
              `Authenticated private WS (${this.mode}) and subscribed to position/execution/order/wallet`
            );
            if (this.privateReconnectCount > 0) {
              this.privateListeners.onPrivateReconnected?.();
            }
          } else {
            this.callbacks.onWsHealthChange({ privateWsAuthenticated: false });
            this.callbacks.onLog(
              'ERROR',
              'BybitPrivateWS',
              `Private WS authentication rejected: ${msg.ret_msg ?? 'invalid credentials'}`
            );
            ws.close();
          }
          return;
        }

        if (!msg.topic || !Array.isArray(msg.data)) {
          return;
        }

        const now = Date.now();
        this.callbacks.onWsHealthChange({ lastPrivateEventAt: now });

        if (msg.topic === 'order' || msg.topic === 'order.linear') {
          for (const item of msg.data) {
            const symbol = asTradingSymbol(item.symbol);
            if (!symbol) continue;
            this.privateListeners.onPrivateOrder?.({
              orderId: String(item.orderId ?? ''),
              orderLinkId: String(item.orderLinkId ?? ''),
              symbol,
              side: item.side === 'Sell' ? 'Sell' : 'Buy',
              orderStatus: String(item.orderStatus ?? ''),
              qty: Number(item.qty ?? 0),
              cumExecQty: Number(item.cumExecQty ?? 0),
              leavesQty: Number(item.leavesQty ?? 0),
              avgPrice: item.avgPrice && Number(item.avgPrice) > 0 ? Number(item.avgPrice) : null,
              price: item.price && Number(item.price) > 0 ? Number(item.price) : null,
              stopOrderType: String(item.stopOrderType ?? ''),
              reduceOnly: Boolean(item.reduceOnly),
              updatedTime: Number(item.updatedTime ?? now),
            });
          }
        } else if (msg.topic === 'execution' || msg.topic === 'execution.linear') {
          for (const item of msg.data) {
            const symbol = asTradingSymbol(item.symbol);
            if (!symbol) continue;
            this.privateListeners.onPrivateExecution?.({
              execId: String(item.execId ?? ''),
              orderId: String(item.orderId ?? ''),
              orderLinkId: String(item.orderLinkId ?? ''),
              symbol,
              side: item.side === 'Sell' ? 'Sell' : 'Buy',
              execType: String(item.execType ?? 'Trade'),
              execQty: Number(item.execQty ?? 0),
              execPrice: Number(item.execPrice ?? 0),
              execFee: Number(item.execFee ?? 0),
              feeRate: Number(item.feeRate ?? 0),
              isMaker: Boolean(item.isMaker),
              stopOrderType: String(item.stopOrderType ?? ''),
              closedSize: Number(item.closedSize ?? 0),
              execTime: Number(item.execTime ?? now),
            });
          }
        } else if (msg.topic === 'position' || msg.topic === 'position.linear') {
          for (const item of msg.data) {
            const symbol = asTradingSymbol(item.symbol);
            if (!symbol) continue;
            const rawSide = String(item.side ?? 'None');
            const side: 'Buy' | 'Sell' | 'None' =
              rawSide === 'Buy' ? 'Buy' : rawSide === 'Sell' ? 'Sell' : 'None';
            this.privateListeners.onPrivatePosition?.({
              symbol,
              side,
              size: Number(item.size ?? 0),
              avgPrice: Number(item.entryPrice ?? item.avgPrice ?? 0),
              markPrice: Number(item.markPrice ?? 0),
              leverage: Number(item.leverage ?? 1),
              stopLoss: item.stopLoss && Number(item.stopLoss) > 0 ? Number(item.stopLoss) : null,
              takeProfit:
                item.takeProfit && Number(item.takeProfit) > 0 ? Number(item.takeProfit) : null,
              unrealisedPnl: Number(item.unrealisedPnl ?? 0),
            });
          }
        } else if (msg.topic === 'wallet') {
          for (const acct of msg.data) {
            const totalEquity = Number(acct.totalEquity ?? 0);
            const availableBalance = Number(acct.totalAvailableBalance ?? 0);
            const marginBalance = Number(acct.totalMarginBalance ?? totalEquity);
            const rawCoins = Array.isArray(acct.coin) ? (acct.coin as Array<Record<string, unknown>>) : [];
            const coins: BybitCoinWalletBalance[] = rawCoins.map((c) => ({
              coin: String(c.coin ?? ''),
              walletBalance: Number(c.walletBalance ?? 0) || 0,
              equity: Number(c.equity ?? 0) || 0,
              borrowAmount: Math.max(0, Number(c.borrowAmount ?? 0) || 0),
              usdValue: Number(c.usdValue ?? 0) || 0,
              availableToWithdraw: Number(c.availableToWithdraw ?? 0) || 0,
            }));
            const usdtCoin = coins.find((c) => c.coin === 'USDT');
            const btcCoin = coins.find((c) => c.coin === 'BTC');
            const usdtWalletBalance = usdtCoin?.walletBalance ?? 0;
            const usdtBorrowBalance = Math.max(
              usdtCoin?.borrowAmount ?? 0,
              usdtWalletBalance < 0 ? Math.abs(usdtWalletBalance) : 0
            );
            const btcSpotQty = Math.max(0, btcCoin?.walletBalance ?? 0);
            const btcSpotValueUsdt = Math.max(0, btcCoin?.usdValue ?? 0);
            if (Number.isFinite(totalEquity) && totalEquity > 0) {
              this.privateListeners.onPrivateWallet?.({
                totalEquityUsdt: Number(totalEquity.toFixed(2)),
                availableBalanceUsdt: Number(availableBalance.toFixed(2)),
                totalMarginBalanceUsdt: Number(marginBalance.toFixed(2)),
                coins,
                btcSpotQty: Number(btcSpotQty.toFixed(6)),
                btcSpotValueUsdt: Number(btcSpotValueUsdt.toFixed(2)),
                usdtWalletBalance: Number(usdtWalletBalance.toFixed(2)),
                usdtBorrowBalance: Number(usdtBorrowBalance.toFixed(2)),
                timestamp: now,
              });
            }
          }
        }
      } catch {
        // Ignore malformed private WS frames
      }
    });

    ws.on('close', () => {
      this.callbacks.onWsHealthChange({
        privateWsConnected: false,
        privateWsAuthenticated: false,
      });
      this.clearPrivatePing();
      if (!this.stopped && this.mode !== 'PAPER') {
        this.privateReconnectCount += 1;
        this.callbacks.onWsHealthChange({ privateReconnectCount: this.privateReconnectCount });
        const backoff = Math.min(30_000, 2000 * Math.pow(2, Math.min(4, this.privateReconnectCount)));
        this.callbacks.onLog(
          'WARN',
          'BybitPrivateWS',
          `Private WS disconnected; reconnecting in ${Math.round(backoff / 1000)}s (attempt ${this.privateReconnectCount})`
        );
        this.privateReconnectTimer = setTimeout(() => this.connectPrivateWs(), backoff);
      }
    });

    ws.on('error', (err) => {
      this.callbacks.onLog('WARN', 'BybitPrivateWS', `Private WS error: ${err.message}`);
    });
  }

  private clearPublicPing(): void {
    if (this.publicPingTimer) {
      clearInterval(this.publicPingTimer);
      this.publicPingTimer = null;
    }
  }

  private clearPrivatePing(): void {
    if (this.privatePingTimer) {
      clearInterval(this.privatePingTimer);
      this.privatePingTimer = null;
    }
  }

  private closePublicWs(): void {
    this.clearPublicPing();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.publicWs) {
      this.publicWs.removeAllListeners();
      this.publicWs.terminate();
      this.publicWs = null;
    }
  }

  private closePrivateWs(): void {
    this.clearPrivatePing();
    if (this.privateReconnectTimer) {
      clearTimeout(this.privateReconnectTimer);
      this.privateReconnectTimer = null;
    }
    if (this.privateWs) {
      this.privateWs.removeAllListeners();
      this.privateWs.terminate();
      this.privateWs = null;
    }
  }

  public disconnect(): void {
    this.stopped = true;
    this.closePublicWs();
    this.closePrivateWs();
    this.callbacks.onWsHealthChange({
      publicWsConnected: false,
      privateWsConnected: false,
      privateWsAuthenticated: false,
    });
  }
}
