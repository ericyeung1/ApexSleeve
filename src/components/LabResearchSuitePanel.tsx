import React, { useEffect, useMemo, useState } from 'react';
import { Activity, Grid3X3, Layers, Play, ShieldAlert } from 'lucide-react';
import type {
  LabParameterSweepResult,
  LabPortfolioCombineResult,
  LabRunDetail,
  LabRunSummary,
  LabStressTestResult,
  LabSweepParamKey,
  LabWalkForwardResult,
} from '../../shared/schemas/trading';
import { formatPct, formatUsdt } from '../utils/format';
import type { LabWriteRequestFn } from './StrategyLabPanel';

interface LabResearchSuitePanelProps {
  selectedRun: LabRunDetail;
  allRuns: readonly LabRunSummary[];
  onLabWriteRequest: LabWriteRequestFn;
}

type ResearchTab = 'walk-forward' | 'sweep' | 'stress' | 'combine';

const SWEEP_PARAM_OPTIONS: { key: LabSweepParamKey; label: string; defaultVals: string }[] = [
  { key: 'slAtrMultiplier', label: 'Stop Loss ATR Mult', defaultVals: '1.5, 2.0, 2.5, 3.0' },
  { key: 'tpRMultiple', label: 'Take Profit (R)', defaultVals: '2.0, 3.0, 4.0' },
  { key: 'maxConcurrentPositions', label: 'Max Concurrent Slots', defaultVals: '4, 6, 8, 10' },
  { key: 'riskPerTradePct', label: 'Risk per Trade (%)', defaultVals: '0.5, 1.0, 1.5, 2.0' },
  { key: 'maxHoldBars', label: 'Max Hold Bars', defaultVals: '3, 5, 7, 10' },
  { key: 'slotNotionalPct', label: 'Slot Notional (%)', defaultVals: '5, 10, 15, 20' },
  { key: 'feeBpsTaker', label: 'Taker Fee (bps)', defaultVals: '3, 5.5, 8, 11' },
  { key: 'slippageBps', label: 'Slippage (bps)', defaultVals: '1, 2, 5, 10' },
];

function parseNumericList(raw: string): number[] {
  return raw
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n))
    .slice(0, 5);
}

