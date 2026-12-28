import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CandlestickSeries,
  ColorType,
  createChart,
  createSeriesMarkers,
  LineSeries,
  LineStyle,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import {
  DEFAULT_TRADING_SYMBOLS,
  type ChartPayload,
  type DashboardState,
  type Timeframe,
  type TradingSymbol,
} from '../../shared/schemas/trading';
import { formatPrice, getChartPalette } from '../utils/format';
import { collectStrategyDrivenSymbols } from '../utils/strategySetup';
import { ErrorRetryBanner } from './StateViews';

const CHART_TIMEFRAMES: readonly Timeframe[] = ['1H', '2H', '4H', '12H', '1D'];

function timeframeToSeconds(tf: Timeframe): number {
  switch (tf) {
    case '1H':
      return 3600;
    case '2H':
      return 7200;
    case '4H':
      return 14400;
    case '12H':
      return 43200;
    case '1D':
      return 86400;
  }
}

function getSymbolChartPrecision(symbol: TradingSymbol): { precision: number; minMove: number } {
  if (symbol === 'DOGEUSDT') return { precision: 5, minMove: 0.00001 };
  if (
    symbol === 'XRPUSDT' ||
    symbol === 'ADAUSDT' ||
    symbol === 'SUIUSDT' ||
    symbol === 'ARBUSDT' ||
    symbol === 'OPUSDT'
  ) {
    return { precision: 4, minMove: 0.0001 };
  }
  if (symbol === 'BTCUSDT') return { precision: 1, minMove: 0.1 };
  return { precision: 2, minMove: 0.01 };
}

interface ChartsViewProps {
  state: DashboardState;
}

