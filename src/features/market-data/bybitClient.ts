import crypto from 'crypto';
import WebSocket from 'ws';
import {
  SUPPORTED_TRADING_SYMBOLS,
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

export interface BybitWalletBalance {
  totalEquityUsdt: number;
  availableBalanceUsdt: number;
  totalMarginBalanceUsdt: number;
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

const VALID_SYMBOLS = new Set<string>(SUPPORTED_TRADING_SYMBOLS);

function asTradingSymbol(sym: unknown): TradingSymbol | null {
  const s = String(sym ?? '');
  return VALID_SYMBOLS.has(s) ? (s as TradingSymbol) : null;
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

  public async fetchInstrumentsInfo(symbols: readonly TradingSymbol[]): Promise<InstrumentInfo[]> {
    interface RawInstrument {
      symbol: string;
      lotSizeFilter: { qtyStep: string; minOrderQty: string };
      priceFilter: { tickSize: string };
      leverageFilter: { maxLeverage: string };
    }
    const result = await this.publicGet<{ list: RawInstrument[] }>('/v5/market/instruments-info', {
      category: 'linear',
    });
    const wanted = new Set<string>(symbols);
    return result.list
      .filter((item) => wanted.has(item.symbol))
      .map((item) => ({
        symbol: item.symbol as TradingSymbol,
        qtyStep: Number(item.lotSizeFilter.qtyStep),
        minOrderQty: Number(item.lotSizeFilter.minOrderQty),
        tickSize: Number(item.priceFilter.tickSize),
        maxLeverage: Number(item.leverageFilter.maxLeverage),
      }));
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
    interface RawTicker {
      symbol: string;
      lastPrice: string;
      price24hPcnt: string;
    }
    const result = await this.publicGet<{ list: RawTicker[] }>('/v5/market/tickers', {
      category: 'linear',
    });
    const wanted = new Set<string>(symbols);
    const now = Date.now();
    return result.list
      .filter((t) => wanted.has(t.symbol))
      .map((t) => ({
        symbol: t.symbol as TradingSymbol,
        lastPrice: Number(t.lastPrice),
        price24hPcnt: Number(t.price24hPcnt) * 100,
        timestamp: now,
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

  public async ensureIsolatedMarginAndLeverage(
    symbol: TradingSymbol,
    leverage: number
  ): Promise<void> {
    try {
      await this.privateRequest('POST', '/v5/position/switch-isolated', {
        category: 'linear',
        symbol,
        tradeMode: 1,
        buyLeverage: String(leverage),
        sellLeverage: String(leverage),
      });
    } catch {
      // Bybit returns retCode 110026 when already isolated — set leverage cleanly next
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

  public async placeOrder(params: {
    symbol: TradingSymbol;
    side: 'Buy' | 'Sell';
    orderType: 'Market' | 'Limit';
    qty: number;
    price?: number;
    stopLoss?: number;
    takeProfit?: number | null;
    tpslMode?: 'Partial' | 'Full';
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
      } else {
        body.stopLoss = String(params.stopLoss);
        body.tpslMode = 'Full';
        body.slOrderType = 'Market';
        if (params.takeProfit !== undefined && params.takeProfit !== null) {
          body.takeProfit = String(params.takeProfit);
        }
      }
    }

    return this.privateRequest<BybitOrderResult>('POST', '/v5/order/create', body);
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
        coin: 'USDT',
      }
    );
    const acct = result.list?.[0];
    const usdtCoin = acct?.coin?.find((c) => c.coin === 'USDT');
    const totalEquityUsdt = Number(acct?.totalEquity ?? usdtCoin?.equity ?? 0);
    const availableBalanceUsdt = Number(
      acct?.totalAvailableBalance ?? usdtCoin?.availableToWithdraw ?? usdtCoin?.walletBalance ?? 0
    );
    const totalMarginBalanceUsdt = Number(acct?.totalMarginBalance ?? totalEquityUsdt);

    return {
      totalEquityUsdt: Number(totalEquityUsdt.toFixed(2)),
      availableBalanceUsdt: Number(availableBalanceUsdt.toFixed(2)),
      totalMarginBalanceUsdt: Number(totalMarginBalanceUsdt.toFixed(2)),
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
        if (symbol === 'BTCUSDT') {
          topics.push(`kline.720.${symbol}`);
        }
      }
      ws.send(JSON.stringify({ op: 'subscribe', args: topics }));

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
          if (Number.isFinite(lastPrice) && lastPrice > 0) {
            this.callbacks.onTicker({
              symbol: sym,
              lastPrice,
              price24hPcnt: Number.isFinite(pcnt) ? pcnt : 0,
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
            if (Number.isFinite(totalEquity) && totalEquity > 0) {
              this.privateListeners.onPrivateWallet?.({
                totalEquityUsdt: Number(totalEquity.toFixed(2)),
                availableBalanceUsdt: Number(availableBalance.toFixed(2)),
                totalMarginBalanceUsdt: Number(marginBalance.toFixed(2)),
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