function formatDateIso(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

export const LabResearchSuitePanel: React.FC<LabResearchSuitePanelProps> = ({
  selectedRun,
  allRuns,
  onLabWriteRequest,
}) => {
  const [tab, setTab] = useState<ResearchTab>('walk-forward');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Walk-forward state
  const [wfFolds, setWfFolds] = useState(4);
  const [wfIsRatio, setWfIsRatio] = useState(0.7);
  const [wfResult, setWfResult] = useState<LabWalkForwardResult | null>(null);

  // 2D sweep state
  const [paramX, setParamX] = useState<LabSweepParamKey>('maxConcurrentPositions');
  const [valuesXText, setValuesXText] = useState('4, 6, 8, 10');
  const [paramY, setParamY] = useState<LabSweepParamKey>('slippageBps');
  const [valuesYText, setValuesYText] = useState('1, 2, 5, 10');
  const [heatmapMetric, setHeatmapMetric] = useState<'sharpe' | 'return' | 'dd'>('sharpe');
  const [sweepResult, setSweepResult] = useState<LabParameterSweepResult | null>(null);

  // Stress test state
  const [mcIterations, setMcIterations] = useState(400);
  const [btcCrashPct, setBtcCrashPct] = useState(30);
  const [stressResult, setStressResult] = useState<LabStressTestResult | null>(null);

  // Portfolio combiner state
  const completedRuns = useMemo(
    () => allRuns.filter((r) => r.status === 'COMPLETED' && r.metrics !== null),
    [allRuns]
  );
  const [combineWeights, setCombineWeights] = useState<Record<string, number>>({});
  const [combineInitialEquity, setCombineInitialEquity] = useState(25000);
  const [combineResult, setCombineResult] = useState<LabPortfolioCombineResult | null>(null);

  useEffect(() => {
    setWfResult(null);
    setSweepResult(null);
    setStressResult(null);
    setError(null);
  }, [selectedRun.id]);

  useEffect(() => {
    if (completedRuns.length >= 2 && Object.keys(combineWeights).length === 0) {
      setCombineWeights({
        [completedRuns[0]!.id]: 50,
        [completedRuns[1]!.id]: 50,
      });
    }
  }, [completedRuns, combineWeights]);

  const handleRunWalkForward = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await onLabWriteRequest<LabWalkForwardResult>(
        '/api/lab/research/walk-forward',
        'POST',
        {
          runId: selectedRun.id,
          folds: wfFolds,
          inSampleRatio: wfIsRatio,
        }
      );
      if (!res.ok || !res.data) {
        setError(res.error ?? 'Walk-forward analysis failed');
      } else {
        setWfResult(res.data);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRunSweep = async () => {
    const valuesX = parseNumericList(valuesXText);
    const valuesY = parseNumericList(valuesYText);
    if (valuesX.length < 2 || valuesY.length < 2) {
      setError('Provide 2 to 5 comma-separated numbers for both X and Y axes.');
      return;
    }
    if (paramX === paramY) {
      setError('Select two different parameters for the 2D sweep axes.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await onLabWriteRequest<LabParameterSweepResult>(
        '/api/lab/research/sweep',
        'POST',
        {
          runId: selectedRun.id,
          paramX,
          valuesX,
          paramY,
          valuesY,
        }
      );
      if (!res.ok || !res.data) {
        setError(res.error ?? 'Parameter sweep failed');
      } else {
        setSweepResult(res.data);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRunStress = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await onLabWriteRequest<LabStressTestResult>(
        '/api/lab/research/stress-test',
        'POST',
        {
          runId: selectedRun.id,
          iterations: mcIterations,
          btcCrashPct,
        }
      );
      if (!res.ok || !res.data) {
        setError(res.error ?? 'Stress test suite failed');
      } else {
        setStressResult(res.data);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleToggleCombineRun = (runId: string) => {
    setCombineWeights((prev) => {
      const next = { ...prev };
      if (next[runId] !== undefined) {
        delete next[runId];
      } else if (Object.keys(next).length < 5) {
        next[runId] = 50;
      }
      return next;
    });
  };

  const handleRunCombine = async () => {
    const items = Object.entries(combineWeights)
      .filter(([, w]) => w > 0)
      .map(([runId, weight]) => ({ runId, weight }));
    if (items.length < 2) {
      setError('Select at least 2 completed runs with positive weights to combine.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await onLabWriteRequest<LabPortfolioCombineResult>(
        '/api/lab/research/combine',
        'POST',
        {
          items,
          initialEquity: combineInitialEquity,
        }
      );
      if (!res.ok || !res.data) {
        setError(res.error ?? 'Portfolio combination failed');
      } else {
        setCombineResult(res.data);
      }
    } finally {
      setBusy(false);
    }
  };

  const tabButton = (id: ResearchTab, label: string, icon: React.ReactNode) => (
    <button
      type="button"
      onClick={() => {
        setTab(id);
        setError(null);
      }}
      className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors min-h-[44px] sm:min-h-[34px] whitespace-nowrap shrink-0 ${
        tab === id
          ? 'bg-accent-primary text-text-primary font-semibold'
          : 'text-text-secondary hover:text-text-primary hover:bg-surface-hover'
      }`}
    >
      {icon}
      <span>{label}</span>
    </button>
  );

  return (
    <div
      data-testid="lab-research-suite"
      className="mt-5 pt-5 border-t border-border-subtle space-y-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h4 className="text-sm font-semibold text-text-primary">
            Quantitative Robustness &amp; Portfolio Research
          </h4>
          <p className="text-xs text-text-muted">
            Walk-forward validation, 2D parameter sensitivity heatmaps, Monte Carlo stress tests, and multi-strategy portfolio blending
          </p>
        </div>

        <div className="flex flex-nowrap items-center gap-1 overflow-x-auto no-scrollbar rounded-md border border-border-subtle bg-surface p-1 w-full sm:w-auto">
          {tabButton('walk-forward', 'Walk-Forward', <Activity className="h-3.5 w-3.5" aria-hidden="true" />)}
          {tabButton('sweep', '2D Sweep', <Grid3X3 className="h-3.5 w-3.5" aria-hidden="true" />)}
          {tabButton('stress', 'Stress Tests', <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />)}
          {tabButton('combine', 'Combiner', <Layers className="h-3.5 w-3.5" aria-hidden="true" />)}
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-md border border-semantic-red/40 bg-semantic-red-muted/20 px-3 py-2 text-xs text-semantic-red"
        >
          {error}
        </div>
      )}

      {/* TAB 1: WALK-FORWARD */}
      {tab === 'walk-forward' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-end gap-3">
            <div>
              <label htmlFor="wf-folds" className="block text-[11px] text-text-muted mb-1">
                Rolling Folds (2–6)
              </label>
              <input
                id="wf-folds"
                type="number"
                min={2}
                max={6}
                value={wfFolds}
                onChange={(e) => setWfFolds(Number(e.target.value))}
                className="w-24 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-mono tabular-nums text-text-primary min-h-[44px] sm:min-h-[36px]"
              />
            </div>
            <div>
              <label htmlFor="wf-ratio" className="block text-[11px] text-text-muted mb-1">
                In-Sample Split (0.5–0.85)
              </label>
              <input
                id="wf-ratio"
                type="number"
                min={0.5}
                max={0.85}
                step={0.05}
                value={wfIsRatio}
                onChange={(e) => setWfIsRatio(Number(e.target.value))}
                className="w-28 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-mono tabular-nums text-text-primary min-h-[44px] sm:min-h-[36px]"
              />
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleRunWalkForward()}
              className="inline-flex items-center justify-center gap-1.5 rounded-md bg-accent-primary px-3.5 py-1.5 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover disabled:opacity-50 min-h-[44px] sm:min-h-[36px]"
            >
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{busy ? 'Running Folds...' : 'Run Walk-Forward'}</span>
            </button>
          </div>

          {wfResult && (
            <div className="space-y-3">
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 text-xs">
                <div className="rounded-md border border-border-subtle bg-surface p-2.5">
                  <span className="block text-[11px] text-text-muted">Avg IS Sharpe</span>
                  <span className="mt-0.5 block font-mono font-semibold text-text-primary tabular-nums">
                    {wfResult.avgIsSharpe.toFixed(2)}
                  </span>
                </div>
                <div className="rounded-md border border-border-subtle bg-surface p-2.5">
                  <span className="block text-[11px] text-text-muted">Avg OOS Sharpe</span>
                  <span
                    className={`mt-0.5 block font-mono font-semibold tabular-nums ${
                      wfResult.avgOosSharpe >= 0.7
                        ? 'text-semantic-green'
                        : wfResult.avgOosSharpe >= 0.25
                          ? 'text-semantic-amber'
                          : 'text-semantic-red'
                    }`}
                  >
                    {wfResult.avgOosSharpe.toFixed(2)}
                  </span>
                </div>
                <div className="rounded-md border border-border-subtle bg-surface p-2.5">
                  <span className="block text-[11px] text-text-muted">Sharpe Retention</span>
                  <span className="mt-0.5 block font-mono font-semibold text-text-primary tabular-nums">
                    {wfResult.oosSharpeRetentionPct.toFixed(1)}%
                  </span>
                </div>
                <div className="rounded-md border border-border-subtle bg-surface p-2.5">
                  <span className="block text-[11px] text-text-muted">Worst OOS DD</span>
                  <span className="mt-0.5 block font-mono font-semibold text-semantic-red tabular-nums">
                    -{wfResult.worstOosMaxDdPct.toFixed(2)}%
                  </span>
                </div>
                <div className="col-span-2 sm:col-span-1 rounded-md border border-border-subtle bg-surface p-2.5">
                  <span className="block text-[11px] text-text-muted">Robustness Verdict</span>
                  <span
                    className={`mt-0.5 block font-mono font-semibold ${
                      wfResult.verdict === 'ROBUST'
                        ? 'text-semantic-green'
                        : wfResult.verdict === 'BORDERLINE'
                          ? 'text-semantic-amber'
                          : 'text-semantic-red'
                    }`}
                  >
                    {wfResult.verdict.replace('_', ' ')}
                  </span>
                </div>
              </div>

              <div className="sm:hidden space-y-2">
                {wfResult.folds.map((f) => (
                  <div
                    key={f.fold}
                    className="rounded-md border border-border-subtle bg-surface p-3 space-y-2 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2 font-mono tabular-nums">
                      <span className="font-semibold text-text-primary">Fold #{f.fold}</span>
                      <span
                        className={`font-semibold ${
                          f.oosReturnPct >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                        }`}
                      >
                        OOS {formatPct(f.oosReturnPct)}
                      </span>
                    </div>
                    <div className="space-y-0.5 text-[11px] font-mono text-text-muted">
                      <div>
                        IS: {formatDateIso(f.inSampleStart)} → {formatDateIso(f.inSampleEnd)}
                      </div>
                      <div>
                        OOS: {formatDateIso(f.outOfSampleStart)} → {formatDateIso(f.outOfSampleEnd)}
                      </div>
                    </div>
                    <div className="grid grid-cols-3 gap-2 pt-1.5 border-t border-border-subtle/60 font-mono tabular-nums text-[11px]">
                      <div>
                        <span className="block font-sans text-text-muted">IS Ret / S</span>
                        <span className="text-text-secondary">
                          {formatPct(f.isReturnPct)} · {f.isSharpe.toFixed(2)}
                        </span>
                      </div>
                      <div className="text-center">
                        <span className="block font-sans text-text-muted">OOS Sharpe</span>
                        <span className="text-text-primary">{f.oosSharpe.toFixed(2)}</span>
                      </div>
                      <div className="text-right">
                        <span className="block font-sans text-text-muted">DD / Trd</span>
                        <span className="text-semantic-red">
                          -{f.oosMaxDdPct.toFixed(1)}%
                        </span>{' '}
                        <span className="text-text-muted">({f.oosTrades})</span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              <div className="hidden sm:block overflow-x-auto">
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-border-subtle text-[11px] text-text-muted">
                      <th className="py-1.5 pr-3 font-medium">Fold</th>
                      <th className="py-1.5 pr-3 font-medium">In-Sample Window</th>
                      <th className="py-1.5 pr-3 font-medium text-right">IS Ret / Sharpe</th>
                      <th className="py-1.5 pr-3 font-medium">Out-of-Sample Window</th>
                      <th className="py-1.5 pr-3 font-medium text-right">OOS Ret</th>
                      <th className="py-1.5 pr-3 font-medium text-right">OOS Sharpe</th>
                      <th className="py-1.5 pr-3 font-medium text-right">OOS Max DD</th>
                      <th className="py-1.5 font-medium text-right">OOS Trades</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border-subtle font-mono tabular-nums">
                    {wfResult.folds.map((f) => (
                      <tr key={f.fold}>
                        <td className="py-1.5 pr-3 text-text-primary font-semibold">#{f.fold}</td>
                        <td className="py-1.5 pr-3 text-text-muted">
                          {formatDateIso(f.inSampleStart)} → {formatDateIso(f.inSampleEnd)}
                        </td>
                        <td className="py-1.5 pr-3 text-right text-text-secondary">
                          {formatPct(f.isReturnPct)} · {f.isSharpe.toFixed(2)}
                        </td>
                        <td className="py-1.5 pr-3 text-text-muted">
                          {formatDateIso(f.outOfSampleStart)} → {formatDateIso(f.outOfSampleEnd)}
                        </td>
                        <td
                          className={`py-1.5 pr-3 text-right ${
                            f.oosReturnPct >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                          }`}
                        >
                          {formatPct(f.oosReturnPct)}
                        </td>
                        <td className="py-1.5 pr-3 text-right text-text-primary">
                          {f.oosSharpe.toFixed(2)}
                        </td>
                        <td className="py-1.5 pr-3 text-right text-semantic-red">
                          -{f.oosMaxDdPct.toFixed(2)}%
                        </td>
                        <td className="py-1.5 text-right text-text-secondary">{f.oosTrades}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 2: 2D PARAMETER SWEEP */}
      {tab === 'sweep' && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3 items-end">
            <div>
              <label htmlFor="sweep-px" className="block text-[11px] text-text-muted mb-1">
                X-Axis Parameter
              </label>
              <select
                id="sweep-px"
                value={paramX}
                onChange={(e) => {
                  const nextKey = e.target.value as LabSweepParamKey;
                  setParamX(nextKey);
                  const found = SWEEP_PARAM_OPTIONS.find((o) => o.key === nextKey);
                  if (found) setValuesXText(found.defaultVals);
                }}
                className="w-full rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs text-text-primary min-h-[44px] sm:min-h-[36px]"
              >
                {SWEEP_PARAM_OPTIONS.map((o) => (
                  <option key={o.key} value={o.key}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="sweep-vx" className="block text-[11px] text-text-muted mb-1">
                X Values (2–5 comma-sep)
              </label>
              <input
                id="sweep-vx"
                type="text"
                value={valuesXText}
                onChange={(e) => setValuesXText(e.target.value)}
                className="w-full rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-mono text-text-primary min-h-[44px] sm:min-h-[36px]"
              />
            </div>
            <div>
              <label htmlFor="sweep-py" className="block text-[11px] text-text-muted mb-1">
                Y-Axis Parameter
              </label>
              <select
                id="sweep-py"
                value={paramY}
                onChange={(e) => {
                  const nextKey = e.target.value as LabSweepParamKey;
                  setParamY(nextKey);
                  const found = SWEEP_PARAM_OPTIONS.find((o) => o.key === nextKey);
                  if (found) setValuesYText(found.defaultVals);
                }}
                className="w-full rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs text-text-primary min-h-[44px] sm:min-h-[36px]"
              >
                {SWEEP_PARAM_OPTIONS.map((o) => (
                  <option key={o.key} value={o.key}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="sweep-vy" className="block text-[11px] text-text-muted mb-1">
                Y Values (2–5 comma-sep)
              </label>
              <input
                id="sweep-vy"
                type="text"
                value={valuesYText}
                onChange={(e) => setValuesYText(e.target.value)}
                className="w-full rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-mono text-text-primary min-h-[44px] sm:min-h-[36px]"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleRunSweep()}
              className="inline-flex items-center justify-center gap-1.5 rounded-md bg-accent-primary px-3.5 py-1.5 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover disabled:opacity-50 min-h-[44px] sm:min-h-[36px]"
            >
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{busy ? 'Running Grid...' : 'Run 2D Sweep'}</span>
            </button>

            {sweepResult && (
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                <span className="text-text-muted">Cell Metric:</span>
                {(['sharpe', 'return', 'dd'] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setHeatmapMetric(m)}
                    className={`rounded px-2.5 py-1.5 text-xs min-h-[40px] sm:min-h-[28px] ${
                      heatmapMetric === m
                        ? 'bg-surface-hover text-text-primary font-semibold'
                        : 'text-text-muted hover:text-text-primary'
                    }`}
                  >
                    {m === 'sharpe' ? 'Sharpe' : m === 'return' ? 'Return %' : 'Max DD %'}
                  </button>
                ))}
              </div>
            )}
          </div>

          {sweepResult && (
            <div className="space-y-2.5">
              {sweepResult.bestCell && (
                <p className="text-xs text-text-secondary font-mono tabular-nums">
                  Best Plateau Cell: {sweepResult.paramX}={sweepResult.bestCell.x} ·{' '}
                  {sweepResult.paramY}={sweepResult.bestCell.y} · Sharpe{' '}
                  <span className="text-semantic-green font-semibold">
                    {sweepResult.bestCell.sharpeRatio.toFixed(2)}
                  </span>{' '}
                  · Return {formatPct(sweepResult.bestCell.totalReturnPct)} · Max DD -
                  {sweepResult.bestCell.maxDrawdownPct.toFixed(2)}%
                </p>
              )}

              <div className="overflow-x-auto">
                <table className="w-full text-center text-xs border-collapse font-mono tabular-nums">
                  <thead>
                    <tr className="border-b border-border-subtle text-[11px] text-text-muted">
                      <th className="py-1.5 pr-3 text-left font-sans font-medium">
                        {sweepResult.paramY} \ {sweepResult.paramX}
                      </th>
                      {sweepResult.valuesX.map((vx) => (
                        <th key={vx} className="py-1.5 px-2 font-medium">
                          {vx}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border-subtle">
                    {sweepResult.valuesY.map((vy) => (
                      <tr key={vy}>
                        <td className="py-2 pr-3 text-left text-text-muted font-medium">{vy}</td>
                        {sweepResult.valuesX.map((vx) => {
                          const cell = sweepResult.cells.find((c) => c.x === vx && c.y === vy);
                          if (!cell) return <td key={vx} className="py-2 px-2 text-text-muted">—</td>;
                          const isBest =
                            sweepResult.bestCell?.x === vx && sweepResult.bestCell?.y === vy;
                          const valText =
                            heatmapMetric === 'sharpe'
                              ? cell.sharpeRatio.toFixed(2)
                              : heatmapMetric === 'return'
                                ? formatPct(cell.totalReturnPct)
                                : `-${cell.maxDrawdownPct.toFixed(1)}%`;
                          const toneClass =
                            heatmapMetric === 'dd'
                              ? cell.maxDrawdownPct <= 15
                                ? 'bg-semantic-green/15 text-semantic-green'
                                : cell.maxDrawdownPct <= 30
                                  ? 'bg-semantic-amber/15 text-semantic-amber'
                                  : 'bg-semantic-red/15 text-semantic-red'
                              : (heatmapMetric === 'sharpe' ? cell.sharpeRatio : cell.totalReturnPct) >= 1
                                ? 'bg-semantic-green/15 text-semantic-green'
                                : (heatmapMetric === 'sharpe' ? cell.sharpeRatio : cell.totalReturnPct) >= 0
                                  ? 'bg-surface text-text-primary'
                                  : 'bg-semantic-red/15 text-semantic-red';
                          return (
                            <td
                              key={vx}
                              className={`py-2 px-2 border border-border-subtle ${toneClass} ${
                                isBest ? 'ring-1 ring-inset ring-accent-primary font-semibold' : ''
                              }`}
                              title={`Return ${formatPct(cell.totalReturnPct)} · Sharpe ${cell.sharpeRatio.toFixed(2)} · Max DD -${cell.maxDrawdownPct.toFixed(2)}% · ${cell.totalTrades} trades`}
                            >
                              {valText}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 3: MONTE CARLO & STRESS SCENARIOS */}
      {tab === 'stress' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-end gap-3">
            <div>
              <label htmlFor="mc-iter" className="block text-[11px] text-text-muted mb-1">
                Bootstrap Paths (100–1000)
              </label>
              <input
                id="mc-iter"
                type="number"
                min={100}
                max={1000}
                step={50}
                value={mcIterations}
                onChange={(e) => setMcIterations(Number(e.target.value))}
                className="w-32 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-mono tabular-nums text-text-primary min-h-[44px] sm:min-h-[36px]"
              />
            </div>
            <div>
              <label htmlFor="btc-crash" className="block text-[11px] text-text-muted mb-1">
                BTC Flash Crash Shock (%)
              </label>
              <input
                id="btc-crash"
                type="number"
                min={10}
                max={60}
                step={5}
                value={btcCrashPct}
                onChange={(e) => setBtcCrashPct(Number(e.target.value))}
                className="w-32 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-mono tabular-nums text-text-primary min-h-[44px] sm:min-h-[36px]"
              />
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleRunStress()}
              className="inline-flex items-center justify-center gap-1.5 rounded-md bg-accent-primary px-3.5 py-1.5 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover disabled:opacity-50 min-h-[44px] sm:min-h-[36px]"
            >
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{busy ? 'Running Stress Suite...' : 'Run Stress Tests'}</span>
            </button>
          </div>

          {stressResult && (
            <div className="space-y-4">
              <div className="grid grid-cols-2 sm:grid-cols-6 gap-2.5 text-xs">
                <div className="rounded-md border border-border-subtle bg-surface p-2.5">
                  <span className="block text-[11px] text-text-muted">MC P5 Return</span>
                  <span className="mt-0.5 block font-mono font-semibold text-text-primary tabular-nums">
                    {formatPct(stressResult.monteCarlo.p5ReturnPct)}
                  </span>
                </div>
                <div className="rounded-md border border-border-subtle bg-surface p-2.5">
                  <span className="block text-[11px] text-text-muted">MC Median Return</span>
                  <span className="mt-0.5 block font-mono font-semibold text-semantic-green tabular-nums">
                    {formatPct(stressResult.monteCarlo.p50ReturnPct)}
                  </span>
                </div>
                <div className="rounded-md border border-border-subtle bg-surface p-2.5">
                  <span className="block text-[11px] text-text-muted">MC P95 Return</span>
                  <span className="mt-0.5 block font-mono font-semibold text-semantic-green tabular-nums">
                    {formatPct(stressResult.monteCarlo.p95ReturnPct)}
                  </span>
                </div>
                <div className="rounded-md border border-border-subtle bg-surface p-2.5">
                  <span className="block text-[11px] text-text-muted">MC P50 Max DD</span>
                  <span className="mt-0.5 block font-mono font-semibold text-semantic-amber tabular-nums">
                    -{stressResult.monteCarlo.p50MaxDdPct.toFixed(2)}%
                  </span>
                </div>
                <div className="rounded-md border border-border-subtle bg-surface p-2.5">
                  <span className="block text-[11px] text-text-muted">MC P95 Max DD</span>
                  <span className="mt-0.5 block font-mono font-semibold text-semantic-red tabular-nums">
                    -{stressResult.monteCarlo.p95MaxDdPct.toFixed(2)}%
                  </span>
                </div>
                <div className="rounded-md border border-border-subtle bg-surface p-2.5">
                  <span className="block text-[11px] text-text-muted">Prob Profitable</span>
                  <span className="mt-0.5 block font-mono font-semibold text-text-primary tabular-nums">
                    {stressResult.monteCarlo.probProfitablePct.toFixed(1)}%
                  </span>
                </div>
              </div>

              <div className="sm:hidden space-y-2">
                <div className="rounded-md border border-border-subtle bg-surface p-3 space-y-1.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-text-primary">Baseline Run</span>
                    <span className="font-mono font-semibold tabular-nums text-text-primary">
                      {formatPct(stressResult.baselineReturnPct)}
                    </span>
                  </div>
                  <p className="text-[11px] text-text-muted">
                    Original backtest fees, funding, and historical candles
                  </p>
                  <div className="grid grid-cols-3 gap-2 pt-1.5 border-t border-border-subtle/60 font-mono tabular-nums text-[11px]">
                    <div>
                      <span className="block font-sans text-text-muted">Delta</span>
                      <span className="text-text-muted">0.00%</span>
                    </div>
                    <div className="text-center">
                      <span className="block font-sans text-text-muted">Max DD</span>
                      <span className="text-semantic-red">
                        -{stressResult.baselineMaxDdPct.toFixed(2)}%
                      </span>
                    </div>
                    <div className="text-right">
                      <span className="block font-sans text-text-muted">Sharpe</span>
                      <span className="text-text-primary">
                        {stressResult.baselineSharpe.toFixed(2)}
                      </span>
                    </div>
                  </div>
                </div>
                {stressResult.scenarios.map((sc) => (
                  <div
                    key={sc.name}
                    className="rounded-md border border-border-subtle bg-surface p-3 space-y-1.5 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-text-primary">{sc.name}</span>
                      <span
                        className={`font-mono font-semibold tabular-nums ${
                          sc.totalReturnPct >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                        }`}
                      >
                        {formatPct(sc.totalReturnPct)}
                      </span>
                    </div>
                    <p className="text-[11px] text-text-muted">{sc.description}</p>
                    <div className="grid grid-cols-3 gap-2 pt-1.5 border-t border-border-subtle/60 font-mono tabular-nums text-[11px]">
                      <div>
                        <span className="block font-sans text-text-muted">Delta</span>
                        <span
                          className={
                            sc.deltaReturnPct >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                          }
                        >
                          {formatPct(sc.deltaReturnPct)}
                        </span>
                      </div>
                      <div className="text-center">
                        <span className="block font-sans text-text-muted">Max DD</span>
                        <span className="text-semantic-red">-{sc.maxDrawdownPct.toFixed(2)}%</span>
                      </div>
                      <div className="text-right">
                        <span className="block font-sans text-text-muted">Sharpe</span>
                        <span className="text-text-primary">{sc.sharpeRatio.toFixed(2)}</span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              <div className="hidden sm:block overflow-x-auto">
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-border-subtle text-[11px] text-text-muted">
                      <th className="py-1.5 pr-3 font-medium">Scenario</th>
                      <th className="py-1.5 pr-3 font-medium">Shock Model</th>
                      <th className="py-1.5 pr-3 font-medium text-right">Return</th>
                      <th className="py-1.5 pr-3 font-medium text-right">Delta vs Base</th>
                      <th className="py-1.5 pr-3 font-medium text-right">Max DD</th>
                      <th className="py-1.5 font-medium text-right">Sharpe</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border-subtle font-mono tabular-nums">
                    <tr>
                      <td className="py-1.5 pr-3 font-sans font-semibold text-text-primary">
                        Baseline Run
                      </td>
                      <td className="py-1.5 pr-3 font-sans text-text-muted">
                        Original backtest fees, funding, and historical candles
                      </td>
                      <td className="py-1.5 pr-3 text-right text-text-primary">
                        {formatPct(stressResult.baselineReturnPct)}
                      </td>
                      <td className="py-1.5 pr-3 text-right text-text-muted">0.00%</td>
                      <td className="py-1.5 pr-3 text-right text-semantic-red">
                        -{stressResult.baselineMaxDdPct.toFixed(2)}%
                      </td>
                      <td className="py-1.5 text-right text-text-primary">
                        {stressResult.baselineSharpe.toFixed(2)}
                      </td>
                    </tr>
                    {stressResult.scenarios.map((sc) => (
                      <tr key={sc.name}>
                        <td className="py-1.5 pr-3 font-sans font-semibold text-text-primary">
                          {sc.name}
                        </td>
                        <td className="py-1.5 pr-3 font-sans text-text-muted">{sc.description}</td>
                        <td
                          className={`py-1.5 pr-3 text-right ${
                            sc.totalReturnPct >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                          }`}
                        >
                          {formatPct(sc.totalReturnPct)}
                        </td>
                        <td
                          className={`py-1.5 pr-3 text-right ${
                            sc.deltaReturnPct >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                          }`}
                        >
                          {formatPct(sc.deltaReturnPct)}
                        </td>
                        <td className="py-1.5 pr-3 text-right text-semantic-red">
                          -{sc.maxDrawdownPct.toFixed(2)}%
                        </td>
                        <td className="py-1.5 text-right text-text-primary">
                          {sc.sharpeRatio.toFixed(2)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 4: MULTI-STRATEGY PORTFOLIO COMBINER */}
      {tab === 'combine' && (
        <div className="space-y-4">
          {completedRuns.length < 2 ? (
            <p className="text-xs text-text-muted">
              Complete at least 2 Strategy Lab runs with overlapping dates to build a blended portfolio and correlation matrix.
            </p>
          ) : (
            <>
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs text-text-secondary font-medium">
                    Select 2–5 completed runs and target weights
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    <label htmlFor="combine-eq" className="text-[11px] text-text-muted">
                      Initial Equity (USDT)
                    </label>
                    <input
                      id="combine-eq"
                      type="number"
                      min={100}
                      max={100000000}
                      step={1000}
                      value={combineInitialEquity}
                      onChange={(e) => setCombineInitialEquity(Number(e.target.value))}
                      className="w-28 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-mono tabular-nums text-text-primary min-h-[44px] sm:min-h-[34px]"
                    />
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleRunCombine()}
                      className="inline-flex items-center justify-center gap-1.5 rounded-md bg-accent-primary px-3 py-1.5 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover disabled:opacity-50 min-h-[44px] sm:min-h-[34px]"
                    >
                      <Layers className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{busy ? 'Combining...' : 'Blend Portfolio'}</span>
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                  {completedRuns.slice(0, 12).map((r) => {
                    const checked = combineWeights[r.id] !== undefined;
                    return (
                      <div
                        key={r.id}
                        className="flex items-center justify-between gap-2 rounded-md border border-border-subtle bg-surface px-2.5 py-2 text-xs min-h-[44px]"
                      >
                        <label className="flex items-center gap-2 min-w-0 flex-1 cursor-pointer py-1">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => handleToggleCombineRun(r.id)}
                            className="h-4 w-4 sm:h-3.5 sm:w-3.5 accent-accent-primary shrink-0"
                          />
                          <span className="truncate font-medium text-text-primary">{r.name}</span>
                          <span className="font-mono text-[11px] text-text-muted tabular-nums shrink-0">
                            {formatPct(r.metrics?.retPct ?? 0)}
                          </span>
                        </label>
                        {checked && (
                          <input
                            type="number"
                            min={1}
                            max={100}
                            aria-label={`Weight for ${r.name}`}
                            value={combineWeights[r.id] ?? 50}
                            onChange={(e) =>
                              setCombineWeights((prev) => ({
                                ...prev,
                                [r.id]: Number(e.target.value),
                              }))
                            }
                            className="w-16 rounded border border-border-strong bg-surface-elevated px-2 py-1 text-right font-mono text-xs tabular-nums text-text-primary min-h-[38px] sm:min-h-[30px]"
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              {combineResult && (
                <div className="space-y-4">
                  <div className="grid grid-cols-2 sm:grid-cols-6 gap-2.5 text-xs">
                    <div className="rounded-md border border-border-subtle bg-surface p-2.5">
                      <span className="block text-[11px] text-text-muted">Blended Return</span>
                      <span
                        className={`mt-0.5 block font-mono font-semibold tabular-nums ${
                          combineResult.blended.totalReturnPct >= 0
                            ? 'text-semantic-green'
                            : 'text-semantic-red'
                        }`}
                      >
                        {formatPct(combineResult.blended.totalReturnPct)}
                      </span>
                      <span className="block text-[11px] font-mono text-text-muted tabular-nums">
                        {formatUsdt(combineResult.blended.finalEquity)}
                      </span>
                    </div>
                    <div className="rounded-md border border-border-subtle bg-surface p-2.5">
                      <span className="block text-[11px] text-text-muted">Blended CAGR</span>
                      <span className="mt-0.5 block font-mono font-semibold text-text-primary tabular-nums">
                        {formatPct(combineResult.blended.cagrPct)}
                      </span>
                    </div>
                    <div className="rounded-md border border-border-subtle bg-surface p-2.5">
                      <span className="block text-[11px] text-text-muted">Blended Sharpe</span>
                      <span className="mt-0.5 block font-mono font-semibold text-semantic-green tabular-nums">
                        {combineResult.blended.sharpeRatio.toFixed(2)}
                      </span>
                    </div>
                    <div className="rounded-md border border-border-subtle bg-surface p-2.5">
                      <span className="block text-[11px] text-text-muted">Blended Max DD</span>
                      <span className="mt-0.5 block font-mono font-semibold text-semantic-red tabular-nums">
                        -{combineResult.blended.maxDrawdownPct.toFixed(2)}%
                      </span>
                    </div>
                    <div className="rounded-md border border-border-subtle bg-surface p-2.5">
                      <span className="block text-[11px] text-text-muted">Net BTC Beta</span>
                      <span className="mt-0.5 block font-mono font-semibold text-text-primary tabular-nums">
                        {combineResult.blended.netBtcBeta != null
                          ? combineResult.blended.netBtcBeta.toFixed(2)
                          : '—'}
                      </span>
                    </div>
                    <div className="rounded-md border border-border-subtle bg-surface p-2.5">
                      <span className="block text-[11px] text-text-muted">Diversification</span>
                      <span className="mt-0.5 block font-mono font-semibold text-accent-primary tabular-nums">
                        {combineResult.blended.diversificationRatio.toFixed(2)}x
                      </span>
                      <span className="block text-[11px] font-mono text-text-muted tabular-nums">
                        {combineResult.daysAligned}d overlap
                      </span>
                    </div>
                  </div>

                  {/* Correlation Matrix */}
                  <div className="overflow-x-auto">
                    <table className="w-full text-center text-xs border-collapse font-mono tabular-nums">
                      <thead>
                        <tr className="border-b border-border-subtle text-[11px] text-text-muted">
                          <th className="py-1.5 pr-3 text-left font-sans font-medium">
                            Daily Return Correlation
                          </th>
                          {combineResult.components.map((c) => (
                            <th key={c.runId} className="py-1.5 px-2 font-sans font-medium truncate max-w-[140px]">
                              {c.name} ({c.normalizedWeightPct.toFixed(0)}%)
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border-subtle">
                        {combineResult.components.map((rowComp, rIdx) => (
                          <tr key={rowComp.runId}>
                            <td className="py-1.5 pr-3 text-left font-sans text-text-primary truncate max-w-[160px]">
                              {rowComp.name}
                            </td>
                            {combineResult.correlationMatrix[rIdx]!.map((corr, cIdx) => (
                              <td
                                key={cIdx}
                                className={`py-1.5 px-2 border border-border-subtle ${
                                  rIdx === cIdx
                                    ? 'text-text-muted bg-surface'
                                    : corr <= 0.2
                                      ? 'text-semantic-green bg-semantic-green/10'
                                      : corr >= 0.7
                                        ? 'text-semantic-amber bg-semantic-amber/10'
                                        : 'text-text-primary'
                                }`}
                              >
                                {corr.toFixed(2)}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
};
