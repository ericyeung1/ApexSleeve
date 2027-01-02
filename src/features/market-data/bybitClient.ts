import crypto from 'crypto';
import WebSocket from 'ws';
import {
  type Candle,
  type InstrumentInfo,
  type Timeframe,
  type TradingMode,
  type TradingSymbol,
} from '../../../shared/schemas/trading';
import { floorToStep, getStepDecimals } from '../../../shared/utils/math';
import {
  bybitIntervalToTimeframe as mapBybitIntervalToTimeframe,
  timeframeToBybitInterval as mapTimeframeToBybitInterval,
  timeframeToMs,
} from '../../../shared/utils/timeframes';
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

export interface BybitSpotInstrumentInfo {
  symbol: TradingSymbol;
  basePrecision: number;
  quotePrecision: number;
  minOrderQty: number;
  minOrderAmt: number;
  maxOrderAmt: number;
}

export interface BybitLinearInstrument extends InstrumentInfo {
  launchTime: number;
  fundingIntervalHour: number;
  deliveryTime: number;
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
  accountImRatePct?: number | null;
  accountMmRatePct?: number | null;
  totalMaintenanceMarginUsdt?: number | null;
  /** True when emitted from Private WS delta updates (coins array may omit unchanged assets). */
  isPartial?: boolean;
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

export type BybitAccountMarginMode =
  | 'REGULAR_MARGIN'
  | 'ISOLATED_MARGIN'
  | 'PORTFOLIO_MARGIN';

export interface BybitAccountSettingResult {
  ok: boolean;
  changed: boolean;
  skipped: boolean;
  message: string;
}

class BybitRequestError extends Error {
  public readonly httpStatus?: number;
  public readonly retCode?: number;
  public readonly retMsg?: string;
  public readonly nonRetryable: boolean;

  constructor(
    message: string,
    opts?: {
      httpStatus?: number;
      retCode?: number;
      retMsg?: string;
      nonRetryable?: boolean;
    }
  ) {
    super(message);
    this.name = 'BybitRequestError';
    this.httpStatus = opts?.httpStatus;
    this.retCode = opts?.retCode;
    this.retMsg = opts?.retMsg;
    this.nonRetryable = Boolean(opts?.nonRetryable);
  }
}

const DEFAULT_COLLATERAL_COINS = new Set(['USDT', 'USDC']);

function isBybitAlreadySetError(retCode: number | undefined, message: string): boolean {
  if (retCode !== undefined && (retCode === 110025 || retCode === 110026 || retCode === 110043)) {
    return true;
  }
  return /already|not modified|no modification|no need to modify|same margin mode|same mode/i.test(
    message
  );
}

function isBybitDemoBenignSettingError(
  mode: TradingMode,
  retCode: number | undefined,
  message: string
): boolean {
  if (mode !== 'DEMO') return false;
  if (retCode === 10032 || retCode === 170007 || retCode === 110090) {
    return true;
  }
  return /demo|not support|unsupported|not allowed in demo|unified trading account/i.test(message);
}

export function isBybitSymbolUnavailableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const retCode = err instanceof BybitRequestError ? err.retCode : undefined;
  if (retCode === 110001 || retCode === 110075 || retCode === 10029) {
    return true;
  }
  if (
    retCode === 10001 &&
    /symbol|instrument|contract|not exist|invalid|unsupported|not open/i.test(msg)
  ) {
    return true;
  }
  return /symbol.*(invalid|not found|not exist|not supported|unavailable|delist)|instrument.*(not found|invalid)|contract.*not exist/i.test(
    msg
  );
}

export function roundDownToStep(value: number, step: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return floorToStep(value, step);
}

export function formatOrderNumber(value: number, step?: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (step && Number.isFinite(step) && step > 0) {
    const decimals = getStepDecimals(step);
    const rounded = roundDownToStep(value, step);
    return rounded.toFixed(decimals).replace(/\.?0+$/, '') || '0';
  }
  return value.toFixed(8).replace(/\.?0+$/, '') || '0';
}

export function formatBybitNumber(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  // Prevent JavaScript scientific notation (e.g. 5e-7) which Bybit V5 rejects with 10001
  return value.toFixed(10).replace(/\.?0+$/, '') || '0';
}

