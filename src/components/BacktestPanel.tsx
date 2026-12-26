import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AreaSeries,
  ColorType,
  createChart,
  type UTCTimestamp,
} from 'lightweight-charts';
import { Check, FlaskConical, Play, SlidersHorizontal } from 'lucide-react';
import type {
  BacktestRequest,
  BacktestResult,
  OptimizeBacktestResult,
  OptimizeCandidate,
  OptimizeObjective,
} from '../../shared/schemas/trading';
import { formatPct, formatUsdt, getChartPalette } from '../utils/format';

const SL_ATR_CHOICES = [1.5, 2.0, 2.5, 3.0];
const TP_R_CHOICES = [2.0, 2.5, 3.0, 4.0];
const MAX_COMBOS = 36;

function formatPf(pf: number): string {
  if (!Number.isFinite(pf) || pf >= 100) return '99.9+';
  return pf.toFixed(2);
}

export interface AppliedOptimizationParams {
  slAtrMultiplier: number;
  tpRMultiple: number;
  useTrailingAtrStop: boolean;
  trailingAtrMultiplier: number;
}

interface BacktestPanelProps {
  draftParams: Omit<BacktestRequest, 'accountId' | 'initialEquity'>;
  defaultEquity: number;
  accountLabel: string;
  isCustomStrategy?: boolean;
  onOpenStrategyLab?: () => void;
  onApplyOptimized?: (params: AppliedOptimizationParams) => void;
}

