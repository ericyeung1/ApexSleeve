import React, { useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Database,
  FileCode2,
  Layers,
  Plus,
  Search,
  Shield,
  Sliders,
  Sparkles,
  Upload,
  Wallet,
  X,
} from 'lucide-react';
import type {
  CustomStrategySummary,
  StrategyRankBy,
  StrategySpec,
} from '../../shared/schemas/strategySpec';
import {
  DEFAULT_TRADING_SYMBOLS,
  SUPPORTED_TRADING_SYMBOLS,
  SymbolSchema,
  type LabDatasetCoverage,
  type LabShortCompoundingMode,
  type OrderMode,
  type PostOnlyFallback,
  type PresetName,
  type Timeframe,
  type TradingSymbol,
} from '../../shared/schemas/trading';
import { SUPPORTED_TIMEFRAMES } from '../../shared/utils/timeframes';
import {
  collectStrategyDrivenSymbols,
  summarizeCoverageForTimeframe,
  type SetupSourceMode,
  type StrategySetupDraft,
} from '../utils/strategySetup';

const TIMEFRAMES = SUPPORTED_TIMEFRAMES;
const RANK_BY_OPTIONS: readonly { value: StrategyRankBy; label: string }[] = [
  { value: 'LOSER_RET_24H', label: 'Worst 24h Losers' },
  { value: 'QV_LOW_ATR', label: 'Quote Vol / Low ATR' },
  { value: 'QUOTE_VOL', label: '24h Quote Volume' },
  { value: 'RS_ATR', label: 'Rel. Strength / ATR' },
  { value: 'MOMENTUM', label: '24h Momentum' },
  { value: 'NONE', label: 'None (Unsorted)' },
];

const BUILTIN_PRESETS: readonly { value: PresetName; label: string; summary: string }[] = [
  {
    value: 'D34_ST34_ISO1Pct',
    label: 'D34 / ST3.4 ISO 1% (Donchian + Supertrend)',
    summary: '4H Donchian(34) + Supertrend(14, 3.4) with 1% isolated margin cap',
  },
  {
    value: '8Sleeve_Dual',
    label: '8-Sleeve Dual (Keltner + Supertrend)',
    summary: 'Dual Keltner Breakout + Supertrend EMA(200) across selected pairs',
  },
  {
    value: '4Coin_Keltner',
    label: '4-Coin Keltner Breakout',
    summary: 'Pure Keltner Breakout L/S sleeves across selected pairs',
  },
];

function formatShortDateUtc(ms: number | null): string {
  if (!ms) return '—';
  return new Date(ms).toISOString().slice(0, 10);
}

export interface StrategySetupFormProps {
  mode: 'lab' | 'live';
  idPrefix: string;
  draft: StrategySetupDraft;
  onChange: (updater: (prev: StrategySetupDraft) => StrategySetupDraft) => void;
  customStrategies: readonly CustomStrategySummary[];
  /** Currently parsed/active custom spec when in SAVED_SPEC or CUSTOM_JSON mode */
  activeCustomSpec: StrategySpec | null;
  /** Called when user picks a built-in preset */
  onSelectPreset: (preset: PresetName) => void;
  /** Called when user picks a saved strategy from the library */
  onSelectSavedStrategy: (strategyId: string) => void;
  /** Called when user pastes or uploads custom strategy JSON */
  onCustomJsonLoaded: (rawJson: string, filename?: string) => void;
  /** Optional quick loader for built-in example templates */
  onLoadExampleSpec?: (template: 'idls-v2' | 'idls-v2-q' | 'd34') => void;
  /** Available Lab dataset coverage rows (for Lab coverage stats & synced symbols) */
  coverage?: readonly LabDatasetCoverage[];
  /** Additional live/active symbols (e.g. from open positions, sleeves, or live config) */
  liveAvailableSymbols?: readonly TradingSymbol[];
  /** Optional custom spec parse error */
  specParseError?: string | null;
  /** Optional action buttons rendered in the form footer */
  footerActions?: React.ReactNode;
  disabled?: boolean;
}