const DEFAULT_PUBLIC_WS_CORE_SYMBOLS = new Set<string>(['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'DOGEUSDT']);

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
  /^(AAPL|TSLA|NVDA|MSFT|AMZN|GOOG|GOOGL|META|NFLX|AMD|INTC|COIN|MSTR|SPY|QQQ|IWM|GLD|SLV|SOXL|SOXS|SKHYNIX|MU|SNDK|SNXX|SPCX)$/,
];

export function isTradFiSymbolType(symbolType?: string): boolean {
  const t = String(symbolType ?? '').trim().toLowerCase();
  return t.length > 0 && t !== 'innovation';
}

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
  private publicSubscribedSymbols = new Set<TradingSymbol>();
  private publicSubscribedTimeframes = new Set<Timeframe>(['4H', '1D']);
  private spotInstrumentCache = new Map<string, BybitSpotInstrumentInfo>();
  private cachedAccountMarginMode: { mode: BybitAccountMarginMode | null; fetchedAt: number } | null =
    null;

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

  public getMode(): TradingMode {
    return this.mode;
  }

  public setMode(mode: TradingMode): void {
    this.mode = mode;
    this.cachedAccountMarginMode = null;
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
    this.cachedAccountMarginMode = null;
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

  public getPublicRestBaseUrl(): string {
    return this.mode === 'TESTNET'
      ? 'https://api-testnet.bybit.com'
      : 'https://api.bybit.com';
  }

  public getPrivateRestBaseUrl(): string {
    if (this.mode === 'TESTNET') {
      return 'https://api-testnet.bybit.com';
    }
    if (this.mode === 'DEMO') {
      return 'https://api-demo.bybit.com';
    }
    return 'https://api.bybit.com';
  }

  public getRestBaseUrl(): string {
    return this.getPrivateRestBaseUrl();
  }

  public getPublicWsUrl(): string {
    return this.mode === 'TESTNET'
      ? 'wss://stream-testnet.bybit.com/v5/public/linear'
      : 'wss://stream.bybit.com/v5/public/linear';
  }

  public getPrivateWsUrl(): string {
    if (this.mode === 'TESTNET') {
      return 'wss://stream-testnet.bybit.com/v5/private';
    }
    if (this.mode === 'DEMO') {
      return 'wss://stream-demo.bybit.com/v5/private';
    }
    return 'wss://stream.bybit.com/v5/private';
  }

  public timeframeToBybitInterval(tf: Timeframe): string {
    return mapTimeframeToBybitInterval(tf);
  }

  public bybitIntervalToTimeframe(interval: string): Timeframe | null {
    return mapBybitIntervalToTimeframe(interval);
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

  private formatHttpErrorSnippet(rawText: string, maxLen: number = 200): string {
    let normalized = rawText.replace(/\s+/g, ' ').trim();
    if (!normalized) return '';
    if (this.apiKey && this.apiKey.length >= 4) {
      normalized = normalized.split(this.apiKey).join('[REDACTED]');
    }
    if (this.apiSecret && this.apiSecret.length >= 4) {
      normalized = normalized.split(this.apiSecret).join('[REDACTED]');
    }
    if (normalized.length > maxLen) {
      return `${normalized.slice(0, maxLen - 3)}...`;
    }
    return normalized;
  }

  private async requestWithBackoff<T>(fn: () => Promise<T>, maxRetries: number = 3): Promise<T> {
    let attempt = 0;
    let delayMs = 350;
    while (true) {
      try {
        return await fn();
      } catch (err) {
        if (err instanceof BybitRequestError && err.nonRetryable) {
          throw err;
        }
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
    const url = `${this.getPublicRestBaseUrl()}${endpoint}${query ? `?${query}` : ''}`;

    return this.requestWithBackoff(async () => {
      const response = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(7000),
      });
      if (!response.ok) {
        const errBody = await response.text().catch(() => '');
        const snippet = this.formatHttpErrorSnippet(errBody, 200);
        const nonRetryable =
          response.status === 400 ||
          response.status === 401 ||
          response.status === 403 ||
          response.status === 404;
        throw new BybitRequestError(
          `Bybit HTTP ${response.status} on ${endpoint}${snippet ? `: ${snippet}` : ''}`,
          { httpStatus: response.status, nonRetryable }
        );
      }
      const body = (await response.json()) as BybitApiResponse<T>;
      if (body.retCode !== 0) {
        const isRateLimit = body.retCode === 10006 || body.retCode === 10018;
        throw new BybitRequestError(`Bybit API error ${body.retCode}: ${body.retMsg}`, {
          retCode: body.retCode,
          retMsg: body.retMsg,
          nonRetryable: !isRateLimit,
        });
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
      let url = `${this.getPrivateRestBaseUrl()}${endpoint}`;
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
        const errBody = await response.text().catch(() => '');
        const snippet = this.formatHttpErrorSnippet(errBody, 200);
        const nonRetryable =
          response.status === 400 ||
          response.status === 401 ||
          response.status === 403 ||
          response.status === 404;
        throw new BybitRequestError(
          `Bybit private HTTP ${response.status} on ${endpoint}${snippet ? `: ${snippet}` : ''}`,
          { httpStatus: response.status, nonRetryable }
        );
      }
      const parsed = (await response.json()) as BybitApiResponse<T>;
      if (parsed.retCode !== 0) {
        const isRateLimit = parsed.retCode === 10006 || parsed.retCode === 10018;
        throw new BybitRequestError(`Bybit private error ${parsed.retCode}: ${parsed.retMsg}`, {
          retCode: parsed.retCode,
          retMsg: parsed.retMsg,
          nonRetryable: !isRateLimit,
        });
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
      symbolType?: string;
      quoteCoin?: string;
      launchTime?: string;
      deliveryTime?: string;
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
        if (excludeTradFi && (isTradFiSymbolType(item.symbolType) || isTradFiOrNonCryptoSymbol(sym))) continue;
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
        const deliveryTime = Number(item.deliveryTime ?? 0);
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
          deliveryTime: Number.isFinite(deliveryTime) && deliveryTime > 0 ? deliveryTime : 0,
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
        deliveryTime: item.deliveryTime > 0 ? item.deliveryTime : undefined,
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
    const intervalMs = timeframeToMs(timeframe);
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

  private async fetchAccountMarginMode(): Promise<BybitAccountMarginMode | null> {
    const now = Date.now();
    if (this.cachedAccountMarginMode && now - this.cachedAccountMarginMode.fetchedAt < 5 * 60_000) {
      return this.cachedAccountMarginMode.mode;
    }
    try {
      const info = await this.privateRequest<{ marginMode?: string }>(
        'GET',
        '/v5/account/info',
        {}
      );
      const raw = String(info?.marginMode ?? '').trim().toUpperCase();
      const mode: BybitAccountMarginMode | null =
        raw === 'PORTFOLIO_MARGIN' || raw === 'REGULAR_MARGIN' || raw === 'ISOLATED_MARGIN'
          ? raw
          : null;
      this.cachedAccountMarginMode = { mode, fetchedAt: now };
      return mode;
    } catch {
      return null;
    }
  }

  public async ensureMarginModeAndLeverage(
    symbol: TradingSymbol,
    leverage: number,
    marginMode: 'CROSS' | 'ISOLATED' = 'ISOLATED'
  ): Promise<void> {
    const safeLeverage = Math.max(1, Math.floor(Number.isFinite(leverage) ? leverage : 1));
    const tradeMode = marginMode === 'ISOLATED' ? 1 : 0;
    try {
      await this.privateRequest('POST', '/v5/position/switch-isolated', {
        category: 'linear',
        symbol,
        tradeMode,
        buyLeverage: String(safeLeverage),
        sellLeverage: String(safeLeverage),
      });
    } catch (err) {
      const retCode = err instanceof BybitRequestError ? err.retCode : undefined;
      const msg = err instanceof Error ? err.message : String(err ?? '');
      if (retCode === 100028) {
        if (this.mode === 'DEMO') {
          this.callbacks.onLog(
            'WARN',
            'BybitClient',
            `[${symbol}] switch-isolated returned 100028 ("Unified account is forbidden") in DEMO mode; ignoring as benign for Demo UTA and proceeding with set-leverage`
          );
        } else {
          const accountMarginMode = await this.fetchAccountMarginMode();
          if (accountMarginMode === 'PORTFOLIO_MARGIN') {
            this.callbacks.onLog(
              'INFO',
              'BybitClient',
              `[${symbol}] switch-isolated returned 100028 on confirmed PORTFOLIO_MARGIN UTA account; ignoring as benign and proceeding with set-leverage`
            );
          } else {
            this.callbacks.onLog(
              'ERROR',
              'BybitClient',
              `[${symbol}] switch-isolated rejected with retCode 100028 ("Unified account is forbidden"; requested=${marginMode}, accountMarginMode=${accountMarginMode ?? 'UNKNOWN'}). UTA linear margin mode is managed at account level via /v5/account/set-margin-mode; refusing to silently ignore.`
            );
            throw err;
          }
        }
      } else if (
        !isBybitAlreadySetError(retCode, msg) &&
        !isBybitDemoBenignSettingError(this.mode, retCode, msg)
      ) {
        throw err;
      }
    }
    try {
      await this.privateRequest('POST', '/v5/position/set-leverage', {
        category: 'linear',
        symbol,
        buyLeverage: String(safeLeverage),
        sellLeverage: String(safeLeverage),
      });
    } catch (err) {
      const retCode = err instanceof BybitRequestError ? err.retCode : undefined;
      const msg = err instanceof Error ? err.message : String(err ?? '');
      if (
        !isBybitAlreadySetError(retCode, msg) &&
        !isBybitDemoBenignSettingError(this.mode, retCode, msg)
      ) {
        throw err;
      }
    }
  }

  public async ensureIsolatedMarginAndLeverage(
    symbol: TradingSymbol,
    leverage: number
  ): Promise<void> {
    return this.ensureMarginModeAndLeverage(symbol, leverage, 'ISOLATED');
  }

  public async setAccountMarginMode(
    setMarginMode: BybitAccountMarginMode
  ): Promise<BybitAccountSettingResult> {
    try {
      const result = await this.privateRequest<{
        reasons?: Array<{ reasonCode?: string; reasonMsg?: string }>;
      }>('POST', '/v5/account/set-margin-mode', {
        setMarginMode,
      });

      const reasons = Array.isArray(result?.reasons) ? result.reasons : [];
      if (reasons.length > 0) {
        const reasonSummary = reasons
          .map((r) => [r.reasonCode, r.reasonMsg].filter(Boolean).join(': '))
          .filter(Boolean)
          .join('; ');
        if (isBybitAlreadySetError(undefined, reasonSummary)) {
          return {
            ok: true,
            changed: false,
            skipped: true,
            message: `UTA margin mode already ${setMarginMode} (${reasonSummary})`,
          };
        }
        return {
          ok: false,
          changed: false,
          skipped: false,
          message: `Failed to set UTA margin mode to ${setMarginMode}: ${reasonSummary || 'rejected by Bybit'}`,
        };
      }

      this.cachedAccountMarginMode = { mode: setMarginMode, fetchedAt: Date.now() };
      return {
        ok: true,
        changed: true,
        skipped: false,
        message: `Set UTA margin mode to ${setMarginMode}`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const retCode = err instanceof BybitRequestError ? err.retCode : undefined;
      if (isBybitAlreadySetError(retCode, msg)) {
        return {
          ok: true,
          changed: false,
          skipped: true,
          message: `UTA margin mode already ${setMarginMode} (${msg})`,
        };
      }
      if (isBybitDemoBenignSettingError(this.mode, retCode, msg)) {
        return {
          ok: true,
          changed: false,
          skipped: true,
          message: `Demo UTA margin mode managed by Bybit Demo (${msg})`,
        };
      }
      return {
        ok: false,
        changed: false,
        skipped: false,
        message: msg,
      };
    }
  }

  public async setPositionModeOneWay(coin: string = 'USDT'): Promise<BybitAccountSettingResult> {
    const normalizedCoin = coin.trim().toUpperCase() || 'USDT';
    try {
      await this.privateRequest('POST', '/v5/position/switch-mode', {
        category: 'linear',
        coin: normalizedCoin,
        mode: 0,
      });
      return {
        ok: true,
        changed: true,
        skipped: false,
        message: `Set linear ${normalizedCoin} position mode to One-Way (mode=0)`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const retCode = err instanceof BybitRequestError ? err.retCode : undefined;
      if (isBybitAlreadySetError(retCode, msg)) {
        return {
          ok: true,
          changed: false,
          skipped: true,
          message: `Linear ${normalizedCoin} position mode already One-Way (${msg})`,
        };
      }
      if (isBybitDemoBenignSettingError(this.mode, retCode, msg)) {
        return {
          ok: true,
          changed: false,
          skipped: true,
          message: `Demo linear ${normalizedCoin} position mode managed by Bybit Demo (${msg})`,
        };
      }
      return {
        ok: false,
        changed: false,
        skipped: false,
        message: msg,
      };
    }
  }

  public async setCollateralSwitch(
    coin: string,
    enabled: boolean
  ): Promise<BybitAccountSettingResult> {
    const normalizedCoin = coin.trim().toUpperCase();
    if (!normalizedCoin) {
      return {
        ok: false,
        changed: false,
        skipped: false,
        message: 'Collateral coin symbol is required',
      };
    }
    if (DEFAULT_COLLATERAL_COINS.has(normalizedCoin)) {
      return {
        ok: true,
        changed: false,
        skipped: true,
        message: `${normalizedCoin} is a default UTA collateral coin (switch skipped)`,
      };
    }
    const collateralSwitch = enabled ? 'ON' : 'OFF';
    try {
      await this.privateRequest('POST', '/v5/account/set-collateral-switch', {
        coin: normalizedCoin,
        collateralSwitch,
      });
      return {
        ok: true,
        changed: true,
        skipped: false,
        message: `Set UTA collateral switch for ${normalizedCoin} to ${collateralSwitch}`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const retCode = err instanceof BybitRequestError ? err.retCode : undefined;
      if (isBybitAlreadySetError(retCode, msg)) {
        return {
          ok: true,
          changed: false,
          skipped: true,
          message: `UTA collateral switch for ${normalizedCoin} already ${collateralSwitch} (${msg})`,
        };
      }
      if (isBybitDemoBenignSettingError(this.mode, retCode, msg)) {
        return {
          ok: true,
          changed: false,
          skipped: true,
          message: `Demo UTA collateral switch for ${normalizedCoin} managed by Bybit Demo (${msg})`,
        };
      }
      return {
        ok: false,
        changed: false,
        skipped: false,
        message: msg,
      };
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
      qty: formatBybitNumber(params.qty),
      positionIdx: 0,
      orderLinkId: params.orderLinkId,
      reduceOnly: Boolean(params.reduceOnly),
      timeInForce: params.postOnly ? 'PostOnly' : params.orderType === 'Market' ? 'IOC' : 'GTC',
    };
    if (params.price !== undefined && params.orderType === 'Limit') {
      body.price = formatBybitNumber(params.price);
    }

    if (!params.reduceOnly && params.stopLoss !== undefined) {
      const wantsLimitTp =
        params.takeProfit !== undefined &&
        params.takeProfit !== null &&
        params.tpOrderType === 'Limit';
      // Bybit V5 rejects tpOrderType='Limit' in Full tpslMode (retCode 10001) — always use Partial for Limit TP
      const effectiveTpslMode: 'Partial' | 'Full' = wantsLimitTp
        ? 'Partial'
        : (params.tpslMode ?? 'Partial');

      if (effectiveTpslMode === 'Partial') {
        Object.assign(
          body,
          buildPartialTpslPayload({
            qty: params.qty,
            stopLoss: params.stopLoss,
            takeProfit: params.takeProfit ?? null,
          })
        );
        body.slTriggerBy = params.slTriggerBy ?? 'MarkPrice';
        if (wantsLimitTp) {
          body.tpOrderType = 'Limit';
          body.tpLimitPrice = formatBybitNumber(params.tpLimitPrice ?? params.takeProfit!);
        }
      } else {
        body.stopLoss = formatBybitNumber(params.stopLoss);
        body.tpslMode = 'Full';
        body.slOrderType = 'Market';
        body.slTriggerBy = params.slTriggerBy ?? 'MarkPrice';
        if (params.takeProfit !== undefined && params.takeProfit !== null) {
          body.takeProfit = formatBybitNumber(params.takeProfit);
        }
      }
    }

    return this.privateRequest<BybitOrderResult>('POST', '/v5/order/create', body);
  }

  public async fetchSpotInstrumentInfo(symbol: TradingSymbol): Promise<BybitSpotInstrumentInfo> {
    const cached = this.spotInstrumentCache.get(symbol);
    if (cached) return cached;

    const fallback: BybitSpotInstrumentInfo = {
      symbol,
      basePrecision: symbol === 'BTCUSDT' ? 0.000001 : 0.0001,
      quotePrecision: 0.01,
      minOrderQty: symbol === 'BTCUSDT' ? 0.00001 : 0.001,
      minOrderAmt: 5,
      maxOrderAmt: 2_000_000,
    };

    interface RawSpotInst {
      symbol: string;
      lotSizeFilter?: {
        basePrecision?: string;
        quotePrecision?: string;
        minOrderQty?: string;
        minOrderAmt?: string;
        maxOrderAmt?: string;
      };
    }

    try {
      const result = await this.publicGet<{ list: RawSpotInst[] }>('/v5/market/instruments-info', {
        category: 'spot',
        symbol,
      });
      const raw = result.list?.[0];
      if (!raw?.lotSizeFilter) {
        this.spotInstrumentCache.set(symbol, fallback);
        return fallback;
      }
      const parsed: BybitSpotInstrumentInfo = {
        symbol,
        basePrecision: Number(raw.lotSizeFilter.basePrecision) || fallback.basePrecision,
        quotePrecision: Number(raw.lotSizeFilter.quotePrecision) || fallback.quotePrecision,
        minOrderQty: Number(raw.lotSizeFilter.minOrderQty) || fallback.minOrderQty,
        minOrderAmt: Number(raw.lotSizeFilter.minOrderAmt) || fallback.minOrderAmt,
        maxOrderAmt: Number(raw.lotSizeFilter.maxOrderAmt) || fallback.maxOrderAmt,
      };
      this.spotInstrumentCache.set(symbol, parsed);
      return parsed;
    } catch {
      this.spotInstrumentCache.set(symbol, fallback);
      return fallback;
    }
  }

  public async placeSpotMarketOrder(params: {
    symbol: TradingSymbol;
    side: 'Buy' | 'Sell';
    qty: number;
    marketUnit?: 'baseCoin' | 'quoteCoin';
    qtyPrecisionStep?: number;
    orderLinkId: string;
  }): Promise<BybitOrderResult> {
    const marketUnit = params.marketUnit ?? (params.side === 'Buy' ? 'quoteCoin' : 'baseCoin');
    const formattedQty = formatOrderNumber(params.qty, params.qtyPrecisionStep);
    const body: Record<string, unknown> = {
      category: 'spot',
      symbol: params.symbol,
      side: params.side,
      orderType: 'Market',
      qty: formattedQty,
      marketUnit,
      isLeverage: 0,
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
    if (params.price !== undefined) body.price = formatBybitNumber(params.price);
    if (params.qty !== undefined) body.qty = formatBybitNumber(params.qty);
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
    const out: BybitRealtimeOrder[] = [];
    const seenIds = new Set<string>();
    let cursor = '';
    for (let page = 0; page < 10; page += 1) {
      const query: Record<string, unknown> = {
        category: 'linear',
        settleCoin: params?.symbol ? undefined : 'USDT',
        symbol: params?.symbol,
        orderId: params?.orderId,
        orderLinkId: params?.orderLinkId,
        orderFilter: params?.orderFilter,
        limit: 50,
        cursor: cursor || undefined,
      };
      const result = await this.privateRequest<{ list: RawRealtimeOrder[]; nextPageCursor?: string }>(
        'GET',
        '/v5/order/realtime',
        query
      );
      for (const item of result.list ?? []) {
        const symbol = asTradingSymbol(item.symbol);
        if (!symbol) continue;
        if (item.orderId && seenIds.has(item.orderId)) continue;
        if (item.orderId) seenIds.add(item.orderId);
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
      if (!result.nextPageCursor || result.nextPageCursor === cursor || params?.orderId || params?.orderLinkId) {
        break;
      }
      cursor = result.nextPageCursor;
    }
    return out;
  }

  public async setTradingStop(
    symbol: TradingSymbol,
    stopLoss: number,
    takeProfit: number | null,
    opts?: {
      tpslMode?: 'Partial' | 'Full';
      size?: number;
      slTriggerBy?: 'MarkPrice' | 'LastPrice' | 'IndexPrice';
      tpOrderType?: 'Market' | 'Limit';
      tpLimitPrice?: number;
    }
  ): Promise<void> {
    const hasSize = Boolean(opts?.size && opts.size > 0);
    const wantsLimitTp = takeProfit !== null && opts?.tpOrderType === 'Limit';
    const mode =
      wantsLimitTp && hasSize
        ? 'Partial'
        : (opts?.tpslMode ?? (hasSize ? 'Partial' : 'Full'));
    const body: Record<string, unknown> = {
      category: 'linear',
      symbol,
      positionIdx: 0,
      slTriggerBy: opts?.slTriggerBy ?? 'MarkPrice',
    };
    if (mode === 'Partial' && hasSize && opts?.size) {
      Object.assign(
        body,
        buildPartialTpslPayload({
          qty: opts.size,
          stopLoss,
          takeProfit,
        })
      );
      if (wantsLimitTp) {
        body.tpOrderType = 'Limit';
        body.tpLimitPrice = formatBybitNumber(opts?.tpLimitPrice ?? takeProfit);
      }
    } else {
      body.tpslMode = 'Full';
      body.stopLoss = formatBybitNumber(stopLoss);
      body.slOrderType = 'Market';
      if (takeProfit !== null) {
        body.takeProfit = formatBybitNumber(takeProfit);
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
    const out: BybitPositionSnapshot[] = [];
    const seenSymbols = new Set<string>();
    let cursor = '';
    for (let page = 0; page < 10; page += 1) {
      const result = await this.privateRequest<{ list: RawPos[]; nextPageCursor?: string }>(
        'GET',
        '/v5/position/list',
        {
          category: 'linear',
          settleCoin: 'USDT',
          limit: 200,
          cursor: cursor || undefined,
        }
      );
      for (const p of result.list ?? []) {
        const symbol = asTradingSymbol(p.symbol);
        if (!symbol || Number(p.size) <= 0 || p.side === 'None') continue;
        const key = `${symbol}:${p.side}`;
        if (seenSymbols.has(key)) continue;
        seenSymbols.add(key);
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
      if (!result.nextPageCursor || result.nextPageCursor === cursor) {
        break;
      }
      cursor = result.nextPageCursor;
    }
    return out;
  }

  public async fetchWalletBalance(fallbackBtcCollateralRatio: number = 0.95): Promise<BybitWalletBalance> {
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
      totalMaintenanceMargin?: string;
      accountIMRate?: string;
      accountMMRate?: string;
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
    const rawImRate = acct?.accountIMRate !== undefined && acct.accountIMRate !== '' ? Number(acct.accountIMRate) : NaN;
    const rawMmRate = acct?.accountMMRate !== undefined && acct.accountMMRate !== '' ? Number(acct.accountMMRate) : NaN;
    const rawMaintMargin =
      acct?.totalMaintenanceMargin !== undefined && acct.totalMaintenanceMargin !== ''
        ? Number(acct.totalMaintenanceMargin)
        : NaN;
    const accountImRatePct = Number.isFinite(rawImRate) ? Number((Math.max(0, rawImRate) * 100).toFixed(2)) : null;
    const accountMmRatePct = Number.isFinite(rawMmRate) ? Number((Math.max(0, rawMmRate) * 100).toFixed(2)) : null;
    const totalMaintenanceMarginUsdt = Number.isFinite(rawMaintMargin)
      ? Number(Math.max(0, rawMaintMargin).toFixed(2))
      : null;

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
      } else if (btcSpotQty > 0) {
        // Demo /v5/spot-margin-trade/collateral may be unavailable; fall back to collateral haircut ratio (NOT portfolio weight)
        collateralValueRatio = Number(
          Math.max(0.1, Math.min(1, fallbackBtcCollateralRatio)).toFixed(4)
        );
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
      accountImRatePct,
      accountMmRatePct,
      totalMaintenanceMarginUsdt,
      timestamp: Date.now(),
    };
  }

  private buildPublicTopicsForSymbols(symbols: readonly TradingSymbol[]): string[] {
    const topics: string[] = [];
    for (const symbol of symbols) {
      topics.push(`tickers.${symbol}`);
      topics.push(`orderbook.1.${symbol}`);
      const intervals = new Set<string>();
      for (const tf of this.publicSubscribedTimeframes) {
        intervals.add(this.timeframeToBybitInterval(tf));
      }
      if (symbol === 'BTCUSDT') {
        intervals.add('720');
      }
      for (const interval of intervals) {
        topics.push(`kline.${interval}.${symbol}`);
      }
    }
    return topics;
  }

  public subscribePublicTimeframe(timeframe: Timeframe): void {
    if (this.publicSubscribedTimeframes.has(timeframe)) return;
    this.publicSubscribedTimeframes.add(timeframe);
    if (this.publicSubscribedSymbols.size === 0) return;
    const interval = this.timeframeToBybitInterval(timeframe);
    const topics = Array.from(this.publicSubscribedSymbols).map(
      (symbol) => `kline.${interval}.${symbol}`
    );
    this.sendPublicWsOp('subscribe', topics);
  }

  private sendPublicWsOp(op: 'subscribe' | 'unsubscribe', topics: readonly string[]): void {
    const ws = this.publicWs;
    if (!ws || ws.readyState !== WebSocket.OPEN || topics.length === 0) return;
    // Bybit v5 caps subscribe/unsubscribe args at 10 topics per message
    for (let i = 0; i < topics.length; i += 10) {
      ws.send(JSON.stringify({ op, args: topics.slice(i, i + 10) }));
    }
  }

  public getSubscribedPublicSymbols(): TradingSymbol[] {
    return Array.from(this.publicSubscribedSymbols);
  }

  public subscribePublicSymbols(symbols: readonly TradingSymbol[]): TradingSymbol[] {
    const newlyAdded: TradingSymbol[] = [];
    for (const sym of symbols) {
      if (!this.publicSubscribedSymbols.has(sym)) {
        this.publicSubscribedSymbols.add(sym);
        newlyAdded.push(sym);
      }
    }
    if (newlyAdded.length > 0) {
      this.sendPublicWsOp('subscribe', this.buildPublicTopicsForSymbols(newlyAdded));
    }
    return newlyAdded;
  }

  public unsubscribePublicSymbols(symbols: readonly TradingSymbol[]): TradingSymbol[] {
    const removed: TradingSymbol[] = [];
    for (const sym of symbols) {
      if (DEFAULT_PUBLIC_WS_CORE_SYMBOLS.has(sym)) continue;
      if (this.publicSubscribedSymbols.delete(sym)) {
        removed.push(sym);
      }
    }
    if (removed.length > 0) {
      this.sendPublicWsOp('unsubscribe', this.buildPublicTopicsForSymbols(removed));
    }
    return removed;
  }

  public connectPublicWs(symbols: readonly TradingSymbol[]): void {
    this.stopped = false;
    this.closePublicWs();
    for (const sym of symbols) {
      this.publicSubscribedSymbols.add(sym);
    }

    const ws = new WebSocket(this.getPublicWsUrl());
    this.publicWs = ws;

    ws.on('open', () => {
      this.callbacks.onWsHealthChange({ publicWsConnected: true });
      this.callbacks.onLog('INFO', 'BybitWS', `Connected to ${this.getPublicWsUrl()}`);

      const topics = this.buildPublicTopicsForSymbols(Array.from(this.publicSubscribedSymbols));
      this.sendPublicWsOp('subscribe', topics);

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
        this.reconnectTimer = setTimeout(
          () => this.connectPublicWs(Array.from(this.publicSubscribedSymbols)),
          backoff
        );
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
            const usdtWalletBalance = usdtCoin ? usdtCoin.walletBalance : undefined;
            const usdtBorrowBalance = usdtCoin
              ? Math.max(
                  usdtCoin.borrowAmount ?? 0,
                  usdtCoin.walletBalance < 0 ? Math.abs(usdtCoin.walletBalance) : 0
                )
              : undefined;
            const btcSpotQty = btcCoin ? Math.max(0, btcCoin.walletBalance ?? 0) : undefined;
            const btcSpotValueUsdt = btcCoin ? Math.max(0, btcCoin.usdValue ?? 0) : undefined;
            const rawImRate = acct.accountIMRate !== undefined && acct.accountIMRate !== '' ? Number(acct.accountIMRate) : NaN;
            const rawMmRate = acct.accountMMRate !== undefined && acct.accountMMRate !== '' ? Number(acct.accountMMRate) : NaN;
            const rawMaintMargin =
              acct.totalMaintenanceMargin !== undefined && acct.totalMaintenanceMargin !== ''
                ? Number(acct.totalMaintenanceMargin)
                : NaN;
            if (Number.isFinite(totalEquity) && totalEquity > 0) {
              this.privateListeners.onPrivateWallet?.({
                totalEquityUsdt: Number(totalEquity.toFixed(2)),
                availableBalanceUsdt: Number(availableBalance.toFixed(2)),
                totalMarginBalanceUsdt: Number(marginBalance.toFixed(2)),
                coins,
                btcSpotQty: btcSpotQty !== undefined ? Number(btcSpotQty.toFixed(6)) : undefined,
                btcSpotValueUsdt:
                  btcSpotValueUsdt !== undefined ? Number(btcSpotValueUsdt.toFixed(2)) : undefined,
                usdtWalletBalance:
                  usdtWalletBalance !== undefined ? Number(usdtWalletBalance.toFixed(2)) : undefined,
                usdtBorrowBalance:
                  usdtBorrowBalance !== undefined ? Number(usdtBorrowBalance.toFixed(2)) : undefined,
                accountImRatePct: Number.isFinite(rawImRate) ? Number((Math.max(0, rawImRate) * 100).toFixed(2)) : undefined,
                accountMmRatePct: Number.isFinite(rawMmRate) ? Number((Math.max(0, rawMmRate) * 100).toFixed(2)) : undefined,
                totalMaintenanceMarginUsdt: Number.isFinite(rawMaintMargin)
                  ? Number(Math.max(0, rawMaintMargin).toFixed(2))
                  : undefined,
                isPartial: true,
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

  public disconnectPublicWs(): void {
    this.closePublicWs();
    this.callbacks.onWsHealthChange({
      publicWsConnected: false,
    });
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