export const BacktestPanel: React.FC<BacktestPanelProps> = ({
  draftParams,
  defaultEquity,
  accountLabel,
  isCustomStrategy = false,
  onOpenStrategyLab,
  onApplyOptimized,
}) => {
  const [mode, setMode] = useState<'single' | 'optimizer'>('single');
  const [initialEquity, setInitialEquity] = useState<number>(Math.max(500, Math.round(defaultEquity)));
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<BacktestResult | null>(null);

  // Optimizer controls
  const [objective, setObjective] = useState<OptimizeObjective>('SHARPE');
  const [slAtrValues, setSlAtrValues] = useState<number[]>([1.5, 2.0, 2.5]);
  const [tpRValues, setTpRValues] = useState<number[]>([2.0, 3.0, 4.0]);
  const [stopMode, setStopMode] = useState<'BOTH' | 'FIXED' | 'TRAILING'>('BOTH');
  const [optRunning, setOptRunning] = useState(false);
  const [optError, setOptError] = useState<string | null>(null);
  const [optResult, setOptResult] = useState<OptimizeBacktestResult | null>(null);
  const [appliedRank, setAppliedRank] = useState<number | null>(null);

  const chartContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setInitialEquity(Math.max(500, Math.round(defaultEquity)));
  }, [defaultEquity]);

  const trailingOptions: boolean[] =
    stopMode === 'BOTH' ? [false, true] : stopMode === 'TRAILING' ? [true] : [false];

  const totalCombos = useMemo(() => {
    let count = 0;
    for (const trailing of trailingOptions) {
      count += trailing ? slAtrValues.length : slAtrValues.length * tpRValues.length;
    }
    return count;
  }, [slAtrValues.length, tpRValues.length, trailingOptions]);

  const toggleNumberChoice = (
    value: number,
    current: number[],
    setter: React.Dispatch<React.SetStateAction<number[]>>
  ) => {
    if (current.includes(value)) {
      if (current.length <= 1) return;
      setter(current.filter((v) => v !== value));
    } else {
      setter([...current, value].sort((a, b) => a - b));
    }
  };

  const handleRunBacktest = async () => {
    setRunning(true);
    setError(null);
    try {
      const res = await fetch('/api/backtest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...draftParams,
          initialEquity,
        }),
      });
      const data = (await res.json()) as { result?: BacktestResult; error?: string };
      if (!res.ok || !data.result) {
        throw new Error(data.error ?? `Backtest failed (${res.status})`);
      }
      setResult(data.result);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Backtest simulation failed');
    } finally {
      setRunning(false);
    }
  };

  const handleRunOptimizer = async () => {
    if (totalCombos === 0 || totalCombos > MAX_COMBOS) return;
    setOptRunning(true);
    setOptError(null);
    setAppliedRank(null);
    try {
      const res = await fetch('/api/backtest/optimize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...draftParams,
          initialEquity,
          slAtrValues,
          tpRValues,
          trailingOptions,
          objective,
        }),
      });
      const data = (await res.json()) as { result?: OptimizeBacktestResult; error?: string };
      if (!res.ok || !data.result) {
        throw new Error(data.error ?? `Optimization failed (${res.status})`);
      }
      setOptResult(data.result);
    } catch (err) {
      setOptError(err instanceof Error ? err.message : 'Parameter sweep failed');
    } finally {
      setOptRunning(false);
    }
  };

  const handleApplyCandidate = (candidate: OptimizeCandidate) => {
    onApplyOptimized?.({
      slAtrMultiplier: candidate.slAtrMultiplier,
      tpRMultiple: candidate.tpRMultiple,
      useTrailingAtrStop: candidate.useTrailingAtrStop,
      trailingAtrMultiplier: candidate.trailingAtrMultiplier,
    });
    setAppliedRank(candidate.rank);
  };

  const chartSeries = useMemo(() => {
    if (!result) return [];
    const dedup = new Map<number, number>();
    for (const pt of result.equityCurve) {
      dedup.set(Math.floor(pt.timestamp / 1000), pt.equity);
    }
    return Array.from(dedup.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([time, value]) => ({ time: time as UTCTimestamp, value }));
  }, [result]);

  useEffect(() => {
    const el = chartContainerRef.current;
    if (mode !== 'single' || !el || chartSeries.length === 0) return;

    const { surfaceElevated, borderSubtle, textMuted, semanticGreen, semanticRed } =
      getChartPalette();
    const isPositive = (result?.netPnl ?? 0) >= 0;
    const lineColor = isPositive ? semanticGreen : semanticRed;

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
      rightPriceScale: { borderColor: borderSubtle },
      timeScale: { borderColor: borderSubtle, timeVisible: true, secondsVisible: false },
      autoSize: true,
    });

    const area = chart.addSeries(AreaSeries, {
      lineColor,
      topColor: isPositive ? 'rgba(16, 185, 129, 0.25)' : 'rgba(239, 68, 68, 0.25)',
      bottomColor: isPositive ? 'rgba(16, 185, 129, 0.02)' : 'rgba(239, 68, 68, 0.02)',
      lineWidth: 2,
      priceFormat: { type: 'price', precision: 2, minMove: 0.01 },
    });

    area.setData(chartSeries);
    chart.timeScale().fitContent();

    const observer = new ResizeObserver(() => {
      chart.timeScale().fitContent();
    });
    observer.observe(el);

    return () => {
      observer.disconnect();
      chart.remove();
    };
  }, [chartSeries, result?.netPnl, mode]);

  const activeSymbolsCount = draftParams.symbols?.length ?? 4;

  return (
    <section
      aria-label="Strategy backtest simulator"
      className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-4"
    >
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <FlaskConical className="h-4 w-4 text-accent-primary shrink-0" aria-hidden="true" />
            <h2 className="text-sm font-semibold text-text-primary">
              Quick Backtest &amp; Optimizer (Built-In Presets Only)
            </h2>
            <span className="font-mono text-[11px] text-text-muted">
              {activeSymbolsCount} pair{activeSymbolsCount === 1 ? '' : 's'}
            </span>
          </div>
          <p className="text-xs text-text-muted mt-0.5">
            Fast simulator for built-in presets (<span className="font-mono">D34_ST34_ISO1Pct</span>,{' '}
            <span className="font-mono">8Sleeve_Dual</span>, <span className="font-mono">4Coin_Keltner</span>) on{' '}
            {accountLabel}. For custom <span className="font-mono">apexsleeve.strategy.v1</span> specs,{' '}
            <span className="font-mono">DYNAMIC_TOP_N</span>, or Spot BTC Collateral overlays, use Strategy Lab.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <div
            role="tablist"
            aria-label="Backtest mode"
            className="inline-flex items-center rounded-md border border-border-strong bg-surface p-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'single'}
              onClick={() => setMode('single')}
              className={`rounded px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap min-h-[34px] ${
                mode === 'single'
                  ? 'bg-accent-primary text-text-primary'
                  : 'text-text-muted hover:text-text-primary'
              }`}
            >
              Single Backtest
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'optimizer'}
              onClick={() => setMode('optimizer')}
              className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap min-h-[34px] ${
                mode === 'optimizer'
                  ? 'bg-accent-primary text-text-primary'
                  : 'text-text-muted hover:text-text-primary'
              }`}
            >
              <SlidersHorizontal className="h-3 w-3" aria-hidden="true" />
              Parameter Optimizer
            </button>
          </div>

          <label htmlFor="bt-initial-equity" className="text-xs text-text-muted whitespace-nowrap">
            Capital
          </label>
          <input
            id="bt-initial-equity"
            type="number"
            min="500"
            max="100000000"
            step="500"
            value={initialEquity}
            onChange={(e) => setInitialEquity(Number(e.target.value))}
            className="w-24 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-mono tabular-nums text-text-primary min-h-[38px]"
          />

          {mode === 'single' && (
            <button
              type="button"
              disabled={running}
              onClick={() => void handleRunBacktest()}
              className="inline-flex items-center gap-1.5 rounded-md border border-accent-primary bg-accent-primary/15 px-3.5 py-2 text-xs font-semibold text-accent-primary hover:bg-accent-primary/25 disabled:opacity-50 transition-colors whitespace-nowrap min-h-[38px]"
            >
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{running ? 'Simulating...' : 'Run Backtest'}</span>
            </button>
          )}
        </div>
      </div>

      {isCustomStrategy && (
        <div
          role="status"
          data-testid="quick-backtest-custom-notice"
          className="rounded-md border border-accent-primary/40 bg-accent-primary/10 px-3.5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-xs"
        >
          <p className="text-text-secondary">
            <span className="font-semibold text-text-primary">Custom Spec Active:</span> Quick Backtest only simulates built-in presets. Run multi-year, exchange-wide, funding-aware, and Spot BTC UTA collateral backtests in{' '}
            <span className="font-semibold text-text-primary">Strategy Lab</span>.
          </p>
          {onOpenStrategyLab && (
            <button
              type="button"
              onClick={onOpenStrategyLab}
              className="rounded-md bg-accent-primary px-3 py-1.5 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover transition-colors whitespace-nowrap shrink-0 min-h-[36px]"
            >
              Open Strategy Lab
            </button>
          )}
        </div>
      )}

      {/* SINGLE BACKTEST MODE */}
      {mode === 'single' && (
        <>
          {error && (
            <p role="alert" className="text-xs text-semantic-red">
              {error}
            </p>
          )}

          {!result && !error && (
            <div className="rounded-md border border-dashed border-border-strong bg-surface px-4 py-5 text-center text-xs text-text-muted">
              Adjust any preset, trading pair, risk %, ATR stop, or order mode above and click{' '}
              <span className="font-semibold text-text-primary">Run Backtest</span> to inspect simulated equity curve, Sharpe ratio, drawdown, and per-sleeve performance without modifying live settings.
            </div>
          )}

          {result && (
            <div className="space-y-4">
              {/* KPI Summary Strip */}
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
                <div className="rounded-md border border-border-subtle bg-surface p-2.5">
                  <span className="block text-[11px] text-text-muted">Total Return</span>
                  <span
                    className={`mt-0.5 block font-mono text-sm font-semibold tabular-nums ${
                      result.totalReturnPct >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                    }`}
                  >
                    {formatPct(result.totalReturnPct)}
                  </span>
                  <span className="block text-[10px] font-mono tabular-nums text-text-muted">
                    {formatUsdt(result.netPnl, true)}
                  </span>
                </div>

                <div className="rounded-md border border-border-subtle bg-surface p-2.5">
                  <span className="block text-[11px] text-text-muted">Final Equity</span>
                  <span className="mt-0.5 block font-mono text-sm font-semibold tabular-nums text-text-primary">
                    {formatUsdt(result.finalEquity)}
                  </span>
                  <span className="block text-[10px] font-mono tabular-nums text-text-muted">
                    Fees {formatUsdt(result.totalFees)}
                  </span>
                </div>

                <div className="rounded-md border border-border-subtle bg-surface p-2.5">
                  <span className="block text-[11px] text-text-muted">Max Drawdown</span>
                  <span className="mt-0.5 block font-mono text-sm font-semibold tabular-nums text-semantic-red">
                    -{result.maxDrawdownPct.toFixed(2)}%
                  </span>
                  <span className="block text-[10px] font-mono tabular-nums text-text-muted">
                    {result.barsSimulated} closed bars
                  </span>
                </div>

                <div className="rounded-md border border-border-subtle bg-surface p-2.5">
                  <span className="block text-[11px] text-text-muted">Sharpe (Ann.)</span>
                  <span className="mt-0.5 block font-mono text-sm font-semibold tabular-nums text-text-primary">
                    {result.sharpeRatio.toFixed(2)}
                  </span>
                  <span className="block text-[10px] font-mono tabular-nums text-text-muted">
                    PF {formatPf(result.profitFactor)}
                  </span>
                </div>

                <div className="rounded-md border border-border-subtle bg-surface p-2.5">
                  <span className="block text-[11px] text-text-muted">Win Rate</span>
                  <span className="mt-0.5 block font-mono text-sm font-semibold tabular-nums text-text-primary">
                    {result.winRatePct.toFixed(1)}%
                  </span>
                  <span className="block text-[10px] font-mono tabular-nums text-text-muted">
                    {result.totalTrades} trades
                  </span>
                </div>

                <div className="rounded-md border border-border-subtle bg-surface p-2.5">
                  <span className="block text-[11px] text-text-muted">Avg R-Multiple</span>
                  <span
                    className={`mt-0.5 block font-mono text-sm font-semibold tabular-nums ${
                      result.avgRMultiple >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                    }`}
                  >
                    {result.avgRMultiple >= 0 ? '+' : ''}
                    {result.avgRMultiple.toFixed(2)}R
                  </span>
                  <span className="block text-[10px] font-mono tabular-nums text-text-muted">
                    {draftParams.preset}
                  </span>
                </div>
              </div>

              {/* Equity Curve */}
              <div
                ref={chartContainerRef}
                data-testid="backtest-equity-chart"
                className="w-full h-[200px] rounded-md border border-border-subtle overflow-hidden"
              />

              {/* Per-Sleeve Backtest Attribution */}
              <div className="sm:hidden space-y-2">
                {result.sleeveSummaries.map((row) => (
                  <div
                    key={row.sleeveId}
                    className="rounded-md border border-border-subtle bg-surface p-2.5 space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="text-xs min-w-0 truncate">
                        <span className="font-semibold text-text-primary">{row.symbol}</span>
                        <span className="text-text-muted text-[11px] ml-1.5">
                          {row.engine === 'KELTNER_BREAKOUT' ? 'Keltner' : 'Supertrend'} · {row.timeframe}
                        </span>
                      </div>
                      <span
                        className={`font-mono text-xs font-semibold tabular-nums shrink-0 ${
                          row.netPnl >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                        }`}
                      >
                        {formatUsdt(row.netPnl, true)} ({formatPct(row.returnPct)})
                      </span>
                    </div>
                    <div className="grid grid-cols-4 gap-2 text-[11px] font-mono tabular-nums border-t border-border-subtle/60 pt-1.5">
                      <div>
                        <span className="block font-sans text-[10px] text-text-muted">Trades</span>
                        <span className="text-text-secondary">{row.trades}</span>
                      </div>
                      <div>
                        <span className="block font-sans text-[10px] text-text-muted">Win Rate</span>
                        <span className="text-text-secondary">{row.winRatePct.toFixed(1)}%</span>
                      </div>
                      <div>
                        <span className="block font-sans text-[10px] text-text-muted">Avg R</span>
                        <span
                          className={
                            row.avgRMultiple >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                          }
                        >
                          {row.avgRMultiple >= 0 ? '+' : ''}
                          {row.avgRMultiple.toFixed(2)}R
                        </span>
                      </div>
                      <div className="text-right">
                        <span className="block font-sans text-[10px] text-text-muted">PF</span>
                        <span className="text-text-secondary">{formatPf(row.profitFactor)}</span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              <div className="hidden sm:block overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-border-subtle text-[11px] font-medium text-text-muted">
                      <th className="py-2 pr-2">Sleeve</th>
                      <th className="py-2 px-2 text-right">Trades</th>
                      <th className="py-2 px-2 text-right">Win Rate</th>
                      <th className="py-2 px-2 text-right">Avg R</th>
                      <th className="py-2 px-2 text-right">PF</th>
                      <th className="py-2 pl-2 text-right">Net PnL</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border-subtle/60 font-mono tabular-nums">
                    {result.sleeveSummaries.map((row) => (
                      <tr key={row.sleeveId} className="hover:bg-surface-hover/40">
                        <td className="py-2 pr-2 font-sans">
                          <span className="font-semibold text-text-primary">{row.symbol}</span>
                          <span className="text-text-muted text-[11px] ml-1.5">
                            {row.engine === 'KELTNER_BREAKOUT' ? 'Keltner' : 'Supertrend'} · {row.timeframe}
                          </span>
                        </td>
                        <td className="py-2 px-2 text-right text-text-secondary">{row.trades}</td>
                        <td className="py-2 px-2 text-right text-text-secondary">
                          {row.winRatePct.toFixed(1)}%
                        </td>
                        <td
                          className={`py-2 px-2 text-right ${
                            row.avgRMultiple >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                          }`}
                        >
                          {row.avgRMultiple >= 0 ? '+' : ''}
                          {row.avgRMultiple.toFixed(2)}R
                        </td>
                        <td className="py-2 px-2 text-right text-text-secondary">
                          {formatPf(row.profitFactor)}
                        </td>
                        <td
                          className={`py-2 pl-2 text-right font-semibold ${
                            row.netPnl >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                          }`}
                        >
                          {formatUsdt(row.netPnl, true)} ({formatPct(row.returnPct)})
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}

      {/* PARAMETER OPTIMIZER MODE */}
      {mode === 'optimizer' && (
        <div className="space-y-4">
          <div className="rounded-md border border-border-subtle bg-surface p-3.5 space-y-3">
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3">
              {/* Objective */}
              <div>
                <label htmlFor="opt-objective" className="block text-[11px] text-text-muted mb-1">
                  Ranking Objective
                </label>
                <select
                  id="opt-objective"
                  value={objective}
                  onChange={(e) => setObjective(e.target.value as OptimizeObjective)}
                  className="w-full rounded-md border border-border-strong bg-surface-elevated px-2.5 py-2 text-xs text-text-primary min-h-[38px]"
                >
                  <option value="SHARPE">Sharpe Ratio (Ann.)</option>
                  <option value="RETURN_DD">Return / Max Drawdown</option>
                  <option value="PROFIT_FACTOR">Profit Factor</option>
                  <option value="NET_RETURN">Total Return (%)</option>
                </select>
              </div>

              {/* Stop Mode */}
              <div>
                <label htmlFor="opt-stop-mode" className="block text-[11px] text-text-muted mb-1">
                  Exit Stop Mode
                </label>
                <select
                  id="opt-stop-mode"
                  value={stopMode}
                  onChange={(e) => setStopMode(e.target.value as 'BOTH' | 'FIXED' | 'TRAILING')}
                  className="w-full rounded-md border border-border-strong bg-surface-elevated px-2.5 py-2 text-xs text-text-primary min-h-[38px]"
                >
                  <option value="BOTH">Compare Fixed TP + Trailing</option>
                  <option value="FIXED">Fixed R-Multiple TP Only</option>
                  <option value="TRAILING">Trailing ATR Stop Only</option>
                </select>
              </div>

              {/* SL ATR Multipliers */}
              <div>
                <span className="block text-[11px] text-text-muted mb-1">SL ATR Multipliers</span>
                <div className="grid grid-cols-4 gap-1.5">
                  {SL_ATR_CHOICES.map((val) => {
                    const active = slAtrValues.includes(val);
                    return (
                      <button
                        key={val}
                        type="button"
                        onClick={() => toggleNumberChoice(val, slAtrValues, setSlAtrValues)}
                        className={`rounded border px-1.5 py-1.5 text-xs font-mono tabular-nums transition-colors min-h-[38px] ${
                          active
                            ? 'border-accent-primary bg-accent-primary/20 text-text-primary font-semibold'
                            : 'border-border-subtle bg-surface-elevated text-text-muted hover:text-text-primary'
                        }`}
                      >
                        {val.toFixed(1)}x
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* TP R-Multiples */}
              <div>
                <span className="block text-[11px] text-text-muted mb-1">
                  Fixed TP (R){stopMode === 'TRAILING' ? ' — N/A' : ''}
                </span>
                <div className="grid grid-cols-4 gap-1.5">
                  {TP_R_CHOICES.map((val) => {
                    const active = tpRValues.includes(val);
                    return (
                      <button
                        key={val}
                        type="button"
                        disabled={stopMode === 'TRAILING'}
                        onClick={() => toggleNumberChoice(val, tpRValues, setTpRValues)}
                        className={`rounded border px-1.5 py-1.5 text-xs font-mono tabular-nums transition-colors disabled:opacity-35 min-h-[38px] ${
                          active
                            ? 'border-accent-primary bg-accent-primary/20 text-text-primary font-semibold'
                            : 'border-border-subtle bg-surface-elevated text-text-muted hover:text-text-primary'
                        }`}
                      >
                        {val.toFixed(1)}R
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border-subtle/70">
              <span
                className={`text-xs font-mono tabular-nums ${
                  totalCombos > MAX_COMBOS ? 'text-semantic-red' : 'text-text-muted'
                }`}
              >
                Grid size: {totalCombos} / {MAX_COMBOS} combinations
              </span>
              <button
                type="button"
                disabled={optRunning || totalCombos === 0 || totalCombos > MAX_COMBOS}
                onClick={() => void handleRunOptimizer()}
                className="inline-flex items-center gap-1.5 rounded-md bg-accent-primary px-4 py-2 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover disabled:opacity-50 transition-colors whitespace-nowrap min-h-[38px]"
              >
                <Play className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{optRunning ? 'Sweeping Grid...' : 'Run Sweep'}</span>
              </button>
            </div>
          </div>

          {optError && (
            <p role="alert" className="text-xs text-semantic-red">
              {optError}
            </p>
          )}

          {!optResult && !optError && (
            <div className="rounded-md border border-dashed border-border-strong bg-surface px-4 py-5 text-center text-xs text-text-muted">
              Select SL ATR and TP R-multiple candidates above and click{' '}
              <span className="font-semibold text-text-primary">Run Sweep</span> to rank combinations by Sharpe, Return/DD, Profit Factor, or Net Return. Apply any winner straight into your draft strategy.
            </div>
          )}

          {optResult && (
            <div className="space-y-3" data-testid="optimizer-results">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-text-muted font-mono tabular-nums">
                <span>
                  Evaluated {optResult.evaluatedCount} setups across {optResult.barsSimulated} closed bars in{' '}
                  {optResult.durationMs}ms
                </span>
                <span>Showing top {optResult.candidates.length}</span>
              </div>

              {/* Mobile Stacked Cards */}
              <div className="sm:hidden space-y-2">
                {optResult.candidates.map((cand) => {
                  const isApplied = appliedRank === cand.rank;
                  return (
                    <div
                      key={`${cand.rank}-${cand.slAtrMultiplier}-${cand.tpRMultiple}-${cand.useTrailingAtrStop}`}
                      className="rounded-md border border-border-subtle bg-surface p-3 space-y-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="font-mono text-xs font-semibold text-accent-primary">
                            #{cand.rank}
                          </span>
                          <span className="font-mono text-xs font-semibold text-text-primary truncate">
                            SL {cand.slAtrMultiplier.toFixed(1)}x ·{' '}
                            {cand.useTrailingAtrStop
                              ? `Trail ${cand.trailingAtrMultiplier.toFixed(1)}x`
                              : `TP ${cand.tpRMultiple.toFixed(1)}R`}
                          </span>
                        </div>
                        {onApplyOptimized && (
                          <button
                            type="button"
                            onClick={() => handleApplyCandidate(cand)}
                            className={`inline-flex items-center gap-1 rounded border px-2.5 py-1 text-[11px] font-medium transition-colors shrink-0 min-h-[32px] ${
                              isApplied
                                ? 'border-semantic-green/50 bg-semantic-green-muted/40 text-semantic-green'
                                : 'border-border-strong bg-surface-elevated text-text-primary hover:bg-surface-hover'
                            }`}
                          >
                            {isApplied && <Check className="h-3 w-3" aria-hidden="true" />}
                            <span>{isApplied ? 'Applied' : 'Apply'}</span>
                          </button>
                        )}
                      </div>
                      <div className="grid grid-cols-4 gap-2 text-[11px] font-mono tabular-nums border-t border-border-subtle/60 pt-2">
                        <div>
                          <span className="block font-sans text-[10px] text-text-muted">Return</span>
                          <span
                            className={
                              cand.totalReturnPct >= 0
                                ? 'text-semantic-green font-semibold'
                                : 'text-semantic-red font-semibold'
                            }
                          >
                            {formatPct(cand.totalReturnPct)}
                          </span>
                        </div>
                        <div>
                          <span className="block font-sans text-[10px] text-text-muted">Max DD</span>
                          <span className="text-semantic-red">-{cand.maxDrawdownPct.toFixed(1)}%</span>
                        </div>
                        <div>
                          <span className="block font-sans text-[10px] text-text-muted">Sharpe</span>
                          <span className="text-text-primary">{cand.sharpeRatio.toFixed(2)}</span>
                        </div>
                        <div className="text-right">
                          <span className="block font-sans text-[10px] text-text-muted">PF / #</span>
                          <span className="text-text-secondary whitespace-nowrap">
                            {formatPf(cand.profitFactor)} · {cand.totalTrades}
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Desktop Table */}
              <div className="hidden sm:block overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-border-subtle text-[11px] font-medium text-text-muted">
                      <th className="py-2 pr-2">Rank</th>
                      <th className="py-2 px-2">SL ATR</th>
                      <th className="py-2 px-2">Exit Rule</th>
                      <th className="py-2 px-2 text-right">Return</th>
                      <th className="py-2 px-2 text-right">Max DD</th>
                      <th className="py-2 px-2 text-right">Sharpe</th>
                      <th className="py-2 px-2 text-right">PF</th>
                      <th className="py-2 px-2 text-right">Win %</th>
                      <th className="py-2 px-2 text-right">Trades</th>
                      {onApplyOptimized && <th className="py-2 pl-2 text-right">Action</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border-subtle/60 font-mono tabular-nums">
                    {optResult.candidates.map((cand) => {
                      const isApplied = appliedRank === cand.rank;
                      return (
                        <tr
                          key={`${cand.rank}-${cand.slAtrMultiplier}-${cand.tpRMultiple}-${cand.useTrailingAtrStop}`}
                          className="hover:bg-surface-hover/40"
                        >
                          <td className="py-2 pr-2 font-semibold text-accent-primary">
                            #{cand.rank}
                          </td>
                          <td className="py-2 px-2 text-text-primary">
                            {cand.slAtrMultiplier.toFixed(1)}x
                          </td>
                          <td className="py-2 px-2 text-text-secondary">
                            {cand.useTrailingAtrStop
                              ? `Trailing ${cand.trailingAtrMultiplier.toFixed(1)}x ATR`
                              : `Fixed ${cand.tpRMultiple.toFixed(1)}R TP`}
                          </td>
                          <td
                            className={`py-2 px-2 text-right font-semibold ${
                              cand.totalReturnPct >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                            }`}
                          >
                            {formatPct(cand.totalReturnPct)}
                          </td>
                          <td className="py-2 px-2 text-right text-semantic-red">
                            -{cand.maxDrawdownPct.toFixed(2)}%
                          </td>
                          <td className="py-2 px-2 text-right text-text-primary">
                            {cand.sharpeRatio.toFixed(2)}
                          </td>
                          <td className="py-2 px-2 text-right text-text-secondary">
                            {formatPf(cand.profitFactor)}
                          </td>
                          <td className="py-2 px-2 text-right text-text-secondary">
                            {cand.winRatePct.toFixed(1)}%
                          </td>
                          <td className="py-2 px-2 text-right text-text-muted">
                            {cand.totalTrades}
                          </td>
                          {onApplyOptimized && (
                            <td className="py-2 pl-2 text-right font-sans">
                              <button
                                type="button"
                                onClick={() => handleApplyCandidate(cand)}
                                className={`inline-flex items-center gap-1 rounded border px-2.5 py-1 text-[11px] font-medium transition-colors whitespace-nowrap min-h-[30px] ${
                                  isApplied
                                    ? 'border-semantic-green/50 bg-semantic-green-muted/40 text-semantic-green'
                                    : 'border-border-strong bg-surface text-text-primary hover:bg-surface-hover'
                                }`}
                              >
                                {isApplied && <Check className="h-3 w-3" aria-hidden="true" />}
                                <span>{isApplied ? 'Applied' : 'Apply to Draft'}</span>
                              </button>
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
};