export const StrategySetupForm: React.FC<StrategySetupFormProps> = ({
  mode,
  idPrefix,
  draft,
  onChange,
  customStrategies,
  activeCustomSpec,
  onSelectPreset,
  onSelectSavedStrategy,
  onCustomJsonLoaded,
  onLoadExampleSpec,
  coverage = [],
  liveAvailableSymbols = [],
  specParseError = null,
  footerActions,
  disabled = false,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [symbolSearch, setSymbolSearch] = useState('');
  const [customSymbolInput, setCustomSymbolInput] = useState('');
  const [customSymbolErr, setCustomSymbolErr] = useState<string | null>(null);
  const [showAllSymbolsList, setShowAllSymbolsList] = useState(false);

  const coverageSummary = useMemo(
    () => summarizeCoverageForTimeframe(coverage, draft.timeframe),
    [coverage, draft.timeframe]
  );

  const allAvailableSymbols = useMemo(() => {
    const specSymbols = activeCustomSpec?.universe.symbols ?? [];
    return collectStrategyDrivenSymbols(
      draft.symbols,
      specSymbols,
      coverageSummary.symbolsForTimeframe,
      liveAvailableSymbols,
      SUPPORTED_TRADING_SYMBOLS
    );
  }, [
    draft.symbols,
    activeCustomSpec,
    coverageSummary.symbolsForTimeframe,
    liveAvailableSymbols,
  ]);

  const filteredSymbols = useMemo(() => {
    const q = symbolSearch.trim().toUpperCase();
    if (!q) return allAvailableSymbols;
    return allAvailableSymbols.filter((sym) => sym.includes(q));
  }, [allAvailableSymbols, symbolSearch]);

  const visibleSymbols = showAllSymbolsList
    ? filteredSymbols
    : filteredSymbols.slice(0, 48);

  const coverageBySym = useMemo(() => {
    const map = new Map<TradingSymbol, LabDatasetCoverage>();
    for (const row of coverage) {
      if (row.timeframe === draft.timeframe) {
        map.set(row.symbol, row);
      }
    }
    return map;
  }, [coverage, draft.timeframe]);

  const isCustomMode = draft.sourceMode !== 'PRESET';
  const effectiveUniverseCount =
    mode === 'lab' && draft.universeMode !== 'SELECTED'
      ? coverageSummary.totalSymbols
      : draft.symbols.length;

  const showDynamicLowCoverageWarning =
    draft.symbolMode === 'DYNAMIC_TOP_N' &&
    mode === 'lab' &&
    effectiveUniverseCount < 50;

  const setField = <K extends keyof StrategySetupDraft>(key: K, value: StrategySetupDraft[K]) => {
    onChange((prev) => ({ ...prev, [key]: value }));
  };

  const toggleSymbol = (sym: TradingSymbol) => {
    onChange((prev) => {
      const exists = prev.symbols.includes(sym);
      if (exists && prev.symbols.length <= 1) return prev;
      const nextSymbols = exists
        ? prev.symbols.filter((s) => s !== sym)
        : [...prev.symbols, sym];
      return {
        ...prev,
        universeMode: 'SELECTED',
        symbols: nextSymbols,
      };
    });
  };

  const handleAddCustomSymbol = () => {
    const raw = customSymbolInput.trim().toUpperCase();
    const candidate = raw.endsWith('USDT') ? raw : `${raw}USDT`;
    const parsed = SymbolSchema.safeParse(candidate);
    if (!parsed.success) {
      setCustomSymbolErr('Enter a valid USDT perpetual symbol (e.g. WIFUSDT, PEPEUSDT, LUNA2USDT).');
      return;
    }
    setCustomSymbolErr(null);
    setCustomSymbolInput('');
    onChange((prev) => ({
      ...prev,
      universeMode: 'SELECTED',
      symbols: prev.symbols.includes(parsed.data) ? prev.symbols : [...prev.symbols, parsed.data],
    }));
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    onCustomJsonLoaded(text, file.name);
    e.target.value = '';
  };

  const handleSourceModeSwitch = (nextMode: SetupSourceMode) => {
    if (nextMode === 'PRESET') {
      onChange((prev) => ({
        ...prev,
        sourceMode: 'PRESET',
        symbolMode: 'FIXED',
        universeMode: 'SELECTED',
      }));
      onSelectPreset(draft.preset === 'CUSTOM_STRATEGY' ? 'D34_ST34_ISO1Pct' : draft.preset);
    } else if (nextMode === 'SAVED_SPEC') {
      onChange((prev) => ({ ...prev, sourceMode: 'SAVED_SPEC' }));
      const targetId = draft.strategyId || customStrategies[0]?.id || '';
      if (targetId) {
        onSelectSavedStrategy(targetId);
      }
    } else {
      onChange((prev) => ({ ...prev, sourceMode: 'CUSTOM_JSON' }));
    }
  };

  const inputCls =
    'w-full rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-mono tabular-nums text-text-primary focus:border-accent-primary focus:outline-none disabled:opacity-50 min-h-[36px]';
  const selectCls =
    'w-full rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs text-text-primary focus:border-accent-primary focus:outline-none disabled:opacity-50 min-h-[36px]';
  const labelCls = 'block text-[11px] font-medium text-text-muted mb-1';

  return (
    <div className="space-y-4" data-testid={`${idPrefix}-setup-form`}>
      {/* ==================================================================== */}
      {/* 1. STRATEGY SOURCE                                                   */}
      {/* ==================================================================== */}
      <section
        aria-label="Strategy Source"
        className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-3"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Layers className="h-4 w-4 text-accent-primary shrink-0" aria-hidden="true" />
            <h3 className="text-xs font-semibold uppercase tracking-wider text-text-primary">
              1. Strategy Source
            </h3>
            {activeCustomSpec && isCustomMode && (
              <span className="font-mono text-[11px] text-accent-primary truncate max-w-[260px]">
                {activeCustomSpec.id}
              </span>
            )}
          </div>

          <div
            role="tablist"
            aria-label="Strategy source type"
            className="inline-flex max-w-full overflow-x-auto no-scrollbar rounded-md border border-border-strong bg-surface p-0.5 self-start sm:self-auto"
          >
            {(
              [
                ['PRESET', 'Preset'],
                ['SAVED_SPEC', 'Saved Library Spec'],
                ['CUSTOM_JSON', 'Custom JSON Spec'],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                role="tab"
                disabled={disabled}
                aria-selected={draft.sourceMode === val}
                data-testid={`${idPrefix}-source-${val.toLowerCase()}`}
                onClick={() => handleSourceModeSwitch(val)}
                className={`rounded px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 min-h-[38px] sm:min-h-[32px] ${
                  draft.sourceMode === val
                    ? 'bg-accent-primary text-text-primary'
                    : 'text-text-muted hover:text-text-primary'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {draft.sourceMode === 'PRESET' && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label htmlFor={`${idPrefix}-preset`} className={labelCls}>
                Built-In Strategy Preset
              </label>
              <select
                id={`${idPrefix}-preset`}
                disabled={disabled}
                value={draft.preset === 'CUSTOM_STRATEGY' ? 'D34_ST34_ISO1Pct' : draft.preset}
                onChange={(e) => onSelectPreset(e.target.value as PresetName)}
                className={selectCls}
              >
                {BUILTIN_PRESETS.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
              </select>
              <p className="mt-1 text-[11px] text-text-muted">
                {BUILTIN_PRESETS.find((p) => p.value === draft.preset)?.summary ??
                  'Deterministic built-in trend engine'}
              </p>
            </div>
            {mode === 'lab' && (
              <div>
                <label htmlFor={`${idPrefix}-run-name`} className={labelCls}>
                  Run Label
                </label>
                <input
                  id={`${idPrefix}-run-name`}
                  type="text"
                  disabled={disabled}
                  value={draft.runName}
                  onChange={(e) => setField('runName', e.target.value)}
                  className={inputCls}
                />
              </div>
            )}
          </div>
        )}

        {draft.sourceMode === 'SAVED_SPEC' && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label htmlFor={`${idPrefix}-saved-spec`} className={labelCls}>
                Saved Library Strategy (apexsleeve.strategy.v1)
              </label>
              <select
                id={`${idPrefix}-saved-spec`}
                disabled={disabled}
                value={draft.strategyId}
                onChange={(e) => onSelectSavedStrategy(e.target.value)}
                className={selectCls}
              >
                <option value="">
                  {customStrategies.length === 0
                    ? 'No saved specs yet — switch to Custom JSON Spec'
                    : 'Select a saved strategy...'}
                </option>
                {customStrategies.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.timeframe} · {s.symbolMode === 'DYNAMIC_TOP_N' ? 'Dynamic Top-N' : `${s.symbols.length} fixed`})
                    {s.active ? ' [ACTIVE]' : ''}
                  </option>
                ))}
              </select>
              {activeCustomSpec?.description && (
                <p className="mt-1 text-[11px] text-text-muted line-clamp-2">
                  {activeCustomSpec.description}
                </p>
              )}
            </div>
            {mode === 'lab' && (
              <div>
                <label htmlFor={`${idPrefix}-run-name-saved`} className={labelCls}>
                  Run Label
                </label>
                <input
                  id={`${idPrefix}-run-name-saved`}
                  type="text"
                  disabled={disabled}
                  value={draft.runName}
                  onChange={(e) => setField('runName', e.target.value)}
                  className={inputCls}
                />
              </div>
            )}
          </div>
        )}

        {draft.sourceMode === 'CUSTOM_JSON' && (
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor={`${idPrefix}-inline-json`} className="text-[11px] font-medium text-text-muted">
                Paste or Load <span className="font-mono">strategy_spec.json</span> (auto-fills all 6 sections)
              </label>
              <div className="flex flex-wrap items-center gap-1.5">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".json,application/json"
                  onChange={(e) => void handleFileUpload(e)}
                  className="hidden"
                />
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => fileInputRef.current?.click()}
                  data-testid={`${idPrefix}-upload-spec-btn`}
                  className="inline-flex items-center gap-1 rounded border border-border-strong bg-surface px-2.5 py-1 text-[11px] font-medium text-text-primary hover:bg-surface-hover transition-colors min-h-[30px]"
                >
                  <Upload className="h-3 w-3 text-accent-primary" aria-hidden="true" />
                  <span>Load JSON File</span>
                </button>
                {onLoadExampleSpec && (
                  <>
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => onLoadExampleSpec('idls-v2-q')}
                      data-testid={`${idPrefix}-example-idls-q-btn`}
                      className="inline-flex items-center gap-1 rounded border border-accent-primary/60 bg-accent-primary/15 px-2.5 py-1 text-[11px] font-medium text-text-primary hover:bg-accent-primary/25 transition-colors min-h-[30px]"
                    >
                      <FileCode2 className="h-3 w-3 text-accent-primary" aria-hidden="true" />
                      <span>IDLS-v2 Quarterly</span>
                    </button>
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => onLoadExampleSpec('idls-v2')}
                      data-testid={`${idPrefix}-example-idls-btn`}
                      className="inline-flex items-center gap-1 rounded border border-accent-primary/40 bg-accent-primary/10 px-2.5 py-1 text-[11px] font-medium text-text-primary hover:bg-accent-primary/20 transition-colors min-h-[30px]"
                    >
                      <FileCode2 className="h-3 w-3 text-accent-primary" aria-hidden="true" />
                      <span>IDLS-v2 Monthly</span>
                    </button>
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => onLoadExampleSpec('d34')}
                      className="inline-flex items-center gap-1 rounded border border-border-strong bg-surface px-2.5 py-1 text-[11px] font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover transition-colors min-h-[30px]"
                    >
                      <span>D34/ST3.4 Example</span>
                    </button>
                  </>
                )}
              </div>
            </div>
            <textarea
              id={`${idPrefix}-inline-json`}
              data-testid={`${idPrefix}-inline-json`}
              rows={5}
              spellCheck={false}
              disabled={disabled}
              value={draft.inlineSpecJson}
              onChange={(e) => onCustomJsonLoaded(e.target.value)}
              placeholder='Paste an apexsleeve.strategy.v1 JSON spec (e.g. data/backtest_runs/20261226_IDLS_V2_BTC_NEUTRAL_Q_SAVED/strategy_spec.json)...'
              className="w-full rounded-md border border-border-strong bg-surface p-2.5 font-mono text-[11px] text-text-primary placeholder:text-text-muted focus:border-accent-primary focus:outline-none"
            />
            {specParseError && (
              <p role="alert" className="text-[11px] font-mono text-semantic-red">
                {specParseError}
              </p>
            )}
            {mode === 'lab' && (
              <div className="max-w-md">
                <label htmlFor={`${idPrefix}-run-name-json`} className={labelCls}>
                  Run Label
                </label>
                <input
                  id={`${idPrefix}-run-name-json`}
                  type="text"
                  disabled={disabled}
                  value={draft.runName}
                  onChange={(e) => setField('runName', e.target.value)}
                  className={inputCls}
                />
              </div>
            )}
          </div>
        )}
      </section>

      {/* ==================================================================== */}
      {/* 2. UNIVERSE & SCANNER                                                */}
      {/* ==================================================================== */}
      <section
        aria-label="Universe and Scanner"
        className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Database className="h-4 w-4 text-accent-primary shrink-0" aria-hidden="true" />
            <h3 className="text-xs font-semibold uppercase tracking-wider text-text-primary">
              2. Universe &amp; Scanner
            </h3>
            <span
              data-testid={`${idPrefix}-symbol-mode-badge`}
              className="rounded border border-border-strong bg-surface px-1.5 py-0.5 font-mono text-[10px] text-text-secondary"
            >
              {draft.symbolMode === 'DYNAMIC_TOP_N'
                ? `DYNAMIC_TOP_N · Top ${draft.topN ?? 10}`
                : `FIXED · ${draft.symbols.length} pair${draft.symbols.length === 1 ? '' : 's'}`}
            </span>
          </div>

          {mode === 'lab' && (
            <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono tabular-nums text-text-muted">
              <span data-testid={`${idPrefix}-coverage-counts`}>
                {coverageSummary.activeSymbols} active + {coverageSummary.delistedOrImportedSymbols} delisted/imported ({draft.timeframe})
              </span>
              <span>·</span>
              <span>
                {formatShortDateUtc(coverageSummary.minOpenTime)} → {formatShortDateUtc(coverageSummary.maxOpenTime)}
              </span>
              <span>·</span>
              <span>Funding {coverageSummary.fundingCoveragePct}%</span>
            </div>
          )}
        </div>

        {/* Core Universe Row */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div>
            <label htmlFor={`${idPrefix}-symbol-mode`} className={labelCls}>
              Universe Mode
            </label>
            <select
              id={`${idPrefix}-symbol-mode`}
              data-testid={`${idPrefix}-symbol-mode`}
              disabled={disabled || !isCustomMode}
              value={draft.symbolMode}
              onChange={(e) => {
                const next = e.target.value as 'FIXED' | 'DYNAMIC_TOP_N';
                onChange((prev) => ({
                  ...prev,
                  symbolMode: next,
                  universeMode: next === 'DYNAMIC_TOP_N' ? 'ALL_SYNCED' : 'SELECTED',
                  topN: next === 'DYNAMIC_TOP_N' ? (prev.topN ?? 10) : prev.topN,
                }));
              }}
              className={selectCls}
            >
              <option value="FIXED">FIXED (Exact Pair List)</option>
              <option value="DYNAMIC_TOP_N">DYNAMIC_TOP_N (Exchange Scanner)</option>
            </select>
          </div>

          <div>
            <label htmlFor={`${idPrefix}-timeframe`} className={labelCls}>
              Timeframe
            </label>
            <select
              id={`${idPrefix}-timeframe`}
              data-testid={`${idPrefix}-timeframe`}
              disabled={disabled}
              value={draft.timeframe}
              onChange={(e) => setField('timeframe', e.target.value as Timeframe)}
              className={selectCls}
            >
              {TIMEFRAMES.map((tf) => (
                <option key={tf} value={tf}>
                  {tf}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor={`${idPrefix}-benchmark`} className={labelCls}>
              Benchmark Symbol
            </label>
            <input
              id={`${idPrefix}-benchmark`}
              data-testid={`${idPrefix}-benchmark`}
              type="text"
              disabled={disabled}
              value={draft.benchmarkSymbol}
              onChange={(e) =>
                setField('benchmarkSymbol', e.target.value.trim().toUpperCase() as TradingSymbol)
              }
              className={inputCls}
            />
          </div>

          <div>
            <label htmlFor={`${idPrefix}-max-concurrent`} className={labelCls}>
              Max Concurrent Positions
            </label>
            <input
              id={`${idPrefix}-max-concurrent`}
              data-testid={`${idPrefix}-max-concurrent`}
              type="number"
              min={1}
              max={50}
              step={1}
              disabled={disabled}
              value={draft.maxConcurrentPositions}
              onChange={(e) =>
                setField('maxConcurrentPositions', Math.max(1, Math.min(50, Number(e.target.value) || 1)))
              }
              className={inputCls}
            />
          </div>
        </div>

        {/* DYNAMIC_TOP_N Scanner Filters */}
        {draft.symbolMode === 'DYNAMIC_TOP_N' && (
          <div className="rounded-md border border-border-subtle bg-surface p-3 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-text-secondary">
                Dynamic Scanner Filters (Exchange-Wide USDT Linear Perps)
              </span>
              <label className="inline-flex items-center gap-1.5 text-xs text-text-secondary cursor-pointer">
                <input
                  id={`${idPrefix}-exclude-tradfi`}
                  type="checkbox"
                  disabled={disabled}
                  checked={draft.excludeTradFi}
                  onChange={(e) => setField('excludeTradFi', e.target.checked)}
                  className="rounded border-border-strong"
                />
                <span>Exclude TradFi / Forex / Commodities</span>
              </label>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
              <div>
                <label htmlFor={`${idPrefix}-rank-by`} className={labelCls}>
                  Rank By
                </label>
                <select
                  id={`${idPrefix}-rank-by`}
                  data-testid={`${idPrefix}-rank-by`}
                  disabled={disabled}
                  value={draft.rankBy}
                  onChange={(e) => setField('rankBy', e.target.value as StrategyRankBy)}
                  className={selectCls}
                >
                  {RANK_BY_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label htmlFor={`${idPrefix}-top-n`} className={labelCls}>
                  Top-N Basket
                </label>
                <input
                  id={`${idPrefix}-top-n`}
                  data-testid={`${idPrefix}-top-n`}
                  type="number"
                  min={1}
                  max={200}
                  step={1}
                  disabled={disabled}
                  value={draft.topN ?? 10}
                  onChange={(e) => setField('topN', Math.max(1, Number(e.target.value) || 10))}
                  className={inputCls}
                />
              </div>

              <div>
                <label htmlFor={`${idPrefix}-min-qv`} className={labelCls}>
                  Min 24h Volume (USDT)
                </label>
                <input
                  id={`${idPrefix}-min-qv`}
                  data-testid={`${idPrefix}-min-qv`}
                  type="number"
                  min={0}
                  step={1000000}
                  disabled={disabled}
                  value={draft.minDailyQuoteVolumeUsdt ?? ''}
                  placeholder="10000000"
                  onChange={(e) =>
                    setField(
                      'minDailyQuoteVolumeUsdt',
                      e.target.value === '' ? null : Math.max(0, Number(e.target.value))
                    )
                  }
                  className={inputCls}
                />
              </div>

              <div>
                <label htmlFor={`${idPrefix}-min-age`} className={labelCls}>
                  Min Listing Age (Days)
                </label>
                <input
                  id={`${idPrefix}-min-age`}
                  data-testid={`${idPrefix}-min-age`}
                  type="number"
                  min={0}
                  max={3650}
                  step={1}
                  disabled={disabled}
                  value={draft.minListingAgeDays ?? ''}
                  placeholder="5"
                  onChange={(e) =>
                    setField(
                      'minListingAgeDays',
                      e.target.value === '' ? null : Math.max(0, Number(e.target.value))
                    )
                  }
                  className={inputCls}
                />
              </div>

              <div>
                <label htmlFor={`${idPrefix}-max-spread`} className={labelCls}>
                  Max Spread (bps)
                </label>
                <input
                  id={`${idPrefix}-max-spread`}
                  data-testid={`${idPrefix}-max-spread`}
                  type="number"
                  min={0}
                  max={500}
                  step={1}
                  disabled={disabled}
                  value={draft.maxSpreadBps ?? ''}
                  placeholder="10"
                  onChange={(e) =>
                    setField(
                      'maxSpreadBps',
                      e.target.value === '' ? null : Math.max(0, Number(e.target.value))
                    )
                  }
                  className={inputCls}
                />
              </div>
            </div>
          </div>
        )}

        {/* Strategy-Aware Universe Picker (Not restricted to 12 coins) */}
        <div className="rounded-md border border-border-subtle bg-surface p-3 space-y-2.5">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] font-semibold text-text-secondary">
                {draft.symbolMode === 'DYNAMIC_TOP_N'
                  ? mode === 'lab'
                    ? 'Replay Universe Pool'
                    : 'Live Scanner Tracked Pairs'
                  : 'Selected Trading Pairs'}
              </span>
              {mode === 'lab' && (
                <label className="inline-flex items-center gap-1.5 text-xs font-medium text-accent-primary cursor-pointer">
                  <input
                    id={`${idPrefix}-use-all-synced`}
                    data-testid={`${idPrefix}-use-all-synced`}
                    type="checkbox"
                    disabled={disabled}
                    checked={draft.universeMode === 'ALL_SYNCED' || draft.universeMode === 'DYNAMIC_EXCHANGE_WIDE'}
                    onChange={(e) =>
                      onChange((prev) => ({
                        ...prev,
                        universeMode: e.target.checked ? 'ALL_SYNCED' : 'SELECTED',
                        symbols:
                          e.target.checked && coverageSummary.symbolsForTimeframe.length > 0
                            ? coverageSummary.symbolsForTimeframe
                            : prev.symbols,
                      }))
                    }
                    className="rounded border-border-strong"
                  />
                  <span>Use All Synced Symbols ({coverageSummary.totalSymbols})</span>
                </label>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={disabled}
                onClick={() =>
                  onChange((prev) => ({
                    ...prev,
                    universeMode: 'SELECTED',
                    symbols: [...DEFAULT_TRADING_SYMBOLS],
                  }))
                }
                className="rounded border border-border-strong bg-surface-elevated px-2 py-1 text-[11px] font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover transition-colors"
              >
                4 Majors
              </button>
              <button
                type="button"
                disabled={disabled}
                onClick={() =>
                  onChange((prev) => ({
                    ...prev,
                    universeMode: 'SELECTED',
                    symbols: [...SUPPORTED_TRADING_SYMBOLS],
                  }))
                }
                className="rounded border border-border-strong bg-surface-elevated px-2 py-1 text-[11px] font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover transition-colors"
              >
                12 Default
              </button>
              {mode === 'lab' && (
                <button
                  type="button"
                  disabled={disabled}
                  data-testid={`${idPrefix}-preset-all-synced`}
                  onClick={() =>
                    onChange((prev) => ({
                      ...prev,
                      universeMode: 'ALL_SYNCED',
                      symbols:
                        coverageSummary.symbolsForTimeframe.length > 0
                          ? coverageSummary.symbolsForTimeframe
                          : prev.symbols,
                    }))
                  }
                  className={`rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                    draft.universeMode !== 'SELECTED'
                      ? 'border-accent-primary bg-accent-primary/15 text-accent-primary'
                      : 'border-border-strong bg-surface-elevated text-text-secondary hover:text-text-primary hover:bg-surface-hover'
                  }`}
                >
                  All Synced ({coverageSummary.totalSymbols})
                </button>
              )}
            </div>
          </div>

          {showDynamicLowCoverageWarning && (
            <div
              role="status"
              data-testid={`${idPrefix}-low-coverage-warning`}
              className="flex items-start gap-2 rounded border border-semantic-amber/40 bg-semantic-amber/10 px-2.5 py-2 text-[11px] text-semantic-amber"
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" aria-hidden="true" />
              <span>
                Mechanics test only: running <span className="font-mono">DYNAMIC_TOP_N</span> on{' '}
                <span className="font-mono font-semibold">{effectiveUniverseCount}</span> symbol
                {effectiveUniverseCount === 1 ? '' : 's'} (&lt; 50). Use{' '}
                <span className="font-semibold">Sync All Active Linear Perps</span> or{' '}
                <span className="font-semibold">Bulk Import CSV</span> (including delisted coins) for full-universe survivorship-free replay.
              </span>
            </div>
          )}

          {/* Search & Custom *USDT Add Bar */}
          <div className="flex flex-col sm:flex-row gap-2">
            <div className="relative flex-1">
              <Search
                className="h-3.5 w-3.5 text-text-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <input
                type="text"
                value={symbolSearch}
                onChange={(e) => setSymbolSearch(e.target.value)}
                placeholder={`Filter ${allAvailableSymbols.length} available *USDT symbols...`}
                aria-label="Filter symbols"
                className="w-full rounded-md border border-border-strong bg-surface-elevated pl-8 pr-2.5 py-1.5 text-xs font-mono text-text-primary placeholder:text-text-muted focus:border-accent-primary focus:outline-none min-h-[34px]"
              />
            </div>

            <div className="flex items-center gap-1.5">
              <input
                type="text"
                disabled={disabled}
                value={customSymbolInput}
                onChange={(e) => {
                  setCustomSymbolInput(e.target.value);
                  setCustomSymbolErr(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleAddCustomSymbol();
                  }
                }}
                placeholder="Add custom *USDT (e.g. WIFUSDT)"
                aria-label="Add custom USDT symbol"
                data-testid={`${idPrefix}-custom-symbol-input`}
                className="w-52 rounded-md border border-border-strong bg-surface-elevated px-2.5 py-1.5 text-xs font-mono uppercase text-text-primary placeholder:normal-case placeholder:text-text-muted focus:border-accent-primary focus:outline-none min-h-[34px]"
              />
              <button
                type="button"
                disabled={disabled || !customSymbolInput.trim()}
                onClick={handleAddCustomSymbol}
                data-testid={`${idPrefix}-add-symbol-btn`}
                className="inline-flex items-center gap-1 rounded-md border border-border-strong bg-surface-elevated px-2.5 py-1.5 text-xs font-medium text-text-primary hover:bg-surface-hover disabled:opacity-40 transition-colors whitespace-nowrap min-h-[34px]"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Add</span>
              </button>
            </div>
          </div>

          {customSymbolErr && (
            <p role="alert" className="text-[11px] text-semantic-red">
              {customSymbolErr}
            </p>
          )}

          {/* All-Synced Summary or Interactive Symbol Grid */}
          {mode === 'lab' && draft.universeMode !== 'SELECTED' ? (
            <div className="rounded border border-border-subtle bg-surface-elevated px-3 py-2 text-xs text-text-secondary flex flex-wrap items-center justify-between gap-2">
              <span>
                Executing across <strong className="font-mono text-text-primary">ALL {coverageSummary.totalSymbols} synced {draft.timeframe} symbols</strong>{' '}
                ({coverageSummary.activeSymbols} active, {coverageSummary.delistedOrImportedSymbols} delisted/imported). Uncheck &ldquo;Use All Synced Symbols&rdquo; to hand-pick pairs.
              </span>
              {coverageSummary.symbolsForTimeframe.length > 0 && (
                <span className="font-mono text-[11px] text-text-muted truncate max-w-md">
                  {coverageSummary.symbolsForTimeframe.slice(0, 8).join(', ')}
                  {coverageSummary.symbolsForTimeframe.length > 8
                    ? ` +${coverageSummary.symbolsForTimeframe.length - 8} more`
                    : ''}
                </span>
              )}
            </div>
          ) : (
            <div className="space-y-2">
              <div
                data-testid={`${idPrefix}-symbol-grid`}
                className="flex flex-wrap gap-1.5 max-h-40 overflow-y-auto pr-1"
              >
                {visibleSymbols.map((sym) => {
                  const selected = draft.symbols.includes(sym);
                  const cov = coverageBySym.get(sym);
                  const isDelisted = cov?.status === 'DELISTED';
                  return (
                    <button
                      key={sym}
                      type="button"
                      disabled={disabled}
                      onClick={() => toggleSymbol(sym)}
                      title={
                        cov
                          ? `${sym}: ${cov.barCount} bars (${cov.status ?? 'ACTIVE'}), ${cov.fundingCount} funding pts`
                          : sym
                      }
                      className={`inline-flex items-center gap-1 rounded border px-2 py-1 font-mono text-[11px] transition-colors ${
                        selected
                          ? 'border-accent-primary bg-accent-primary/15 text-text-primary font-semibold'
                          : 'border-border-subtle bg-surface-elevated text-text-muted hover:text-text-primary hover:border-border-strong'
                      }`}
                    >
                      <span>{sym.replace(/USDT$/, '')}</span>
                      {isDelisted && (
                        <span className="text-[9px] text-semantic-amber uppercase">DL</span>
                      )}
                      {selected && draft.symbols.length > 1 && (
                        <X className="h-2.5 w-2.5 opacity-60" aria-hidden="true" />
                      )}
                    </button>
                  );
                })}
              </div>
              {filteredSymbols.length > 48 && (
                <button
                  type="button"
                  onClick={() => setShowAllSymbolsList((v) => !v)}
                  className="text-[11px] font-medium text-accent-primary hover:underline"
                >
                  {showAllSymbolsList
                    ? 'Show fewer symbols'
                    : `Show all ${filteredSymbols.length} matching symbols`}
                </button>
              )}
            </div>
          )}
        </div>
      </section>

      {/* ==================================================================== */}
      {/* 3. SIZING, RISK & LEVERAGE                                           */}
      {/* ==================================================================== */}
      <section
        aria-label="Sizing, Risk and Leverage"
        className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-3"
      >
        <div className="flex items-center gap-2">
          <Sliders className="h-4 w-4 text-accent-primary shrink-0" aria-hidden="true" />
          <h3 className="text-xs font-semibold uppercase tracking-wider text-text-primary">
            3. Sizing, Risk &amp; Leverage
          </h3>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
          <div>
            <label htmlFor={`${idPrefix}-sizing-mode`} className={labelCls}>
              Sizing Mode
            </label>
            <select
              id={`${idPrefix}-sizing-mode`}
              data-testid={`${idPrefix}-sizing-mode`}
              disabled={disabled || !isCustomMode}
              value={draft.sizingMode}
              onChange={(e) => {
                const next = e.target.value as 'RISK_PCT' | 'FIXED_NOTIONAL_PCT';
                onChange((prev) => ({
                  ...prev,
                  sizingMode: next,
                  slotNotionalPct:
                    next === 'FIXED_NOTIONAL_PCT' ? (prev.slotNotionalPct ?? 10) : prev.slotNotionalPct,
                }));
              }}
              className={selectCls}
            >
              <option value="RISK_PCT">Risk % of Equity</option>
              <option value="FIXED_NOTIONAL_PCT">Fixed Slot Notional %</option>
            </select>
          </div>

          {draft.sizingMode === 'FIXED_NOTIONAL_PCT' ? (
            <div>
              <label htmlFor={`${idPrefix}-slot-notional`} className={labelCls}>
                Slot Notional (% Equity)
              </label>
              <input
                id={`${idPrefix}-slot-notional`}
                data-testid={`${idPrefix}-slot-notional`}
                type="number"
                min={0.5}
                max={200}
                step={0.5}
                disabled={disabled}
                value={draft.slotNotionalPct ?? 10}
                onChange={(e) => setField('slotNotionalPct', Number(e.target.value) || 10)}
                className={inputCls}
              />
            </div>
          ) : (
            <div>
              <label htmlFor={`${idPrefix}-risk-pct`} className={labelCls}>
                Risk / Trade (%)
              </label>
              <input
                id={`${idPrefix}-risk-pct`}
                data-testid={`${idPrefix}-risk-pct`}
                type="number"
                min={0.1}
                max={25}
                step={0.1}
                disabled={disabled}
                value={draft.riskPerTradePct}
                onChange={(e) => setField('riskPerTradePct', Number(e.target.value) || 1)}
                className={inputCls}
              />
            </div>
          )}

          <div>
            <label htmlFor={`${idPrefix}-margin-mode`} className={labelCls}>
              Margin Mode
            </label>
            <select
              id={`${idPrefix}-margin-mode`}
              data-testid={`${idPrefix}-margin-mode`}
              disabled={disabled || !isCustomMode}
              value={draft.marginMode}
              onChange={(e) => {
                const next = e.target.value as 'CROSS' | 'ISOLATED';
                onChange((prev) => ({
                  ...prev,
                  marginMode: next,
                  isolatedMarginCapPct: next === 'ISOLATED' ? (prev.isolatedMarginCapPct ?? 1.0) : null,
                }));
              }}
              className={selectCls}
            >
              <option value="CROSS">CROSS (UTA)</option>
              <option value="ISOLATED">ISOLATED</option>
            </select>
          </div>

          <div>
            <label htmlFor={`${idPrefix}-iso-cap`} className={labelCls}>
              Isolated Margin Cap (%)
            </label>
            <input
              id={`${idPrefix}-iso-cap`}
              data-testid={`${idPrefix}-iso-cap`}
              type="number"
              min={0.1}
              max={100}
              step={0.1}
              disabled={disabled || draft.marginMode !== 'ISOLATED'}
              value={draft.marginMode === 'ISOLATED' ? (draft.isolatedMarginCapPct ?? '') : ''}
              placeholder={draft.marginMode === 'CROSS' ? 'N/A (Cross)' : '1.0'}
              onChange={(e) =>
                setField(
                  'isolatedMarginCapPct',
                  e.target.value === '' ? null : Math.max(0.1, Number(e.target.value))
                )
              }
              className={inputCls}
            />
          </div>

          <div>
            <label htmlFor={`${idPrefix}-max-lev`} className={labelCls}>
              Max Leverage (x)
            </label>
            <input
              id={`${idPrefix}-max-lev`}
              data-testid={`${idPrefix}-max-lev`}
              type="number"
              min={1}
              max={25}
              step={0.5}
              disabled={disabled}
              value={draft.maxLeverage}
              onChange={(e) => setField('maxLeverage', Math.max(1, Number(e.target.value) || 1))}
              className={inputCls}
            />
          </div>

          <div>
            <label htmlFor={`${idPrefix}-max-gross-lev`} className={labelCls}>
              Max Gross Leverage (x)
            </label>
            <input
              id={`${idPrefix}-max-gross-lev`}
              data-testid={`${idPrefix}-max-gross-lev`}
              type="number"
              min={1}
              max={25}
              step={0.5}
              disabled={disabled}
              value={draft.maxGrossLeverageCap}
              onChange={(e) =>
                setField('maxGrossLeverageCap', Math.max(1, Number(e.target.value) || 1))
              }
              className={inputCls}
            />
          </div>
        </div>

        {/* Execution Order Mode + Post-Only / Chase / TWAP Settings */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 pt-2 border-t border-border-subtle/60">
          <div>
            <label htmlFor={`${idPrefix}-order-mode`} className={labelCls}>
              Order Execution Mode
            </label>
            <select
              id={`${idPrefix}-order-mode`}
              data-testid={`${idPrefix}-order-mode`}
              disabled={disabled}
              value={draft.orderMode}
              onChange={(e) => setField('orderMode', e.target.value as OrderMode)}
              className={selectCls}
            >
              <option value="MARKET">MARKET</option>
              <option value="POST_ONLY_LIMIT">POST_ONLY_LIMIT</option>
              <option value="POST_ONLY_CHASE">POST_ONLY_CHASE</option>
              <option value="TWAP_SLICE">TWAP_SLICE</option>
            </select>
          </div>

          <div>
            <label htmlFor={`${idPrefix}-post-timeout`} className={labelCls}>
              Limit Timeout (sec)
            </label>
            <input
              id={`${idPrefix}-post-timeout`}
              type="number"
              min={5}
              max={120}
              step={5}
              disabled={
                disabled ||
                (draft.orderMode !== 'POST_ONLY_LIMIT' && draft.orderMode !== 'POST_ONLY_CHASE')
              }
              value={draft.postOnlyTimeoutSec}
              onChange={(e) => setField('postOnlyTimeoutSec', Number(e.target.value) || 25)}
              className={inputCls}
            />
          </div>

          <div>
            <label htmlFor={`${idPrefix}-post-fallback`} className={labelCls}>
              Post-Only Fallback
            </label>
            <select
              id={`${idPrefix}-post-fallback`}
              disabled={
                disabled ||
                (draft.orderMode !== 'POST_ONLY_LIMIT' && draft.orderMode !== 'POST_ONLY_CHASE')
              }
              value={draft.postOnlyFallback}
              onChange={(e) => setField('postOnlyFallback', e.target.value as PostOnlyFallback)}
              className={selectCls}
            >
              <option value="MARKET">MARKET</option>
              <option value="CANCEL">CANCEL</option>
            </select>
          </div>

          <div>
            <label htmlFor={`${idPrefix}-chase-drift`} className={labelCls}>
              Chase Drift / Re-Pegs
            </label>
            <div className="grid grid-cols-2 gap-1.5">
              <input
                id={`${idPrefix}-chase-drift`}
                type="number"
                aria-label="Chase Max Drift bps"
                min={5}
                max={100}
                step={1}
                disabled={disabled || draft.orderMode !== 'POST_ONLY_CHASE'}
                value={draft.chaseMaxDriftBps}
                onChange={(e) => setField('chaseMaxDriftBps', Number(e.target.value) || 25)}
                className={inputCls}
                title="Max drift (bps)"
              />
              <input
                id={`${idPrefix}-chase-attempts`}
                type="number"
                aria-label="Chase Max Re-Pegs"
                min={1}
                max={10}
                step={1}
                disabled={disabled || draft.orderMode !== 'POST_ONLY_CHASE'}
                value={draft.chaseMaxAttempts}
                onChange={(e) => setField('chaseMaxAttempts', Number(e.target.value) || 4)}
                className={inputCls}
                title="Max re-pegs"
              />
            </div>
          </div>

          <div>
            <label htmlFor={`${idPrefix}-twap-slices`} className={labelCls}>
              TWAP Slices
            </label>
            <input
              id={`${idPrefix}-twap-slices`}
              type="number"
              min={2}
              max={8}
              step={1}
              disabled={disabled || draft.orderMode !== 'TWAP_SLICE'}
              value={draft.twapSlices}
              onChange={(e) => setField('twapSlices', Number(e.target.value) || 4)}
              className={inputCls}
            />
          </div>

          <div>
            <label htmlFor={`${idPrefix}-twap-interval`} className={labelCls}>
              TWAP Interval (sec)
            </label>
            <input
              id={`${idPrefix}-twap-interval`}
              type="number"
              min={5}
              max={60}
              step={5}
              disabled={disabled || draft.orderMode !== 'TWAP_SLICE'}
              value={draft.twapIntervalSec}
              onChange={(e) => setField('twapIntervalSec', Number(e.target.value) || 15)}
              className={inputCls}
            />
          </div>
        </div>
      </section>

      {/* ==================================================================== */}
      {/* 4. STOPS, TARGETS & EXITS                                            */}
      {/* ==================================================================== */}
      <section
        aria-label="Stops, Targets and Exits"
        className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Shield className="h-4 w-4 text-accent-primary shrink-0" aria-hidden="true" />
            <h3 className="text-xs font-semibold uppercase tracking-wider text-text-primary">
              4. Stops, Targets &amp; Exits
            </h3>
          </div>

          <div className="flex flex-wrap items-center gap-4">
            <label className="inline-flex items-center gap-1.5 text-xs text-text-secondary cursor-pointer">
              <input
                id={`${idPrefix}-trailing-stop`}
                type="checkbox"
                disabled={disabled}
                checked={draft.useTrailingAtrStop}
                onChange={(e) => setField('useTrailingAtrStop', e.target.checked)}
                className="rounded border-border-strong"
              />
              <span>Trailing ATR Stop</span>
            </label>

            <label className="inline-flex items-center gap-1.5 text-xs text-text-secondary cursor-pointer">
              <input
                id={`${idPrefix}-reentry-lockout`}
                data-testid={`${idPrefix}-reentry-lockout`}
                type="checkbox"
                disabled={disabled}
                checked={draft.reentryLockoutAfterStop}
                onChange={(e) => setField('reentryLockoutAfterStop', e.target.checked)}
                className="rounded border-border-strong"
              />
              <span>Re-entry Lockout After Stop</span>
            </label>
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
          <div>
            <label htmlFor={`${idPrefix}-sl-mode`} className={labelCls}>
              Stop-Loss Mode
            </label>
            <select
              id={`${idPrefix}-sl-mode`}
              data-testid={`${idPrefix}-sl-mode`}
              disabled={disabled || !isCustomMode}
              value={draft.slMode}
              onChange={(e) => setField('slMode', e.target.value as 'ATR_PCT' | 'FIXED_PCT')}
              className={selectCls}
            >
              <option value="ATR_PCT">ATR Multiple</option>
              <option value="FIXED_PCT">Fixed %</option>
            </select>
          </div>

          {draft.slMode === 'FIXED_PCT' ? (
            <div>
              <label htmlFor={`${idPrefix}-sl-fixed-pct`} className={labelCls}>
                Fixed Stop-Loss (%)
              </label>
              <input
                id={`${idPrefix}-sl-fixed-pct`}
                data-testid={`${idPrefix}-sl-fixed-pct`}
                type="number"
                min={0.1}
                max={60}
                step={0.5}
                disabled={disabled}
                value={draft.slFixedPct ?? 20}
                onChange={(e) => setField('slFixedPct', Number(e.target.value) || 20)}
                className={inputCls}
              />
            </div>
          ) : (
            <div>
              <label htmlFor={`${idPrefix}-sl-atr`} className={labelCls}>
                SL ATR Multiplier (x)
              </label>
              <input
                id={`${idPrefix}-sl-atr`}
                data-testid={`${idPrefix}-sl-atr`}
                type="number"
                min={0.25}
                max={15}
                step={0.1}
                disabled={disabled}
                value={draft.slAtrMultiplier}
                onChange={(e) => setField('slAtrMultiplier', Number(e.target.value) || 2.0)}
                className={inputCls}
              />
            </div>
          )}

          <div>
            <label htmlFor={`${idPrefix}-sl-min`} className={labelCls}>
              SL Min Distance (%)
            </label>
            <input
              id={`${idPrefix}-sl-min`}
              type="number"
              min={0.1}
              max={50}
              step={0.1}
              disabled={disabled}
              value={draft.slMinDistancePct}
              onChange={(e) => setField('slMinDistancePct', Number(e.target.value) || 1.0)}
              className={inputCls}
            />
          </div>

          <div>
            <label htmlFor={`${idPrefix}-sl-max`} className={labelCls}>
              SL Max Distance (%)
            </label>
            <input
              id={`${idPrefix}-sl-max`}
              type="number"
              min={0.5}
              max={60}
              step={0.5}
              disabled={disabled}
              value={draft.slMaxDistancePct}
              onChange={(e) => setField('slMaxDistancePct', Number(e.target.value) || 10.0)}
              className={inputCls}
            />
          </div>

          {draft.useTrailingAtrStop ? (
            <div>
              <label htmlFor={`${idPrefix}-trail-atr`} className={labelCls}>
                Trailing ATR (x)
              </label>
              <input
                id={`${idPrefix}-trail-atr`}
                type="number"
                min={0.5}
                max={10}
                step={0.1}
                disabled={disabled}
                value={draft.trailingAtrMultiplier}
                onChange={(e) => setField('trailingAtrMultiplier', Number(e.target.value) || 2.5)}
                className={inputCls}
              />
            </div>
          ) : (
            <div>
              <label htmlFor={`${idPrefix}-tp-r`} className={labelCls}>
                Take-Profit (R-Multiple)
              </label>
              <input
                id={`${idPrefix}-tp-r`}
                data-testid={`${idPrefix}-tp-r`}
                type="number"
                min={0.25}
                max={50}
                step={0.05}
                disabled={disabled}
                value={draft.tpRMultiple ?? ''}
                placeholder="None (Signal exit)"
                onChange={(e) =>
                  setField('tpRMultiple', e.target.value === '' ? null : Number(e.target.value))
                }
                className={inputCls}
              />
            </div>
          )}

          <div>
            <label htmlFor={`${idPrefix}-max-hold`} className={labelCls}>
              Max Hold Bars (Time Stop)
            </label>
            <input
              id={`${idPrefix}-max-hold`}
              data-testid={`${idPrefix}-max-hold`}
              type="number"
              min={1}
              max={5000}
              step={1}
              disabled={disabled}
              value={draft.maxHoldBars ?? ''}
              placeholder="None"
              onChange={(e) =>
                setField('maxHoldBars', e.target.value === '' ? null : Math.max(1, Number(e.target.value)))
              }
              className={inputCls}
            />
          </div>
        </div>

        {/* Funding Exits & Cooldown Row */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2 border-t border-border-subtle/60">
          <div>
            <label htmlFor={`${idPrefix}-funding-skip`} className={labelCls}>
              Min 24h Funding Skip Entry (dec)
            </label>
            <input
              id={`${idPrefix}-funding-skip`}
              data-testid={`${idPrefix}-funding-skip`}
              type="number"
              min={-1}
              max={1}
              step={0.0005}
              disabled={disabled}
              value={draft.minFunding24hSkipEntry ?? ''}
              placeholder="-0.005"
              onChange={(e) =>
                setField(
                  'minFunding24hSkipEntry',
                  e.target.value === '' ? null : Number(e.target.value)
                )
              }
              className={inputCls}
            />
          </div>

          <div>
            <label htmlFor={`${idPrefix}-funding-force`} className={labelCls}>
              Min 24h Funding Force Exit (dec)
            </label>
            <input
              id={`${idPrefix}-funding-force`}
              data-testid={`${idPrefix}-funding-force`}
              type="number"
              min={-1}
              max={1}
              step={0.0005}
              disabled={disabled}
              value={draft.minFunding24hForceExit ?? ''}
              placeholder="-0.005"
              onChange={(e) =>
                setField(
                  'minFunding24hForceExit',
                  e.target.value === '' ? null : Number(e.target.value)
                )
              }
              className={inputCls}
            />
          </div>

          <div>
            <label htmlFor={`${idPrefix}-funding-bleed`} className={labelCls}>
              1h Funding Bleed Exit (%)
            </label>
            <input
              id={`${idPrefix}-funding-bleed`}
              type="number"
              min={0.1}
              max={50}
              step={0.1}
              disabled={disabled}
              value={draft.funding1hBleedExitPct ?? ''}
              placeholder="2.0"
              onChange={(e) =>
                setField(
                  'funding1hBleedExitPct',
                  e.target.value === '' ? null : Number(e.target.value)
                )
              }
              className={inputCls}
            />
          </div>

          <div>
            <label htmlFor={`${idPrefix}-cooldown`} className={labelCls}>
              Post-Stop Cooldown (Bars)
            </label>
            <input
              id={`${idPrefix}-cooldown`}
              data-testid={`${idPrefix}-cooldown`}
              type="number"
              min={0}
              max={100}
              step={1}
              disabled={disabled}
              value={draft.cooldownBars}
              onChange={(e) => setField('cooldownBars', Math.max(0, Number(e.target.value) || 0))}
              className={inputCls}
            />
          </div>
        </div>
      </section>

      {/* ==================================================================== */}
      {/* 5. SPOT COLLATERAL OVERLAY (UTA)                                     */}
      {/* ==================================================================== */}
      <section
        aria-label="Spot Collateral Overlay (UTA)"
        className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Wallet className="h-4 w-4 text-accent-primary shrink-0" aria-hidden="true" />
            <h3 className="text-xs font-semibold uppercase tracking-wider text-text-primary">
              5. Spot Collateral Overlay (UTA)
            </h3>
            {draft.spotOverlayEnabled && (
              <span className="font-mono text-[11px] text-semantic-green">
                Active · {(draft.spotOverlayTargetWeight * 100).toFixed(0)}% {draft.spotOverlaySymbol} · {draft.spotOverlayRebalanceFreq}
              </span>
            )}
          </div>

          <label className="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary cursor-pointer">
            <input
              id={`${idPrefix}-spot-enabled`}
              data-testid={`${idPrefix}-spot-enabled`}
              type="checkbox"
              disabled={disabled || !isCustomMode}
              checked={draft.spotOverlayEnabled}
              onChange={(e) => setField('spotOverlayEnabled', e.target.checked)}
              className="rounded border-border-strong"
            />
            <span>Enable UTA Spot BTC Collateral Overlay</span>
          </label>
        </div>

        {draft.spotOverlayEnabled ? (
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
            <div>
              <label htmlFor={`${idPrefix}-spot-symbol`} className={labelCls}>
                Collateral Symbol
              </label>
              <input
                id={`${idPrefix}-spot-symbol`}
                data-testid={`${idPrefix}-spot-symbol`}
                type="text"
                disabled={disabled}
                value={draft.spotOverlaySymbol}
                onChange={(e) =>
                  setField('spotOverlaySymbol', e.target.value.trim().toUpperCase() as TradingSymbol)
                }
                className={inputCls}
              />
            </div>

            <div>
              <label htmlFor={`${idPrefix}-spot-weight`} className={labelCls}>
                Target Weight (0–1)
              </label>
              <input
                id={`${idPrefix}-spot-weight`}
                data-testid={`${idPrefix}-spot-weight`}
                type="number"
                min={0}
                max={1}
                step={0.05}
                disabled={disabled}
                value={draft.spotOverlayTargetWeight}
                onChange={(e) =>
                  setField(
                    'spotOverlayTargetWeight',
                    Math.max(0, Math.min(1, Number(e.target.value) || 0))
                  )
                }
                className={inputCls}
              />
            </div>

            <div>
              <label htmlFor={`${idPrefix}-spot-rebal`} className={labelCls}>
                Rebalance Cadence
              </label>
              <select
                id={`${idPrefix}-spot-rebal`}
                data-testid={`${idPrefix}-spot-rebal`}
                disabled={disabled}
                value={draft.spotOverlayRebalanceFreq}
                onChange={(e) =>
                  setField(
                    'spotOverlayRebalanceFreq',
                    e.target.value as 'MONTHLY' | 'QUARTERLY' | 'NONE'
                  )
                }
                className={selectCls}
              >
                <option value="QUARTERLY">QUARTERLY</option>
                <option value="MONTHLY">MONTHLY</option>
                <option value="NONE">NONE</option>
              </select>
            </div>

            <div>
              <label htmlFor={`${idPrefix}-spot-borrow-apr`} className={labelCls}>
                USDT Borrow APR (%)
              </label>
              <input
                id={`${idPrefix}-spot-borrow-apr`}
                data-testid={`${idPrefix}-spot-borrow-apr`}
                type="number"
                min={0}
                max={100}
                step={0.5}
                disabled={disabled}
                value={draft.spotOverlayUsdtBorrowAprPct}
                onChange={(e) =>
                  setField('spotOverlayUsdtBorrowAprPct', Math.max(0, Number(e.target.value) || 0))
                }
                className={inputCls}
              />
            </div>

            <div>
              <label htmlFor={`${idPrefix}-spot-haircut`} className={labelCls}>
                BTC Haircut (%)
              </label>
              <input
                id={`${idPrefix}-spot-haircut`}
                data-testid={`${idPrefix}-spot-haircut`}
                type="number"
                min={0}
                max={50}
                step={0.5}
                disabled={disabled}
                value={draft.spotOverlayBtcHaircutPct}
                onChange={(e) =>
                  setField('spotOverlayBtcHaircutPct', Math.max(0, Number(e.target.value) || 0))
                }
                className={inputCls}
              />
            </div>

            <div>
              <label htmlFor={`${idPrefix}-spot-fee-bps`} className={labelCls}>
                Spot Rebalance Fee (bps)
              </label>
              <input
                id={`${idPrefix}-spot-fee-bps`}
                data-testid={`${idPrefix}-spot-fee-bps`}
                type="number"
                min={0}
                max={100}
                step={1}
                disabled={disabled}
                value={draft.spotOverlaySpotFeeBps}
                onChange={(e) =>
                  setField('spotOverlaySpotFeeBps', Math.max(0, Number(e.target.value) || 0))
                }
                className={inputCls}
              />
            </div>
          </div>
        ) : (
          <p className="text-xs text-text-muted">
            {isCustomMode
              ? 'Disabled — enable to hold 1xL Spot BTC as UTA collateral alongside linear perpetual legs.'
              : 'Spot Collateral Overlay is available on Custom Strategy Specs (e.g. IDLS-v2 + 1xL BTC Spot Full Neutral).'}
          </p>
        )}
      </section>

      {/* ==================================================================== */}
      {/* 6. SIMULATION-ONLY CONTROLS (LAB FOOTER ONLY)                        */}
      {/* ==================================================================== */}
      {mode === 'lab' && (
        <section
          aria-label="Simulation-Only Controls"
          className="rounded-lg border border-dashed border-border-strong bg-surface p-4 space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-text-muted shrink-0" aria-hidden="true" />
              <h3 className="text-xs font-semibold uppercase tracking-wider text-text-secondary">
                6. Simulation-Only Controls (Strategy Lab)
              </h3>
            </div>
            <label className="inline-flex items-center gap-1.5 text-xs text-text-secondary cursor-pointer">
              <input
                id={`${idPrefix}-include-funding`}
                data-testid={`${idPrefix}-include-funding`}
                type="checkbox"
                disabled={disabled}
                checked={draft.includeFunding}
                onChange={(e) => setField('includeFunding', e.target.checked)}
                className="rounded border-border-strong"
              />
              <span>Include Funding Settlements</span>
            </label>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
            <div>
              <label htmlFor={`${idPrefix}-start-date`} className={labelCls}>
                Start Date (UTC)
              </label>
              <input
                id={`${idPrefix}-start-date`}
                data-testid={`${idPrefix}-start-date`}
                type="date"
                disabled={disabled}
                value={draft.startDate}
                onChange={(e) => setField('startDate', e.target.value)}
                className={inputCls}
              />
            </div>

            <div>
              <label htmlFor={`${idPrefix}-end-date`} className={labelCls}>
                End Date (UTC)
              </label>
              <input
                id={`${idPrefix}-end-date`}
                data-testid={`${idPrefix}-end-date`}
                type="date"
                disabled={disabled}
                value={draft.endDate}
                onChange={(e) => setField('endDate', e.target.value)}
                className={inputCls}
              />
            </div>

            <div>
              <label htmlFor={`${idPrefix}-initial-equity`} className={labelCls}>
                Initial Equity (USDT)
              </label>
              <input
                id={`${idPrefix}-initial-equity`}
                data-testid={`${idPrefix}-initial-equity`}
                type="number"
                min={500}
                max={100000000}
                step={500}
                disabled={disabled}
                value={draft.initialEquity}
                onChange={(e) => setField('initialEquity', Number(e.target.value) || 10000)}
                className={inputCls}
              />
            </div>

            <div>
              <label htmlFor={`${idPrefix}-fee-maker`} className={labelCls}>
                Maker Fee (bps)
              </label>
              <input
                id={`${idPrefix}-fee-maker`}
                data-testid={`${idPrefix}-fee-maker`}
                type="number"
                min={0}
                max={100}
                step={0.5}
                disabled={disabled}
                value={draft.feeBpsMaker}
                onChange={(e) => setField('feeBpsMaker', Number(e.target.value) || 0)}
                className={inputCls}
              />
            </div>

            <div>
              <label htmlFor={`${idPrefix}-fee-taker`} className={labelCls}>
                Taker Fee (bps)
              </label>
              <input
                id={`${idPrefix}-fee-taker`}
                data-testid={`${idPrefix}-fee-taker`}
                type="number"
                min={0}
                max={100}
                step={0.5}
                disabled={disabled}
                value={draft.feeBpsTaker}
                onChange={(e) => setField('feeBpsTaker', Number(e.target.value) || 0)}
                className={inputCls}
              />
            </div>

            <div>
              <label htmlFor={`${idPrefix}-slippage`} className={labelCls}>
                Entry / Exit Slippage (bps)
              </label>
              <input
                id={`${idPrefix}-slippage`}
                data-testid={`${idPrefix}-slippage`}
                type="number"
                min={0}
                max={100}
                step={0.5}
                disabled={disabled}
                value={draft.slippageBps}
                onChange={(e) => setField('slippageBps', Number(e.target.value) || 0)}
                className={inputCls}
              />
            </div>

            <div>
              <label htmlFor={`${idPrefix}-sl-slippage`} className={labelCls}>
                Stop-Loss Slippage (bps)
              </label>
              <input
                id={`${idPrefix}-sl-slippage`}
                data-testid={`${idPrefix}-sl-slippage`}
                type="number"
                min={0}
                max={2000}
                step={5}
                disabled={disabled}
                value={draft.stopLossSlippageBps}
                onChange={(e) => setField('stopLossSlippageBps', Number(e.target.value) || 0)}
                className={inputCls}
              />
            </div>

            <div>
              <label htmlFor={`${idPrefix}-exit-timing`} className={labelCls}>
                Exit Fill Timing
              </label>
              <select
                id={`${idPrefix}-exit-timing`}
                data-testid={`${idPrefix}-exit-timing`}
                disabled={disabled}
                value={draft.exitFillTiming}
                onChange={(e) =>
                  setField('exitFillTiming', e.target.value as 'SAME_BAR_CLOSE' | 'NEXT_BAR_OPEN')
                }
                className={selectCls}
              >
                <option value="NEXT_BAR_OPEN">NEXT_BAR_OPEN</option>
                <option value="SAME_BAR_CLOSE">SAME_BAR_CLOSE</option>
              </select>
            </div>

            <div className="col-span-2">
              <label htmlFor={`${idPrefix}-short-compounding`} className={labelCls}>
                Short-Leg Compounding Basis (UTA Overlay)
              </label>
              <select
                id={`${idPrefix}-short-compounding`}
                data-testid={`${idPrefix}-short-compounding`}
                disabled={disabled}
                value={draft.shortCompoundingMode}
                onChange={(e) =>
                  setField('shortCompoundingMode', e.target.value as LabShortCompoundingMode)
                }
                className={selectCls}
              >
                <option value="MTM_EQUITY">Live MTM Total Equity (BTC Spot + USDT + Unrealized)</option>
                <option value="SLEEVE_REBALANCE_FROZEN">
                  Sleeve-Compounded Between Rebalance Dates (Frozen Base + Short PnL)
                </option>
              </select>
            </div>
          </div>
        </section>
      )}

      {footerActions && (
        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">{footerActions}</div>
      )}
    </div>
  );
};