export const ChartsView: React.FC<ChartsViewProps> = ({ state }) => {
  const availableSymbols = useMemo<TradingSymbol[]>(() => {
    const collected = collectStrategyDrivenSymbols(
      state.config.tradingSymbols,
      state.sleeves.map((s) => s.symbol),
      state.positions.map((p) => p.symbol),
      state.recentTrades.map((t) => t.symbol)
    );
    return collected.length > 0 ? collected : [...DEFAULT_TRADING_SYMBOLS];
  }, [state.config.tradingSymbols, state.sleeves, state.positions, state.recentTrades]);

  const [symbol, setSymbol] = useState<TradingSymbol>(availableSymbols[0] ?? 'BTCUSDT');
  const [timeframe, setTimeframe] = useState<Timeframe>(
    state.sleeves[0]?.timeframe ?? state.config.btcTimeframeOverride ?? '4H'
  );
  const [payload, setPayload] = useState<ChartPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [showKeltner, setShowKeltner] = useState(true);
  const [showSupertrend, setShowSupertrend] = useState(true);
  const [showEma200, setShowEma200] = useState(true);
  const [showLevels, setShowLevels] = useState(true);

  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!availableSymbols.includes(symbol) && availableSymbols.length > 0) {
      setSymbol(availableSymbols[0]);
    }
  }, [availableSymbols, symbol]);

  useEffect(() => {
    const matchingSleeve = state.sleeves.find((s) => s.symbol === symbol);
    if (matchingSleeve) {
      setTimeframe(matchingSleeve.timeframe);
    } else if (state.config.btcTimeframeOverride) {
      setTimeframe(state.config.btcTimeframeOverride);
    }
  }, [symbol, state.sleeves, state.config.btcTimeframeOverride]);

  const effectiveTf: Timeframe = timeframe;

  const loadChart = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const accountQuery = `&accountId=${encodeURIComponent(state.selectedAccountId)}`;
      const res = await fetch(`/api/candles/${symbol}?timeframe=${effectiveTf}${accountQuery}`);
      if (!res.ok) {
        throw new Error(`Failed to fetch chart data (${res.status})`);
      }
      const data = (await res.json()) as ChartPayload;
      setPayload(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load candles');
    } finally {
      setLoading(false);
    }
  }, [symbol, effectiveTf, state.selectedAccountId]);

  useEffect(() => {
    void loadChart();
  }, [loadChart]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !payload || payload.candles.length === 0) return;

    const {
      surfaceElevated,
      borderSubtle,
      textMuted,
      accentPrimary,
      semanticGreen,
      semanticRed,
      semanticAmber,
    } = getChartPalette();

    const { precision, minMove } = getSymbolChartPrecision(symbol);

    const chart = createChart(el, {
      layout: {
        background: { type: ColorType.Solid, color: surfaceElevated },
        textColor: textMuted,
        fontFamily: 'IBM Plex Mono, monospace',
        fontSize: 11,
      },
      grid: {
        vertLines: { color: borderSubtle },
        horzLines: { color: borderSubtle },
      },
      rightPriceScale: {
        borderColor: borderSubtle,
      },
      timeScale: {
        borderColor: borderSubtle,
        timeVisible: true,
        secondsVisible: false,
      },
      autoSize: true,
    });

    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: semanticGreen,
      downColor: semanticRed,
      borderVisible: false,
      wickUpColor: semanticGreen,
      wickDownColor: semanticRed,
      priceFormat: { type: 'price', precision, minMove },
    });

    const candleData = payload.candles.map((c) => ({
      time: Math.floor(c.openTime / 1000) as UTCTimestamp,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
    }));
    candleSeries.setData(candleData);

    // Indicator Overlays
    if (showKeltner) {
      const upperData = payload.indicators
        .filter((i) => i.keltnerUpper !== null)
        .map((i) => ({
          time: Math.floor(i.timestamp / 1000) as UTCTimestamp,
          value: i.keltnerUpper as number,
        }));
      const midData = payload.indicators
        .filter((i) => i.ema20 !== null)
        .map((i) => ({
          time: Math.floor(i.timestamp / 1000) as UTCTimestamp,
          value: i.ema20 as number,
        }));
      const lowerData = payload.indicators
        .filter((i) => i.keltnerLower !== null)
        .map((i) => ({
          time: Math.floor(i.timestamp / 1000) as UTCTimestamp,
          value: i.keltnerLower as number,
        }));

      const upperLine = chart.addSeries(LineSeries, {
        color: accentPrimary,
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        priceLineVisible: false,
        lastValueVisible: false,
      });
      const midLine = chart.addSeries(LineSeries, {
        color: accentPrimary,
        lineWidth: 1,
        priceLineVisible: false,
        lastValueVisible: false,
      });
      const lowerLine = chart.addSeries(LineSeries, {
        color: accentPrimary,
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        priceLineVisible: false,
        lastValueVisible: false,
      });
      upperLine.setData(upperData);
      midLine.setData(midData);
      lowerLine.setData(lowerData);
    }

    if (showSupertrend) {
      const stData = payload.indicators
        .filter((i) => i.supertrendValue !== null)
        .map((i) => ({
          time: Math.floor(i.timestamp / 1000) as UTCTimestamp,
          value: i.supertrendValue as number,
          color: i.supertrendDir === 1 ? semanticGreen : semanticRed,
        }));
      const stLine = chart.addSeries(LineSeries, {
        lineWidth: 2,
        priceLineVisible: false,
        lastValueVisible: false,
      });
      stLine.setData(stData);
    }

    if (showEma200) {
      const e200Data = payload.indicators
        .filter((i) => i.ema200 !== null)
        .map((i) => ({
          time: Math.floor(i.timestamp / 1000) as UTCTimestamp,
          value: i.ema200 as number,
        }));
      const e200Line = chart.addSeries(LineSeries, {
        color: semanticAmber,
        lineWidth: 2,
        priceLineVisible: false,
        lastValueVisible: false,
      });
      e200Line.setData(e200Data);
    }

    // Active Entry / SL / TP Horizontal Lines
    if (showLevels) {
      for (const pos of payload.activePositions) {
        const prefix = pos.engine === 'KELTNER_BREAKOUT' ? 'KLT' : 'ST';
        candleSeries.createPriceLine({
          price: pos.entryPrice,
          color: accentPrimary,
          lineWidth: 1,
          lineStyle: LineStyle.Solid,
          axisLabelVisible: true,
          title: `${prefix} ${pos.side} Entry`,
        });
        candleSeries.createPriceLine({
          price: pos.stopLoss,
          color: semanticRed,
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: `${prefix} SL`,
        });
        if (pos.takeProfit !== null) {
          candleSeries.createPriceLine({
            price: pos.takeProfit,
            color: semanticGreen,
            lineWidth: 1,
            lineStyle: LineStyle.Dashed,
            axisLabelVisible: true,
            title: `${prefix} TP`,
          });
        } else if (pos.trailingStopPrice !== null) {
          candleSeries.createPriceLine({
            price: pos.trailingStopPrice,
            color: semanticAmber,
            lineWidth: 1,
            lineStyle: LineStyle.Dotted,
            axisLabelVisible: true,
            title: `${prefix} Trail`,
          });
        }
      }
    }

    // Historical Trade Entry/Exit Markers
    const candleTimes = new Set(candleData.map((c) => c.time));
    const snapTime = (ms: number): UTCTimestamp => {
      const intervalSec = timeframeToSeconds(effectiveTf);
      const bucket = (Math.floor(ms / 1000 / intervalSec) * intervalSec) as UTCTimestamp;
      if (candleTimes.has(bucket)) return bucket;
      return candleData[candleData.length - 1].time;
    };

    const markers: SeriesMarker<Time>[] = [];
    for (const t of payload.trades.slice(0, 20)) {
      markers.push({
        time: snapTime(t.openedAt),
        position: t.side === 'LONG' ? 'belowBar' : 'aboveBar',
        color: t.side === 'LONG' ? semanticGreen : semanticRed,
        shape: t.side === 'LONG' ? 'arrowUp' : 'arrowDown',
        text: `${t.side === 'LONG' ? 'L' : 'S'}`,
      });
    }
    markers.sort((a, b) => Number(a.time) - Number(b.time));
    if (markers.length > 0) {
      createSeriesMarkers(candleSeries, markers);
    }

    chart.timeScale().fitContent();

    return () => {
      chart.remove();
    };
  }, [payload, symbol, effectiveTf, showKeltner, showSupertrend, showEma200, showLevels]);

  const latestInd = payload?.indicators.at(-1);
  const ticker = state.tickers[symbol];

  return (
    <div className="space-y-4">
      <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          {/* Symbol Tabs / Selector + Timeframe */}
          <div className="flex items-center gap-1.5 flex-wrap" role="tablist" aria-label="Chart symbol">
            {availableSymbols.length <= 16 ? (
              availableSymbols.map((sym) => (
                <button
                  key={sym}
                  type="button"
                  role="tab"
                  aria-selected={symbol === sym}
                  onClick={() => setSymbol(sym)}
                  className={`rounded-md px-3 py-1.5 text-xs font-semibold font-mono transition-colors min-h-[44px] sm:min-h-[40px] whitespace-nowrap ${
                    symbol === sym
                      ? 'bg-accent-primary text-text-primary'
                      : 'border border-border-subtle bg-surface text-text-secondary hover:bg-surface-hover'
                  }`}
                >
                  {sym.replace('USDT', '')}
                </button>
              ))
            ) : (
              <select
                aria-label="Select chart symbol"
                value={symbol}
                onChange={(e) => setSymbol(e.target.value as TradingSymbol)}
                className="rounded-md border border-border-strong bg-surface px-3 py-1.5 text-xs font-mono font-semibold text-text-primary min-h-[44px] sm:min-h-[40px]"
              >
                {availableSymbols.map((sym) => (
                  <option key={sym} value={sym}>
                    {sym}
                  </option>
                ))}
              </select>
            )}

            <div className="flex items-center gap-1 w-full sm:w-auto overflow-x-auto no-scrollbar sm:ml-1 sm:pl-2 sm:border-l sm:border-border-subtle">
              {CHART_TIMEFRAMES.map((tf) => (
                <button
                  key={tf}
                  type="button"
                  onClick={() => setTimeframe(tf)}
                  className={`rounded-md px-2.5 py-1.5 text-xs font-mono transition-colors min-h-[44px] sm:min-h-[40px] shrink-0 ${
                    timeframe === tf
                      ? 'bg-surface-hover text-text-primary border border-border-strong'
                      : 'text-text-muted hover:text-text-primary'
                  }`}
                >
                  {tf}
                </button>
              ))}
            </div>
          </div>

          {/* Overlay toggles */}
          <div className="flex items-center gap-x-3 gap-y-1 flex-wrap text-xs text-text-secondary">
            <label className="inline-flex items-center gap-1.5 cursor-pointer min-h-[44px] sm:min-h-[36px]">
              <input
                type="checkbox"
                checked={showKeltner}
                onChange={(e) => setShowKeltner(e.target.checked)}
                className="accent-accent-primary h-4 w-4 sm:h-3.5 sm:w-3.5"
              />
              <span>Keltner(20, 2x)</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer min-h-[44px] sm:min-h-[36px]">
              <input
                type="checkbox"
                checked={showSupertrend}
                onChange={(e) => setShowSupertrend(e.target.checked)}
                className="accent-accent-primary h-4 w-4 sm:h-3.5 sm:w-3.5"
              />
              <span>Supertrend(14, 4)</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer min-h-[44px] sm:min-h-[36px]">
              <input
                type="checkbox"
                checked={showEma200}
                onChange={(e) => setShowEma200(e.target.checked)}
                className="accent-accent-primary h-4 w-4 sm:h-3.5 sm:w-3.5"
              />
              <span>EMA(200)</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer min-h-[44px] sm:min-h-[36px]">
              <input
                type="checkbox"
                checked={showLevels}
                onChange={(e) => setShowLevels(e.target.checked)}
                className="accent-accent-primary h-4 w-4 sm:h-3.5 sm:w-3.5"
              />
              <span>SL / TP</span>
            </label>
            <span className="font-mono text-[11px] text-accent-primary whitespace-nowrap">
              {state.selectedAccountName}
            </span>
          </div>
        </div>

        {/* Live Symbol Readout Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 rounded-md border border-border-subtle bg-surface p-3 text-xs font-mono tabular-nums">
          <div>
            <span className="block text-[11px] font-sans text-text-muted">Live Mark</span>
            <span className="text-text-primary font-semibold">
              {formatPrice(symbol, ticker?.price ?? null)}
            </span>
          </div>
          <div>
            <span className="block text-[11px] font-sans text-text-muted">EMA(20)</span>
            <span className="text-accent-primary">{formatPrice(symbol, latestInd?.ema20 ?? null)}</span>
          </div>
          <div>
            <span className="block text-[11px] font-sans text-text-muted">Keltner Bands</span>
            <span className="text-text-secondary">
              {formatPrice(symbol, latestInd?.keltnerLower ?? null)} –{' '}
              {formatPrice(symbol, latestInd?.keltnerUpper ?? null)}
            </span>
          </div>
          <div>
            <span className="block text-[11px] font-sans text-text-muted">ATR(14)</span>
            <span className="text-text-secondary">{formatPrice(symbol, latestInd?.atr14 ?? null)}</span>
          </div>
          <div>
            <span className="block text-[11px] font-sans text-text-muted">Supertrend</span>
            <span
              className={
                latestInd?.supertrendDir === 1
                  ? 'text-semantic-green'
                  : latestInd?.supertrendDir === -1
                    ? 'text-semantic-red'
                    : 'text-text-muted'
              }
            >
              {formatPrice(symbol, latestInd?.supertrendValue ?? null)}
            </span>
          </div>
          <div>
            <span className="block text-[11px] font-sans text-text-muted">EMA(200)</span>
            <span className="text-semantic-amber">{formatPrice(symbol, latestInd?.ema200 ?? null)}</span>
          </div>
        </div>

        {error ? (
          <ErrorRetryBanner message={error} onRetry={loadChart} />
        ) : (
          <div className="relative">
            {loading && (
              <div className="absolute inset-0 z-10 flex items-center justify-center rounded-md bg-surface-elevated/80 text-xs text-text-muted">
                Loading {symbol} {effectiveTf} candles...
              </div>
            )}
            <div
              ref={containerRef}
              data-testid="strategy-price-chart"
              className="w-full aspect-[4/3] sm:aspect-auto sm:h-[430px]"
            />
          </div>
        )}
      </section>
    </div>
  );
};
