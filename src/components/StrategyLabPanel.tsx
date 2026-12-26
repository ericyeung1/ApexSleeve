import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AreaSeries,
  ColorType,
  createChart,
  type UTCTimestamp,
} from 'lightweight-charts';
import {
  BookmarkPlus,
  Check,
  Database,
  Download,
  FileSpreadsheet,
  FlaskConical,
  Play,
  RefreshCw,
  Rocket,
  Square,
  Trash2,
  Upload,
} from 'lucide-react';
import type { CustomStrategySummary } from '../../shared/schemas/strategySpec';
import {
  SUPPORTED_TRADING_SYMBOLS,
  type AccountSummary,
  type BotConfig,
  type LabDatasetCoverage,
  type LabRunDetail,
  type LabRunSourceType,
  type LabRunSummary,
  type OrderMode,
  type PresetName,
  type Timeframe,
  type TradingSymbol,
} from '../../shared/schemas/trading';
import type { MutationResult } from '../hooks/useTradingSocket';
import { formatPct, formatUsdt, getChartPalette } from '../utils/format';
import { StrategyLabDeployModal } from './StrategyLabDeployModal';

export type LabWriteRequestFn = <T = unknown>(
  url: string,
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  body?: Record<string, unknown>
) => Promise<MutationResult<T>>;

interface ActiveRunInfo {
  runId: string;
  progressPct: number;
  stage: string;
  startedAt: number;
}

interface StrategyLabPanelProps {
  accounts: readonly AccountSummary[];
  targetAccountId: string;
  currentConfig: BotConfig;
  customStrategies: readonly CustomStrategySummary[];
  defaultEquity: number;
  onLabWriteRequest: LabWriteRequestFn;
}

const TIMEFRAMES: Timeframe[] = ['1H', '2H', '4H', '12H', '1D'];
const DEFAULT_LAB_SYMBOLS: TradingSymbol[] = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'DOGEUSDT'];

function formatDateShort(ts: number | null): string {
  if (!ts) return '—';
  return new Date(ts).toISOString().slice(0, 10);
}

function formatDateTimeShort(ts: number): string {
  const iso = new Date(ts).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
}

function toDateInputValue(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

function dateInputToUtcStart(val: string): number | null {
  if (!val.trim()) return null;
  const ms = Date.parse(`${val.trim()}T00:00:00.000Z`);
  return Number.isFinite(ms) ? ms : null;
}

function dateInputToUtcEnd(val: string): number | null {
  if (!val.trim()) return null;
  const ms = Date.parse(`${val.trim()}T23:59:59.999Z`);
  return Number.isFinite(ms) ? ms : null;
}

function formatPf(pf: number): string {
  if (!Number.isFinite(pf) || pf >= 99) return '99+';
  return pf.toFixed(2);
}

export const StrategyLabPanel: React.FC<StrategyLabPanelProps> = ({
  accounts,
  targetAccountId,
  currentConfig,
  customStrategies,
  defaultEquity,
  onLabWriteRequest,
}) => {
  // Dataset manager state
  const [coverage, setCoverage] = useState<LabDatasetCoverage[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [syncSymbols, setSyncSymbols] = useState<TradingSymbol[]>(DEFAULT_LAB_SYMBOLS);
  const [syncTimeframe, setSyncTimeframe] = useState<Timeframe>('4H');
  const [syncStartDate, setSyncStartDate] = useState<string>(() =>
    toDateInputValue(Date.now() - 365 * 24 * 60 * 60 * 1000)
  );
  const [syncEndDate, setSyncEndDate] = useState<string>(() => toDateInputValue(Date.now()));
  const [syncIncludeFunding, setSyncIncludeFunding] = useState(true);

  const [csvPanelOpen, setCsvPanelOpen] = useState(false);
  const [csvSymbol, setCsvSymbol] = useState<TradingSymbol>('BTCUSDT');
  const [csvTimeframe, setCsvTimeframe] = useState<Timeframe>('4H');
  const [csvText, setCsvText] = useState('');
  const [csvImporting, setCsvImporting] = useState(false);

  // Composer state
  const [runName, setRunName] = useState('D34/ST3.4 ISO 1% Sandbox');
  const [sourceType, setSourceType] = useState<LabRunSourceType>('PRESET');
  const [preset, setPreset] = useState<PresetName>('D34_ST34_ISO1Pct');
  const [customSourceMode, setCustomSourceMode] = useState<'SAVED' | 'INLINE'>('SAVED');
  const [selectedStrategyId, setSelectedStrategyId] = useState<string>(
    customStrategies[0]?.id ?? ''
  );
  const [inlineSpecJson, setInlineSpecJson] = useState('');
  const [runSymbols, setRunSymbols] = useState<TradingSymbol[]>(DEFAULT_LAB_SYMBOLS);
  const [benchmarkSymbol, setBenchmarkSymbol] = useState<TradingSymbol>('BTCUSDT');
  const [timeframe, setTimeframe] = useState<Timeframe>('4H');
  const [runStartDate, setRunStartDate] = useState('');
  const [runEndDate, setRunEndDate] = useState('');
  const [initialEquity, setInitialEquity] = useState<number>(Math.max(500, Math.round(defaultEquity)));
  const [feeBpsTaker, setFeeBpsTaker] = useState<number>(5.5);
  const [feeBpsMaker, setFeeBpsMaker] = useState<number>(2.0);
  const [slippageBps, setSlippageBps] = useState<number>(2.0);
  const [includeFunding, setIncludeFunding] = useState<boolean>(true);
  const [isolatedCapStr, setIsolatedCapStr] = useState<string>('1.0');
  const [maxConcurrentPositions, setMaxConcurrentPositions] = useState<number>(4);
  const [cooldownBars, setCooldownBars] = useState<number>(6);
  const [riskPerTradePct, setRiskPerTradePct] = useState<number>(1.0);
  const [maxLeverage, setMaxLeverage] = useState<number>(5);
  const [maxGrossLeverageCap, setMaxGrossLeverageCap] = useState<number>(5);
  const [slAtrMultiplier, setSlAtrMultiplier] = useState<number>(2.5);
  const [slMinDistancePct, setSlMinDistancePct] = useState<number>(1.5);
  const [slMaxDistancePct, setSlMaxDistancePct] = useState<number>(10.0);
  const [tpRMultipleStr, setTpRMultipleStr] = useState<string>('');
  const [useTrailingAtrStop, setUseTrailingAtrStop] = useState<boolean>(false);
  const [trailingAtrMultiplier, setTrailingAtrMultiplier] = useState<number>(2.5);
  const [orderMode, setOrderMode] = useState<OrderMode>('POST_ONLY_LIMIT');

  // Runs & Detail state
  const [runs, setRuns] = useState<LabRunSummary[]>([]);
  const [activeRun, setActiveRun] = useState<ActiveRunInfo | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [selectedDetail, setSelectedDetail] = useState<LabRunDetail | null>(null);
  const [detailNotices, setDetailNotices] = useState<string[]>([]);
  const [tradesPage, setTradesPage] = useState<number>(1);
  const [launching, setLaunching] = useState(false);
  const [savingToLib, setSavingToLib] = useState(false);

  // Deploy modal state
  const [deployModalOpen, setDeployModalOpen] = useState(false);
  const [deploying, setDeploying] = useState(false);
  const [deployError, setDeployError] = useState<string | null>(null);

  // Feedback banner
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const chartContainerRef = useRef<HTMLDivElement | null>(null);

  const applySpecToComposer = useCallback((rawSpec: unknown) => {
    if (!rawSpec || typeof rawSpec !== 'object') return;
    const s = rawSpec as {
      name?: string;
      universe?: {
        timeframe?: Timeframe;
        maxConcurrentPositions?: number;
        benchmarkSymbol?: TradingSymbol;
      };
      rules?: {
        filters?: { cooldownBarsAfterStop?: number };
      };
      risk?: {
        riskPerTradePct?: number;
        maxLeverage?: number;
        maxGrossLeverageCap?: number;
        slAtrMultiplier?: number;
        slMinPct?: number;
        slMaxPct?: number;
        tpRMultiple?: number | null;
        trailingStop?: 'NONE' | 'ATR' | 'SUPERTREND';
        marginMode?: 'CROSS' | 'ISOLATED';
        isolatedMarginCapPct?: number | null;
        orderMode?: OrderMode;
      };
      backtestDefaults?: {
        startDate?: string | null;
        endDate?: string | null;
        initialEquityUsdt?: number;
        feeBpsMaker?: number;
        feeBpsTaker?: number;
        slippageBps?: number;
        includeFunding?: boolean;
      };
    };
    if (s.name) setRunName(s.name);
    if (s.universe?.timeframe) setTimeframe(s.universe.timeframe);
    if (s.universe?.benchmarkSymbol) setBenchmarkSymbol(s.universe.benchmarkSymbol);
    if (typeof s.universe?.maxConcurrentPositions === 'number') {
      setMaxConcurrentPositions(s.universe.maxConcurrentPositions);
    }
    if (typeof s.rules?.filters?.cooldownBarsAfterStop === 'number') {
      setCooldownBars(s.rules.filters.cooldownBarsAfterStop);
    }
    if (s.risk) {
      if (typeof s.risk.riskPerTradePct === 'number') setRiskPerTradePct(s.risk.riskPerTradePct);
      if (typeof s.risk.maxLeverage === 'number') setMaxLeverage(s.risk.maxLeverage);
      if (typeof s.risk.maxGrossLeverageCap === 'number') setMaxGrossLeverageCap(s.risk.maxGrossLeverageCap);
      if (typeof s.risk.slAtrMultiplier === 'number') setSlAtrMultiplier(s.risk.slAtrMultiplier);
      if (typeof s.risk.slMinPct === 'number') setSlMinDistancePct(s.risk.slMinPct);
      if (typeof s.risk.slMaxPct === 'number') setSlMaxDistancePct(s.risk.slMaxPct);
      if ('tpRMultiple' in s.risk) {
        setTpRMultipleStr(
          s.risk.tpRMultiple === null || s.risk.tpRMultiple === undefined
            ? ''
            : String(s.risk.tpRMultiple)
        );
      }
      if (s.risk.trailingStop) setUseTrailingAtrStop(s.risk.trailingStop === 'ATR');
      if (s.risk.marginMode === 'CROSS') {
        setIsolatedCapStr('');
      } else if (s.risk.isolatedMarginCapPct !== null && s.risk.isolatedMarginCapPct !== undefined) {
        setIsolatedCapStr(String(s.risk.isolatedMarginCapPct));
      }
      if (s.risk.orderMode) setOrderMode(s.risk.orderMode);
    }
    if (s.backtestDefaults) {
      const bd = s.backtestDefaults;
      if (bd.startDate !== undefined) setRunStartDate(bd.startDate ?? '');
      if (bd.endDate !== undefined) setRunEndDate(bd.endDate ?? '');
      if (typeof bd.initialEquityUsdt === 'number') setInitialEquity(bd.initialEquityUsdt);
      if (typeof bd.feeBpsMaker === 'number') setFeeBpsMaker(bd.feeBpsMaker);
      if (typeof bd.feeBpsTaker === 'number') setFeeBpsTaker(bd.feeBpsTaker);
      if (typeof bd.slippageBps === 'number') setSlippageBps(bd.slippageBps);
      if (typeof bd.includeFunding === 'boolean') setIncludeFunding(bd.includeFunding);
    }
  }, []);

  useEffect(() => {
    if (!selectedStrategyId && customStrategies.length > 0) {
      setSelectedStrategyId(customStrategies[0].id);
    }
  }, [customStrategies, selectedStrategyId]);

  useEffect(() => {
    if (sourceType !== 'CUSTOM_SPEC' || customSourceMode !== 'SAVED' || !selectedStrategyId) {
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(`/api/strategies/${encodeURIComponent(selectedStrategyId)}`);
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as { spec?: unknown };
        if (!cancelled && data.spec) {
          applySpecToComposer(data.spec);
        }
      } catch {
        // Ignore transient fetch errors; user can still edit fields manually
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sourceType, customSourceMode, selectedStrategyId, applySpecToComposer]);

  const fetchDatasets = useCallback(async () => {
    try {
      const res = await fetch('/api/lab/datasets');
      if (!res.ok) return;
      const data = (await res.json()) as {
        coverage?: LabDatasetCoverage[];
        syncing?: boolean;
      };
      setCoverage(data.coverage ?? []);
      if (typeof data.syncing === 'boolean') {
        setSyncing(data.syncing);
      }
    } catch {
      // ignore transient network errors
    }
  }, []);

  const fetchRuns = useCallback(async () => {
    try {
      const res = await fetch('/api/lab/runs');
      if (!res.ok) return;
      const data = (await res.json()) as {
        runs?: LabRunSummary[];
        activeRun?: ActiveRunInfo | null;
      };
      const list = data.runs ?? [];
      setRuns(list);
      setActiveRun(data.activeRun ?? null);
      setSelectedRunId((prev) => {
        if (prev && list.some((r) => r.id === prev)) return prev;
        return list[0]?.id ?? null;
      });
    } catch {
      // ignore
    }
  }, []);

  const fetchRunDetail = useCallback(async (runId: string, page: number) => {
    try {
      const res = await fetch(
        `/api/lab/runs/${encodeURIComponent(runId)}?page=${page}&pageSize=50`
      );
      if (!res.ok) return;
      const data = (await res.json()) as {
        run: LabRunDetail;
        notices?: string[];
        activeRun?: ActiveRunInfo | null;
      };
      setSelectedDetail(data.run);
      setDetailNotices(data.notices ?? []);
      if (data.activeRun !== undefined) {
        setActiveRun(data.activeRun);
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void fetchDatasets();
    void fetchRuns();
  }, [fetchDatasets, fetchRuns]);

  useEffect(() => {
    if (!selectedRunId) {
      setSelectedDetail(null);
      setDetailNotices([]);
      return;
    }
    void fetchRunDetail(selectedRunId, tradesPage);
  }, [selectedRunId, tradesPage, fetchRunDetail]);

  // Poll while a run is active
  useEffect(() => {
    if (!activeRun) return;
    const timer = window.setInterval(() => {
      void fetchRuns();
      if (selectedRunId) {
        void fetchRunDetail(selectedRunId, tradesPage);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [activeRun, fetchRuns, fetchRunDetail, selectedRunId, tradesPage]);

  // Render lightweight-charts v5 equity curve for selected run
  useEffect(() => {
    const container = chartContainerRef.current;
    if (!container || !selectedDetail || selectedDetail.equityCurve.length === 0) return;

    const palette = getChartPalette();
    const chart = createChart(container, {
      layout: {
        background: { type: ColorType.Solid, color: palette.surfaceElevated },
        textColor: palette.textMuted,
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: 11,
      },
      grid: {
        vertLines: { color: palette.borderSubtle },
        horzLines: { color: palette.borderSubtle },
      },
      rightPriceScale: { borderColor: palette.borderSubtle },
      timeScale: { borderColor: palette.borderSubtle, timeVisible: true },
      width: container.clientWidth,
      height: 240,
    });

    const isPositive = (selectedDetail.metrics?.retPct ?? 0) >= 0;
    const lineColor = isPositive ? palette.semanticGreen : palette.semanticRed;
    const series = chart.addSeries(AreaSeries, {
      lineColor,
      topColor: isPositive ? 'rgba(34, 197, 94, 0.28)' : 'rgba(239, 68, 68, 0.28)',
      bottomColor: 'rgba(15, 23, 42, 0.02)',
      lineWidth: 2,
    });

    // Deduplicate and strictly sort timestamps ascending for lightweight-charts
    const deduped = new Map<number, number>();
    for (const pt of selectedDetail.equityCurve) {
      const sec = Math.floor(pt.timestamp / 1000);
      deduped.set(sec, pt.equity);
    }
    const data = Array.from(deduped.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([sec, val]) => ({
        time: sec as UTCTimestamp,
        value: val,
      }));

    if (data.length > 0) {
      series.setData(data);
      chart.timeScale().fitContent();
    }

    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect.width > 0) {
          chart.applyOptions({ width: Math.floor(entry.contentRect.width) });
        }
      }
    });
    observer.observe(container);

    return () => {
      observer.disconnect();
      chart.remove();
    };
  }, [selectedDetail]);

  const toggleSymbolInList = (
    sym: TradingSymbol,
    list: TradingSymbol[],
    setter: React.Dispatch<React.SetStateAction<TradingSymbol[]>>
  ) => {
    if (list.includes(sym)) {
      if (list.length <= 1) return;
      setter(list.filter((s) => s !== sym));
    } else {
      setter(SUPPORTED_TRADING_SYMBOLS.filter((s) => s === sym || list.includes(s)));
    }
  };

  const handleSyncBybit = async () => {
    const startTs = dateInputToUtcStart(syncStartDate);
    const endTs = dateInputToUtcEnd(syncEndDate);
    if (!startTs || !endTs || endTs <= startTs) {
      setFeedback({ type: 'err', text: 'Select a valid start and end date range before syncing.' });
      return;
    }

    setSyncing(true);
    setFeedback(null);
    const res = await onLabWriteRequest<{
      result?: { totalBarsUpserted: number; totalFundingUpserted: number; durationMs: number };
      coverage?: LabDatasetCoverage[];
    }>('/api/lab/datasets/sync', 'POST', {
      symbols: syncSymbols,
      timeframe: syncTimeframe,
      startTs,
      endTs,
      includeFunding: syncIncludeFunding,
    });
    setSyncing(false);

    if (res.ok && res.data) {
      if (res.data.coverage) setCoverage(res.data.coverage);
      const bars = res.data.result?.totalBarsUpserted ?? 0;
      const fund = res.data.result?.totalFundingUpserted ?? 0;
      setFeedback({
        type: 'ok',
        text: `Bybit public sync complete: ${bars.toLocaleString()} candles and ${fund.toLocaleString()} funding snapshots stored in Strategy Lab.`,
      });
    } else if (res.error) {
      setFeedback({ type: 'err', text: res.error });
    }
  };

  const handleCsvFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setCsvText(text);
    e.target.value = '';
  };

  const handleImportCsv = async () => {
    if (!csvText.trim()) {
      setFeedback({ type: 'err', text: 'Paste CSV text or select a .csv file first.' });
      return;
    }
    setCsvImporting(true);
    setFeedback(null);
    const res = await onLabWriteRequest<{
      result?: { importedBars: number; importedFundingRates: number };
      coverage?: LabDatasetCoverage[];
    }>('/api/lab/datasets/import-csv', 'POST', {
      symbol: csvSymbol,
      timeframe: csvTimeframe,
      csvText,
    });
    setCsvImporting(false);

    if (res.ok && res.data) {
      if (res.data.coverage) setCoverage(res.data.coverage);
      setCsvText('');
      setCsvPanelOpen(false);
      setFeedback({
        type: 'ok',
        text: `Imported ${res.data.result?.importedBars ?? 0} candles (${csvSymbol} ${csvTimeframe}) into Strategy Lab.`,
      });
    } else if (res.error) {
      setFeedback({ type: 'err', text: res.error });
    }
  };

  const handleLoadExampleJson = async (template: 'd34' | 'idls-v2' = 'd34') => {
    try {
      const res = await fetch(
        template === 'idls-v2'
          ? '/api/strategies/example?template=idls-v2'
          : '/api/strategies/example'
      );
      if (!res.ok) return;
      const data = (await res.json()) as { spec: unknown };
      setInlineSpecJson(JSON.stringify(data.spec, null, 2));
      setCustomSourceMode('INLINE');
      applySpecToComposer(data.spec);
    } catch {
      setFeedback({ type: 'err', text: 'Failed to load example strategy spec.' });
    }
  };

  const handleJsonFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setInlineSpecJson(text);
    setCustomSourceMode('INLINE');
    try {
      applySpecToComposer(JSON.parse(text));
    } catch {
      // Leave composer values unchanged if uploaded JSON is malformed
    }
    e.target.value = '';
  };

  const handleRunBacktest = async (e: React.FormEvent) => {
    e.preventDefault();
    setLaunching(true);
    setFeedback(null);

    const parsedIsoCap =
      isolatedCapStr.trim() === '' ? null : Number(isolatedCapStr.trim());
    const parsedTpR =
      tpRMultipleStr.trim() === '' ? null : Number(tpRMultipleStr.trim());

    const payload: Record<string, unknown> = {
      name: runName.trim() || 'Strategy Lab Run',
      sourceType,
      preset: sourceType === 'PRESET' ? preset : null,
      strategyId:
        sourceType === 'CUSTOM_SPEC' && customSourceMode === 'SAVED'
          ? selectedStrategyId || null
          : null,
      inlineSpecJson:
        sourceType === 'CUSTOM_SPEC' && customSourceMode === 'INLINE'
          ? inlineSpecJson
          : null,
      symbols: runSymbols,
      benchmarkSymbol,
      timeframe,
      startTs: dateInputToUtcStart(runStartDate),
      endTs: dateInputToUtcEnd(runEndDate),
      initialEquity,
      feeBpsTaker,
      feeBpsMaker,
      slippageBps,
      includeFunding,
      isolatedMarginCapPct:
        parsedIsoCap !== null && Number.isFinite(parsedIsoCap) ? parsedIsoCap : null,
      maxConcurrentPositions,
      cooldownBars,
      riskPerTradePct,
      maxLeverage,
      maxGrossLeverageCap,
      slAtrMultiplier,
      slMinDistancePct,
      slMaxDistancePct,
      tpRMultiple: parsedTpR !== null && Number.isFinite(parsedTpR) ? parsedTpR : null,
      useTrailingAtrStop,
      trailingAtrMultiplier,
      orderMode,
    };

    const res = await onLabWriteRequest<{
      run?: LabRunSummary;
      activeRun?: ActiveRunInfo | null;
    }>('/api/lab/runs', 'POST', payload);
    setLaunching(false);

    if (res.ok && res.data?.run) {
      setSelectedRunId(res.data.run.id);
      setTradesPage(1);
      setActiveRun(res.data.activeRun ?? null);
      void fetchRuns();
      setFeedback({ type: 'ok', text: `Started Strategy Lab run "${res.data.run.name}".` });
    } else if (res.error) {
      setFeedback({ type: 'err', text: res.error });
    }
  };

  const handleCancelRun = async () => {
    if (!activeRun) return;
    const res = await onLabWriteRequest(
      `/api/lab/runs/${encodeURIComponent(activeRun.runId)}/cancel`,
      'POST'
    );
    if (res.ok) {
      setFeedback({ type: 'ok', text: 'Cancellation signal sent to active backtest run.' });
    } else if (res.error) {
      setFeedback({ type: 'err', text: res.error });
    }
  };

  const handleDeleteRun = async (id: string) => {
    const res = await onLabWriteRequest(`/api/lab/runs/${encodeURIComponent(id)}`, 'DELETE');
    if (res.ok) {
      if (selectedRunId === id) {
        setSelectedRunId(null);
      }
      void fetchRuns();
      setFeedback({ type: 'ok', text: `Deleted Strategy Lab run ${id}.` });
    } else if (res.error) {
      setFeedback({ type: 'err', text: res.error });
    }
  };

  const handleSaveToLibrary = async () => {
    if (!selectedDetail) return;
    setSavingToLib(true);
    setFeedback(null);
    const res = await onLabWriteRequest<{
      strategy?: CustomStrategySummary;
      run?: LabRunSummary;
    }>(`/api/lab/runs/${encodeURIComponent(selectedDetail.id)}/save-to-library`, 'POST', {});
    setSavingToLib(false);

    if (res.ok && res.data?.strategy) {
      void fetchRuns();
      void fetchRunDetail(selectedDetail.id, tradesPage);
      setFeedback({
        type: 'ok',
        text: `Saved "${res.data.strategy.name}" (${res.data.strategy.id}) to Strategy Library.`,
      });
    } else if (res.error) {
      setFeedback({ type: 'err', text: res.error });
    }
  };

  const handleConfirmDeploy = async (accountId: string) => {
    if (!selectedDetail) return;
    setDeploying(true);
    setDeployError(null);
    const res = await onLabWriteRequest<{
      accountId?: string;
      mode?: string;
      notices?: string[];
    }>(`/api/lab/runs/${encodeURIComponent(selectedDetail.id)}/deploy`, 'POST', {
      accountId,
    });
    setDeploying(false);

    if (res.ok) {
      setDeployModalOpen(false);
      void fetchRuns();
      void fetchRunDetail(selectedDetail.id, tradesPage);
      const accName = accounts.find((a) => a.id === accountId)?.name ?? accountId;
      setFeedback({
        type: 'ok',
        text: `Deployed "${selectedDetail.name}" to ${accName} (mode preserved: ${res.data?.mode ?? 'PAPER'}).`,
      });
    } else {
      setDeployError(res.error ?? 'Failed to deploy strategy to account');
    }
  };

  const totalPages = useMemo(() => {
    if (!selectedDetail) return 1;
    return Math.max(1, Math.ceil(selectedDetail.totalTradesCount / selectedDetail.tradesPageSize));
  }, [selectedDetail]);

  const yearlyEntries = useMemo(() => {
    if (!selectedDetail?.metrics?.yearlyRetPct) return [];
    return Object.entries(selectedDetail.metrics.yearlyRetPct).sort((a, b) =>
      a[0].localeCompare(b[0])
    );
  }, [selectedDetail]);

  return (
    <div className="space-y-5" data-testid="strategy-lab-panel">
      {/* Header Banner */}
      <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <FlaskConical className="h-4 w-4 text-accent-primary shrink-0" aria-hidden="true" />
              <h2 className="text-sm font-semibold text-text-primary">
                Isolated Strategy Lab
              </h2>
              <span className="rounded border border-border-strong bg-surface px-1.5 py-0.5 font-mono text-[10px] text-text-secondary">
                CAUSAL SANDBOX
              </span>
            </div>
            <p className="text-xs text-text-muted mt-1">
              Multi-year backtesting on isolated SQLite datasets using ApexSleeve&apos;s exact live signal &amp; risk engines. Zero mutation to live positions, orders, or trading mode.
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              void fetchDatasets();
              void fetchRuns();
            }}
            className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover min-h-[38px] shrink-0"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            Refresh Lab
          </button>
        </div>

        {feedback && (
          <div
            role="status"
            className={`mt-3 rounded-md border px-3 py-2 text-xs ${
              feedback.type === 'ok'
                ? 'border-semantic-green/40 bg-semantic-green-muted/20 text-semantic-green'
                : 'border-semantic-red/40 bg-semantic-red-muted/20 text-semantic-red'
            }`}
          >
            {feedback.text}
          </div>
        )}
      </section>

      {/* 1. Dataset Manager */}
      <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <div>
            <h3 className="text-xs font-semibold uppercase tracking-wide text-text-primary flex items-center gap-1.5">
              <Database className="h-3.5 w-3.5 text-accent-primary" aria-hidden="true" />
              1. Historical Dataset Manager (Isolated Lab Store)
            </h3>
            <p className="text-[11px] text-text-muted mt-0.5">
              Sync confirmed closed klines &amp; 8h funding from Bybit public V5 endpoints or import local OHLCV CSV files (up to 15 MB).
            </p>
          </div>
          <button
            type="button"
            onClick={() => setCsvPanelOpen((v) => !v)}
            data-testid="lab-toggle-csv-btn"
            className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-1.5 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover min-h-[36px] shrink-0"
          >
            <Upload className="h-3.5 w-3.5" aria-hidden="true" />
            {csvPanelOpen ? 'Hide CSV Importer' : 'Import CSV'}
          </button>
        </div>

        {/* Bybit Public Sync Controls */}
        <div className="rounded-md border border-border-subtle bg-surface p-3 space-y-3">
          <div className="flex flex-wrap gap-1.5">
            {SUPPORTED_TRADING_SYMBOLS.map((sym) => {
              const active = syncSymbols.includes(sym);
              return (
                <button
                  key={sym}
                  type="button"
                  aria-pressed={active}
                  onClick={() => toggleSymbolInList(sym, syncSymbols, setSyncSymbols)}
                  className={`rounded border px-2 py-1 font-mono text-[11px] transition-colors ${
                    active
                      ? 'border-accent-primary bg-accent-primary/15 text-text-primary font-semibold'
                      : 'border-border-subtle bg-surface-elevated text-text-muted hover:text-text-primary'
                  }`}
                >
                  {sym.replace('USDT', '')}
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5 items-end">
            <div>
              <label htmlFor="lab-sync-tf" className="block text-[11px] text-text-muted mb-1">
                Timeframe
              </label>
              <select
                id="lab-sync-tf"
                value={syncTimeframe}
                onChange={(e) => setSyncTimeframe(e.target.value as Timeframe)}
                className="w-full rounded-md border border-border-strong bg-surface-elevated px-2.5 py-2 text-xs font-mono text-text-primary min-h-[38px]"
              >
                {TIMEFRAMES.map((tf) => (
                  <option key={tf} value={tf}>
                    {tf}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="lab-sync-start" className="block text-[11px] text-text-muted mb-1">
                Start Date (UTC)
              </label>
              <input
                id="lab-sync-start"
                type="date"
                value={syncStartDate}
                onChange={(e) => setSyncStartDate(e.target.value)}
                className="w-full rounded-md border border-border-strong bg-surface-elevated px-2.5 py-2 text-xs font-mono text-text-primary min-h-[38px]"
              />
            </div>
            <div>
              <label htmlFor="lab-sync-end" className="block text-[11px] text-text-muted mb-1">
                End Date (UTC)
              </label>
              <input
                id="lab-sync-end"
                type="date"
                value={syncEndDate}
                onChange={(e) => setSyncEndDate(e.target.value)}
                className="w-full rounded-md border border-border-strong bg-surface-elevated px-2.5 py-2 text-xs font-mono text-text-primary min-h-[38px]"
              />
            </div>
            <label className="inline-flex items-center gap-2 text-xs text-text-secondary cursor-pointer min-h-[38px]">
              <input
                type="checkbox"
                checked={syncIncludeFunding}
                onChange={(e) => setSyncIncludeFunding(e.target.checked)}
                className="h-4 w-4 accent-accent-primary"
              />
              <span>Include 8h Funding</span>
            </label>
            <button
              type="button"
              disabled={syncing}
              onClick={() => void handleSyncBybit()}
              data-testid="lab-sync-bybit-btn"
              className="inline-flex items-center justify-center gap-1.5 rounded-md bg-accent-primary px-3 py-2 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover disabled:opacity-50 min-h-[38px]"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              {syncing ? 'Syncing Bybit...' : 'Sync Bybit Data'}
            </button>
          </div>
        </div>

        {/* Collapsible CSV Importer */}
        {csvPanelOpen && (
          <div
            className="rounded-md border border-accent-primary/40 bg-surface p-3 space-y-3"
            data-testid="lab-csv-importer"
          >
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 items-end">
              <div>
                <label htmlFor="lab-csv-symbol" className="block text-[11px] text-text-muted mb-1">
                  Target Symbol
                </label>
                <select
                  id="lab-csv-symbol"
                  value={csvSymbol}
                  onChange={(e) => setCsvSymbol(e.target.value as TradingSymbol)}
                  className="w-full rounded-md border border-border-strong bg-surface-elevated px-2.5 py-2 text-xs font-mono text-text-primary min-h-[38px]"
                >
                  {SUPPORTED_TRADING_SYMBOLS.map((sym) => (
                    <option key={sym} value={sym}>
                      {sym}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="lab-csv-tf" className="block text-[11px] text-text-muted mb-1">
                  Timeframe
                </label>
                <select
                  id="lab-csv-tf"
                  value={csvTimeframe}
                  onChange={(e) => setCsvTimeframe(e.target.value as Timeframe)}
                  className="w-full rounded-md border border-border-strong bg-surface-elevated px-2.5 py-2 text-xs font-mono text-text-primary min-h-[38px]"
                >
                  {TIMEFRAMES.map((tf) => (
                    <option key={tf} value={tf}>
                      {tf}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[11px] text-text-muted mb-1">
                  Load CSV File
                </label>
                <input
                  type="file"
                  accept=".csv,text/csv"
                  onChange={(e) => void handleCsvFileUpload(e)}
                  className="block w-full text-xs text-text-secondary file:mr-2 file:rounded file:border-0 file:bg-surface-elevated file:px-2.5 file:py-1.5 file:text-xs file:text-text-primary"
                />
              </div>
            </div>

            <div>
              <label htmlFor="lab-csv-textarea" className="block text-[11px] text-text-muted mb-1">
                CSV Content (required columns: open_time, open, high, low, close, volume; optional: quote_volume, funding_rate)
              </label>
              <textarea
                id="lab-csv-textarea"
                rows={4}
                value={csvText}
                onChange={(e) => setCsvText(e.target.value)}
                placeholder="open_time,open,high,low,close,volume&#10;1704067200000,42000,42500,41800,42350,1520.5"
                className="w-full rounded-md border border-border-strong bg-surface-elevated p-2.5 font-mono text-xs text-text-primary focus:border-accent-primary focus:outline-none"
              />
            </div>

            <div className="flex justify-end">
              <button
                type="button"
                disabled={csvImporting || !csvText.trim()}
                onClick={() => void handleImportCsv()}
                data-testid="lab-import-csv-submit"
                className="inline-flex items-center gap-1.5 rounded-md bg-accent-primary px-4 py-2 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover disabled:opacity-50 min-h-[38px]"
              >
                <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                {csvImporting ? 'Importing...' : `Import CSV into ${csvSymbol} (${csvTimeframe})`}
              </button>
            </div>
          </div>
        )}

        {/* Coverage Table */}
        {coverage.length === 0 ? (
          <div className="rounded-md border border-dashed border-border-strong bg-surface px-4 py-5 text-center text-xs text-text-muted">
            No isolated historical datasets loaded yet. Click <span className="text-text-primary font-medium">Sync Bybit Data</span> or <span className="text-text-primary font-medium">Import CSV</span> to populate Strategy Lab.
          </div>
        ) : (
          <div className="overflow-x-auto rounded-md border border-border-subtle bg-surface">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-border-subtle text-[11px] text-text-muted">
                  <th className="py-2 px-3">Symbol</th>
                  <th className="py-2 px-3">TF</th>
                  <th className="py-2 px-3 text-right">Candles</th>
                  <th className="py-2 px-3">Date Span (UTC)</th>
                  <th className="py-2 px-3">Source</th>
                  <th className="py-2 px-3 text-right">8h Funding</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle/70 font-mono tabular-nums">
                {coverage.map((c) => (
                  <tr key={`${c.symbol}:${c.timeframe}`} className="hover:bg-surface-hover/40">
                    <td className="py-2 px-3 font-semibold text-text-primary">{c.symbol}</td>
                    <td className="py-2 px-3 text-text-secondary">{c.timeframe}</td>
                    <td className="py-2 px-3 text-right text-text-primary">
                      {c.barCount.toLocaleString()}
                    </td>
                    <td className="py-2 px-3 text-text-secondary whitespace-nowrap">
                      {formatDateShort(c.minOpenTime)} → {formatDateShort(c.maxOpenTime)}
                    </td>
                    <td className="py-2 px-3 text-[11px] text-text-muted">
                      {c.sources.join(', ') || '—'}
                    </td>
                    <td className="py-2 px-3 text-right text-text-secondary">
                      {c.fundingCount.toLocaleString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* 2. Run Composer */}
      <form
        onSubmit={handleRunBacktest}
        className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-4"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <div>
            <h3 className="text-xs font-semibold uppercase tracking-wide text-text-primary">
              2. Backtest Run Composer
            </h3>
            <p className="text-[11px] text-text-muted mt-0.5">
              Strict causal execution (<code className="font-mono text-text-secondary">close[t-1] → open[t]</code>), stop-first intrabar checks, gap-through fills, 8h funding, and isolated margin liquidation caps.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {activeRun && (
              <button
                type="button"
                onClick={() => void handleCancelRun()}
                data-testid="lab-cancel-run-btn"
                className="inline-flex items-center gap-1.5 rounded-md border border-semantic-red/50 bg-semantic-red-muted/20 px-3 py-2 text-xs font-semibold text-semantic-red hover:bg-semantic-red-muted/40 min-h-[38px]"
              >
                <Square className="h-3.5 w-3.5" aria-hidden="true" />
                Cancel Run
              </button>
            )}
            <button
              type="submit"
              disabled={launching || activeRun !== null}
              data-testid="lab-run-backtest-btn"
              className="inline-flex items-center gap-1.5 rounded-md bg-accent-primary px-4 py-2 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover disabled:opacity-50 min-h-[38px]"
            >
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
              {launching ? 'Starting...' : activeRun ? 'Backtest Running...' : 'Run Backtest'}
            </button>
          </div>
        </div>

        {/* Active Progress Bar */}
        {activeRun && (
          <div className="rounded-md border border-accent-primary/40 bg-surface p-3 space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-text-primary">{activeRun.stage}</span>
              <span className="font-mono tabular-nums text-accent-primary">
                {activeRun.progressPct}%
              </span>
            </div>
            <div className="h-1.5 w-full rounded bg-surface-elevated overflow-hidden">
              <div
                className="h-full bg-accent-primary transition-all duration-300"
                style={{ width: `${Math.max(2, activeRun.progressPct)}%` }}
              />
            </div>
          </div>
        )}

        {/* Strategy Source & Run Metadata */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <div>
            <label htmlFor="lab-run-name" className="block text-[11px] text-text-muted mb-1">
              Run Label
            </label>
            <input
              id="lab-run-name"
              type="text"
              value={runName}
              onChange={(e) => setRunName(e.target.value)}
              className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs text-text-primary min-h-[38px]"
            />
          </div>

          <div>
            <span className="block text-[11px] text-text-muted mb-1">Strategy Source</span>
            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                onClick={() => setSourceType('PRESET')}
                className={`rounded-md border px-2.5 py-2 text-xs font-medium min-h-[38px] ${
                  sourceType === 'PRESET'
                    ? 'border-accent-primary bg-accent-primary/15 text-text-primary'
                    : 'border-border-subtle bg-surface text-text-secondary hover:bg-surface-hover'
                }`}
              >
                Built-in Preset
              </button>
              <button
                type="button"
                onClick={() => setSourceType('CUSTOM_SPEC')}
                className={`rounded-md border px-2.5 py-2 text-xs font-medium min-h-[38px] ${
                  sourceType === 'CUSTOM_SPEC'
                    ? 'border-accent-primary bg-accent-primary/15 text-text-primary'
                    : 'border-border-subtle bg-surface text-text-secondary hover:bg-surface-hover'
                }`}
              >
                Custom JSON Spec
              </button>
            </div>
          </div>

          {sourceType === 'PRESET' ? (
            <div>
              <label htmlFor="lab-preset-select" className="block text-[11px] text-text-muted mb-1">
                Built-in Preset
              </label>
              <select
                id="lab-preset-select"
                value={preset}
                onChange={(e) => setPreset(e.target.value as PresetName)}
                className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono text-text-primary min-h-[38px]"
              >
                <option value="D34_ST34_ISO1Pct">D34_ST34_ISO1Pct (Engine C · ISO 1%)</option>
                <option value="8Sleeve_Dual">8Sleeve_Dual (Keltner + Supertrend)</option>
                <option value="4Coin_Keltner">4Coin_Keltner (Engine A)</option>
              </select>
            </div>
          ) : (
            <div>
              <span className="block text-[11px] text-text-muted mb-1">Custom Spec Input</span>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => setCustomSourceMode('SAVED')}
                  className={`rounded-md border px-2 py-2 text-xs font-medium min-h-[38px] ${
                    customSourceMode === 'SAVED'
                      ? 'border-accent-primary bg-accent-primary/15 text-text-primary'
                      : 'border-border-subtle bg-surface text-text-secondary'
                  }`}
                >
                  Saved Library ({customStrategies.length})
                </button>
                <button
                  type="button"
                  onClick={() => setCustomSourceMode('INLINE')}
                  className={`rounded-md border px-2 py-2 text-xs font-medium min-h-[38px] ${
                    customSourceMode === 'INLINE'
                      ? 'border-accent-primary bg-accent-primary/15 text-text-primary'
                      : 'border-border-subtle bg-surface text-text-secondary'
                  }`}
                >
                  Paste / Upload JSON
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Custom Strategy Selector or Inline JSON */}
        {sourceType === 'CUSTOM_SPEC' && customSourceMode === 'SAVED' && (
          <div>
            <label htmlFor="lab-saved-spec-select" className="block text-[11px] text-text-muted mb-1">
              Select Strategy from Library (<code className="font-mono text-text-secondary">custom_strategies</code>)
            </label>
            <select
              id="lab-saved-spec-select"
              value={selectedStrategyId}
              onChange={(e) => setSelectedStrategyId(e.target.value)}
              className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono text-text-primary min-h-[38px]"
            >
              {customStrategies.length === 0 ? (
                <option value="">No saved strategies yet — switch to Paste/Upload JSON or save a Lab run</option>
              ) : (
                customStrategies.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.id} · {s.timeframe} · {s.symbolMode})
                  </option>
                ))
              )}
            </select>
          </div>
        )}

        {sourceType === 'CUSTOM_SPEC' && customSourceMode === 'INLINE' && (
          <div className="rounded-md border border-border-subtle bg-surface p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] text-text-muted">
                Paste <code className="font-mono text-text-secondary">apexsleeve.strategy.v1</code> JSON or upload a <code className="font-mono text-text-secondary">.strategy.json</code> file
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleLoadExampleJson('idls-v2')}
                  className="rounded border border-accent-primary/50 bg-accent-primary/10 px-2.5 py-1 text-[11px] text-text-primary hover:bg-accent-primary/20"
                >
                  Load IDLS-v2 Example
                </button>
                <button
                  type="button"
                  onClick={() => void handleLoadExampleJson('d34')}
                  className="rounded border border-border-strong bg-surface-elevated px-2.5 py-1 text-[11px] text-text-secondary hover:text-text-primary"
                >
                  Load D34/ST3.4 Example
                </button>
                <label className="cursor-pointer rounded border border-border-strong bg-surface-elevated px-2.5 py-1 text-[11px] text-text-secondary hover:text-text-primary">
                  Upload .json
                  <input
                    type="file"
                    accept=".json,application/json"
                    onChange={(e) => void handleJsonFileUpload(e)}
                    className="sr-only"
                  />
                </label>
              </div>
            </div>
            <textarea
              rows={5}
              value={inlineSpecJson}
              onChange={(e) => setInlineSpecJson(e.target.value)}
              placeholder='{"schemaVersion": "apexsleeve.strategy.v1", ...}'
              className="w-full rounded-md border border-border-strong bg-surface-elevated p-2 font-mono text-xs text-text-primary focus:border-accent-primary focus:outline-none"
            />
          </div>
        )}

        {/* Universe Symbols */}
        <div className="space-y-1.5">
          <span className="block text-[11px] text-text-muted">
            Simulation Universe ({runSymbols.length} selected)
          </span>
          <div className="flex flex-wrap gap-1.5">
            {SUPPORTED_TRADING_SYMBOLS.map((sym) => {
              const active = runSymbols.includes(sym);
              return (
                <button
                  key={sym}
                  type="button"
                  aria-pressed={active}
                  onClick={() => toggleSymbolInList(sym, runSymbols, setRunSymbols)}
                  className={`rounded border px-2 py-1 font-mono text-[11px] transition-colors ${
                    active
                      ? 'border-accent-primary bg-accent-primary/15 text-text-primary font-semibold'
                      : 'border-border-subtle bg-surface text-text-muted hover:text-text-primary'
                  }`}
                >
                  {sym.replace('USDT', '')}
                </button>
              );
            })}
          </div>
        </div>

        {/* Simulation & Risk Parameters Grid */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
          <div>
            <label htmlFor="lab-tf" className="block text-[11px] text-text-muted mb-1">
              Timeframe
            </label>
            <select
              id="lab-tf"
              value={timeframe}
              onChange={(e) => setTimeframe(e.target.value as Timeframe)}
              className="w-full rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-mono text-text-primary min-h-[36px]"
            >
              {TIMEFRAMES.map((tf) => (
                <option key={tf} value={tf}>
                  {tf}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="lab-benchmark" className="block text-[11px] text-text-muted mb-1">
              Regime Benchmark
            </label>
            <select
              id="lab-benchmark"
              value={benchmarkSymbol}
              onChange={(e) => setBenchmarkSymbol(e.target.value as TradingSymbol)}
              className="w-full rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-mono text-text-primary min-h-[36px]"
            >
              {SUPPORTED_TRADING_SYMBOLS.map((sym) => (
                <option key={sym} value={sym}>
                  {sym}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="lab-start-date" className="block text-[11px] text-text-muted mb-1">
              Start Date (opt)
            </label>
            <input
              id="lab-start-date"
              type="date"
              value={runStartDate}
              onChange={(e) => setRunStartDate(e.target.value)}
              className="w-full rounded-md border border-border-strong bg-surface px-2 py-1.5 text-xs font-mono text-text-primary min-h-[36px]"
            />
          </div>
          <div>
            <label htmlFor="lab-end-date" className="block text-[11px] text-text-muted mb-1">
              End Date (opt)
            </label>
            <input
              id="lab-end-date"
              type="date"
              value={runEndDate}
              onChange={(e) => setRunEndDate(e.target.value)}
              className="w-full rounded-md border border-border-strong bg-surface px-2 py-1.5 text-xs font-mono text-text-primary min-h-[36px]"
            />
          </div>
          <div>
            <label htmlFor="lab-init-eq" className="block text-[11px] text-text-muted mb-1">
              Initial Equity ($)
            </label>
            <input
              id="lab-init-eq"
              type="number"
              min="100"
              step="any"
              value={initialEquity}
              onChange={(e) => setInitialEquity(Number(e.target.value))}
              className="w-full rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-mono tabular-nums text-text-primary min-h-[36px]"
            />
          </div>
          <div>
            <label htmlFor="lab-iso-cap" className="block text-[11px] text-text-muted mb-1">
              Isolated Cap (%)
            </label>
            <input
              id="lab-iso-cap"
              type="number"
              step="any"
              min="0.1"
              max="100"
              placeholder="Cross"
              value={isolatedCapStr}
              onChange={(e) => setIsolatedCapStr(e.target.value)}
              className="w-full rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-mono tabular-nums text-text-primary min-h-[36px]"
            />
          </div>

          <div>
            <label htmlFor="lab-risk-pct" className="block text-[11px] text-text-muted mb-1">
              Risk / Trade (%)
            </label>
            <input
              id="lab-risk-pct"
              type="number"
              step="any"
              min="0.1"
              max="25"
              value={riskPerTradePct}
              onChange={(e) => setRiskPerTradePct(Number(e.target.value))}
              className="w-full rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-mono tabular-nums text-text-primary min-h-[36px]"
            />
          </div>
          <div>
            <label htmlFor="lab-max-lev" className="block text-[11px] text-text-muted mb-1">
              Max Leverage (x)
            </label>
            <input
              id="lab-max-lev"
              type="number"
              step="any"
              min="1"
              max="25"
              value={maxLeverage}
              onChange={(e) => setMaxLeverage(Number(e.target.value))}
              className="w-full rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-mono tabular-nums text-text-primary min-h-[36px]"
            />
          </div>
          <div>
            <label htmlFor="lab-gross-lev" className="block text-[11px] text-text-muted mb-1">
              Gross Lev Cap (x)
            </label>
            <input
              id="lab-gross-lev"
              type="number"
              step="any"
              min="1"
              max="25"
              value={maxGrossLeverageCap}
              onChange={(e) => setMaxGrossLeverageCap(Number(e.target.value))}
              className="w-full rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-mono tabular-nums text-text-primary min-h-[36px]"
            />
          </div>
          <div>
            <label htmlFor="lab-max-pos" className="block text-[11px] text-text-muted mb-1">
              Max Concurrent
            </label>
            <input
              id="lab-max-pos"
              type="number"
              step="1"
              min="1"
              max="32"
              value={maxConcurrentPositions}
              onChange={(e) => setMaxConcurrentPositions(Number(e.target.value))}
              className="w-full rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-mono tabular-nums text-text-primary min-h-[36px]"
            />
          </div>
          <div>
            <label htmlFor="lab-cooldown" className="block text-[11px] text-text-muted mb-1">
              Cooldown Bars
            </label>
            <input
              id="lab-cooldown"
              type="number"
              step="1"
              min="0"
              max="100"
              value={cooldownBars}
              onChange={(e) => setCooldownBars(Number(e.target.value))}
              className="w-full rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-mono tabular-nums text-text-primary min-h-[36px]"
            />
          </div>
          <div>
            <label htmlFor="lab-order-mode" className="block text-[11px] text-text-muted mb-1">
              Order Mode
            </label>
            <select
              id="lab-order-mode"
              value={orderMode}
              onChange={(e) => setOrderMode(e.target.value as OrderMode)}
              className="w-full rounded-md border border-border-strong bg-surface px-2 py-1.5 text-xs text-text-primary min-h-[36px]"
            >
              <option value="POST_ONLY_LIMIT">Post-Only Limit</option>
              <option value="POST_ONLY_CHASE">Post-Only Chase</option>
              <option value="TWAP_SLICE">TWAP Slice</option>
              <option value="MARKET">Market (Taker)</option>
            </select>
          </div>

          <div>
            <label htmlFor="lab-sl-atr" className="block text-[11px] text-text-muted mb-1">
              SL ATR Mult
            </label>
            <input
              id="lab-sl-atr"
              type="number"
              step="any"
              min="0.25"
              max="15"
              value={slAtrMultiplier}
              onChange={(e) => setSlAtrMultiplier(Number(e.target.value))}
              className="w-full rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-mono tabular-nums text-text-primary min-h-[36px]"
            />
          </div>
          <div>
            <label htmlFor="lab-sl-min" className="block text-[11px] text-text-muted mb-1">
              SL Min / Max (%)
            </label>
            <div className="grid grid-cols-2 gap-1">
              <input
                id="lab-sl-min"
                aria-label="SL Min %"
                type="number"
                step="any"
                min="0.1"
                value={slMinDistancePct}
                onChange={(e) => setSlMinDistancePct(Number(e.target.value))}
                className="w-full rounded-md border border-border-strong bg-surface px-2 py-1.5 text-xs font-mono tabular-nums text-text-primary min-h-[36px]"
              />
              <input
                aria-label="SL Max %"
                type="number"
                step="any"
                min="0.5"
                value={slMaxDistancePct}
                onChange={(e) => setSlMaxDistancePct(Number(e.target.value))}
                className="w-full rounded-md border border-border-strong bg-surface px-2 py-1.5 text-xs font-mono tabular-nums text-text-primary min-h-[36px]"
              />
            </div>
          </div>
          <div>
            <label htmlFor="lab-tp-r" className="block text-[11px] text-text-muted mb-1">
              TP R-Mult (blank=none)
            </label>
            <input
              id="lab-tp-r"
              type="number"
              step="any"
              min="0.5"
              placeholder="Signal exit"
              value={tpRMultipleStr}
              onChange={(e) => setTpRMultipleStr(e.target.value)}
              className="w-full rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-mono tabular-nums text-text-primary min-h-[36px]"
            />
          </div>
          <div>
            <label htmlFor="lab-fee-bps" className="block text-[11px] text-text-muted mb-1">
              Maker / Taker bps
            </label>
            <div className="grid grid-cols-2 gap-1">
              <input
                id="lab-fee-bps"
                aria-label="Maker fee bps"
                type="number"
                step="any"
                min="0"
                value={feeBpsMaker}
                onChange={(e) => setFeeBpsMaker(Number(e.target.value))}
                className="w-full rounded-md border border-border-strong bg-surface px-2 py-1.5 text-xs font-mono tabular-nums text-text-primary min-h-[36px]"
              />
              <input
                aria-label="Taker fee bps"
                type="number"
                step="any"
                min="0"
                value={feeBpsTaker}
                onChange={(e) => setFeeBpsTaker(Number(e.target.value))}
                className="w-full rounded-md border border-border-strong bg-surface px-2 py-1.5 text-xs font-mono tabular-nums text-text-primary min-h-[36px]"
              />
            </div>
          </div>
          <div>
            <label htmlFor="lab-slip-bps" className="block text-[11px] text-text-muted mb-1">
              Slippage (bps)
            </label>
            <input
              id="lab-slip-bps"
              type="number"
              step="any"
              min="0"
              value={slippageBps}
              onChange={(e) => setSlippageBps(Number(e.target.value))}
              className="w-full rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-mono tabular-nums text-text-primary min-h-[36px]"
            />
          </div>
          <div className="flex flex-col justify-center gap-1.5 pt-3">
            <label className="inline-flex items-center gap-1.5 text-[11px] text-text-secondary cursor-pointer">
              <input
                type="checkbox"
                checked={includeFunding}
                onChange={(e) => setIncludeFunding(e.target.checked)}
                className="h-3.5 w-3.5 accent-accent-primary"
              />
              <span>8h Funding</span>
            </label>
            <label className="inline-flex items-center gap-1.5 text-[11px] text-text-secondary cursor-pointer">
              <input
                type="checkbox"
                checked={useTrailingAtrStop}
                onChange={(e) => setUseTrailingAtrStop(e.target.checked)}
                className="h-3.5 w-3.5 accent-accent-primary"
              />
              <span>Trail ATR ({trailingAtrMultiplier}x)</span>
            </label>
          </div>
        </div>
      </form>

      {/* 3. Saved Runs Leaderboard */}
      <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-xs font-semibold uppercase tracking-wide text-text-primary">
              3. Saved Strategy Lab Runs ({runs.length})
            </h3>
            <p className="text-[11px] text-text-muted">
              Select any run to inspect equity curve, yearly returns, trade ledger, export shareable JSON, or deploy to a live/paper account.
            </p>
          </div>
        </div>

        {runs.length === 0 ? (
          <div className="rounded-md border border-dashed border-border-strong bg-surface px-4 py-5 text-center text-xs text-text-muted">
            No Strategy Lab backtest runs yet. Load historical data above and click <span className="text-text-primary font-medium">Run Backtest</span>.
          </div>
        ) : (
          <div className="overflow-x-auto rounded-md border border-border-subtle bg-surface">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-border-subtle text-[11px] text-text-muted">
                  <th className="py-2 px-3">Run / Source</th>
                  <th className="py-2 px-2">Status</th>
                  <th className="py-2 px-2">TF</th>
                  <th className="py-2 px-2 text-right">Return</th>
                  <th className="py-2 px-2 text-right">CAGR</th>
                  <th className="py-2 px-2 text-right">Sharpe</th>
                  <th className="py-2 px-2 text-right">Max DD</th>
                  <th className="py-2 px-2 text-right">PF</th>
                  <th className="py-2 px-2 text-right">Trades</th>
                  <th className="py-2 px-2 text-right">Worst Trade</th>
                  <th className="py-2 px-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle/70">
                {runs.map((r) => {
                  const selected = r.id === selectedRunId;
                  const m = r.metrics;
                  const worstPass = m ? m.worstTradePct >= -1.01 : false;
                  return (
                    <tr
                      key={r.id}
                      onClick={() => {
                        setSelectedRunId(r.id);
                        setTradesPage(1);
                      }}
                      className={`cursor-pointer transition-colors ${
                        selected ? 'bg-accent-primary/10' : 'hover:bg-surface-hover/50'
                      }`}
                    >
                      <td className="py-2.5 px-3">
                        <div className="font-medium text-text-primary flex flex-wrap items-center gap-1.5">
                          <span>{r.name}</span>
                          {r.promotedStrategyId && (
                            <span className="rounded bg-accent-primary/15 px-1.5 py-0.5 font-mono text-[10px] text-accent-primary">
                              LIBRARY
                            </span>
                          )}
                          {r.deployedAccountId && (
                            <span className="rounded bg-semantic-green-muted px-1.5 py-0.5 font-mono text-[10px] text-semantic-green">
                              DEPLOYED
                            </span>
                          )}
                        </div>
                        <div className="font-mono text-[10px] text-text-muted">
                          {r.sourceType === 'PRESET' ? r.preset : `CUSTOM (${r.strategyId ?? 'inline'})`} · {formatDateTimeShort(r.createdAt)}
                        </div>
                      </td>
                      <td className="py-2.5 px-2 font-mono text-[11px]">
                        <span
                          className={
                            r.status === 'COMPLETED'
                              ? 'text-semantic-green'
                              : r.status === 'RUNNING'
                                ? 'text-accent-primary'
                                : r.status === 'FAILED'
                                  ? 'text-semantic-red'
                                  : 'text-semantic-amber'
                          }
                        >
                          {r.status}
                        </span>
                      </td>
                      <td className="py-2.5 px-2 font-mono text-text-secondary">{r.timeframe}</td>
                      <td
                        className={`py-2.5 px-2 text-right font-mono tabular-nums ${
                          !m
                            ? 'text-text-muted'
                            : m.retPct >= 0
                              ? 'text-semantic-green'
                              : 'text-semantic-red'
                        }`}
                      >
                        {m ? formatPct(m.retPct) : '—'}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums text-text-secondary">
                        {m ? formatPct(m.cagrPct) : '—'}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums text-text-primary">
                        {m ? m.sharpe.toFixed(2) : '—'}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums text-semantic-red">
                        {m ? `-${m.maxDdPct.toFixed(2)}%` : '—'}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums text-text-secondary">
                        {m ? formatPf(m.profitFactor) : '—'}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums text-text-secondary">
                        {m ? m.trades : '—'}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums">
                        {m ? (
                          <span
                            className={
                              worstPass ? 'text-semantic-green' : 'text-semantic-amber'
                            }
                            title={
                              worstPass
                                ? 'Worst trade within -1.00% isolated equity cap'
                                : 'Worst trade exceeded -1.00% equity'
                            }
                          >
                            {m.worstTradePct.toFixed(2)}%
                          </span>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-right">
                        <button
                          type="button"
                          aria-label={`Delete run ${r.name}`}
                          disabled={r.status === 'RUNNING'}
                          onClick={(ev) => {
                            ev.stopPropagation();
                            void handleDeleteRun(r.id);
                          }}
                          className="rounded p-1.5 text-text-muted hover:text-semantic-red hover:bg-surface-hover disabled:opacity-35"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* 4. Selected Run Detail View */}
      {selectedDetail && (
        <section
          className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-4"
          data-testid="lab-run-detail"
        >
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 pb-3 border-b border-border-subtle">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-semibold text-text-primary">{selectedDetail.name}</h3>
                <span className="font-mono text-[11px] text-text-muted">{selectedDetail.id}</span>
                {selectedDetail.promotedStrategyId && (
                  <span className="inline-flex items-center gap-1 rounded bg-accent-primary/15 px-1.5 py-0.5 font-mono text-[10px] text-accent-primary">
                    <Check className="h-3 w-3" aria-hidden="true" />
                    Library: {selectedDetail.promotedStrategyId}
                  </span>
                )}
              </div>
              <p className="text-[11px] text-text-muted mt-0.5 font-mono">
                {selectedDetail.config.symbols.join(', ')} · {selectedDetail.timeframe} · Init{' '}
                {formatUsdt(selectedDetail.config.initialEquity)} ·{' '}
                {selectedDetail.config.isolatedMarginCapPct !== null
                  ? `ISO Cap ${selectedDetail.config.isolatedMarginCapPct}%`
                  : 'Cross Margin'}
              </p>
            </div>

            {selectedDetail.status === 'COMPLETED' && (
              <div className="flex flex-wrap items-center gap-2">
                <a
                  href={`/api/lab/runs/${encodeURIComponent(selectedDetail.id)}/export-spec`}
                  download
                  data-testid="lab-export-json-btn"
                  className="inline-flex items-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover min-h-[38px]"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  Export Strategy JSON
                </a>
                <button
                  type="button"
                  disabled={savingToLib}
                  onClick={() => void handleSaveToLibrary()}
                  data-testid="lab-save-library-btn"
                  className="inline-flex items-center gap-1.5 rounded-md border border-accent-primary/50 bg-accent-primary/15 px-3 py-2 text-xs font-semibold text-accent-primary hover:bg-accent-primary/25 disabled:opacity-50 min-h-[38px]"
                >
                  <BookmarkPlus className="h-3.5 w-3.5" aria-hidden="true" />
                  {savingToLib ? 'Saving...' : 'Save to Library'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDeployError(null);
                    setDeployModalOpen(true);
                  }}
                  data-testid="lab-deploy-bot-btn"
                  className="inline-flex items-center gap-1.5 rounded-md bg-accent-primary px-3.5 py-2 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover min-h-[38px]"
                >
                  <Rocket className="h-3.5 w-3.5" aria-hidden="true" />
                  Deploy to Bot
                </button>
              </div>
            )}
          </div>

          {selectedDetail.errorText && (
            <div className="rounded-md border border-semantic-red/40 bg-semantic-red-muted/20 px-3 py-2 text-xs text-semantic-red">
              {selectedDetail.errorText}
            </div>
          )}

          {/* KPI Strip */}
          {selectedDetail.metrics && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <div className="rounded-md border border-border-subtle bg-surface p-3">
                <div className="text-[11px] text-text-muted">Final Equity / Return</div>
                <div className="mt-1 font-mono tabular-nums text-sm font-semibold text-text-primary">
                  {formatUsdt(selectedDetail.metrics.finalEquity)}
                </div>
                <div
                  className={`font-mono tabular-nums text-xs ${
                    selectedDetail.metrics.retPct >= 0
                      ? 'text-semantic-green'
                      : 'text-semantic-red'
                  }`}
                >
                  {formatPct(selectedDetail.metrics.retPct)} · CAGR {formatPct(selectedDetail.metrics.cagrPct)}
                </div>
              </div>

              <div className="rounded-md border border-border-subtle bg-surface p-3">
                <div className="text-[11px] text-text-muted">Sharpe / Sortino / Calmar</div>
                <div className="mt-1 font-mono tabular-nums text-sm font-semibold text-text-primary">
                  {selectedDetail.metrics.sharpe.toFixed(2)} / {selectedDetail.metrics.sortino.toFixed(2)}
                </div>
                <div className="font-mono tabular-nums text-xs text-text-muted">
                  Calmar {selectedDetail.metrics.calmar.toFixed(2)}
                </div>
              </div>

              <div className="rounded-md border border-border-subtle bg-surface p-3">
                <div className="text-[11px] text-text-muted">Max Drawdown / PF</div>
                <div className="mt-1 font-mono tabular-nums text-sm font-semibold text-semantic-red">
                  -{selectedDetail.metrics.maxDdPct.toFixed(2)}%
                </div>
                <div className="font-mono tabular-nums text-xs text-text-secondary">
                  PF {formatPf(selectedDetail.metrics.profitFactor)} · Win {selectedDetail.metrics.winRate.toFixed(1)}%
                </div>
              </div>

              <div className="rounded-md border border-border-subtle bg-surface p-3">
                <div className="text-[11px] text-text-muted">Tail Risk &amp; Costs</div>
                <div
                  className={`mt-1 font-mono tabular-nums text-sm font-semibold ${
                    selectedDetail.metrics.worstTradePct >= -1.01
                      ? 'text-semantic-green'
                      : 'text-semantic-amber'
                  }`}
                >
                  Worst {selectedDetail.metrics.worstTradePct.toFixed(2)}%
                </div>
                <div className="font-mono tabular-nums text-[11px] text-text-muted">
                  &gt;1% Loss: {selectedDetail.metrics.tradesOver1PctLoss} · ISO Liq: {selectedDetail.metrics.isoLiqCount} · Fees {selectedDetail.metrics.feesPaidPct.toFixed(2)}%
                </div>
              </div>
            </div>
          )}

          {selectedDetail.metrics &&
            selectedDetail.metrics.spotCollateralRebalances !== undefined && (
              <div className="rounded-md border border-border-subtle bg-surface p-3 flex flex-wrap items-center gap-x-6 gap-y-1.5 text-xs font-mono tabular-nums">
                <span className="font-sans text-[11px] font-semibold uppercase tracking-wide text-text-secondary">
                  Spot BTC Collateral Overlay
                </span>
                <span className="text-text-primary">
                  Final Spot BTC: {(selectedDetail.metrics.spotBtcQtyFinal ?? 0).toFixed(5)} BTC
                </span>
                <span className="text-text-secondary">
                  Rebalances: {selectedDetail.metrics.spotCollateralRebalances}
                </span>
                <span className="text-semantic-amber">
                  USDT Borrow Interest: {formatUsdt(selectedDetail.metrics.usdtBorrowInterestUsdt ?? 0)}
                </span>
              </div>
            )}

          {/* Equity Curve Chart */}
          {selectedDetail.equityCurve.length > 0 && (
            <div className="rounded-md border border-border-subtle bg-surface p-3 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-text-secondary">
                  Simulated Equity Curve (Mark-to-Market, Net of Fees &amp; 8h Funding)
                </span>
                <span className="font-mono text-[11px] text-text-muted">
                  {selectedDetail.equityCurve.length} pts
                </span>
              </div>
              <div ref={chartContainerRef} className="w-full h-[240px]" />
            </div>
          )}

          {/* Yearly Return Grid */}
          {yearlyEntries.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-text-secondary">Yearly Returns (UTC)</div>
              <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 gap-2">
                {yearlyEntries.map(([year, ret]) => (
                  <div
                    key={year}
                    className="rounded-md border border-border-subtle bg-surface px-3 py-2 flex items-center justify-between font-mono text-xs tabular-nums"
                  >
                    <span className="text-text-muted">{year}</span>
                    <span
                      className={
                        ret >= 0 ? 'text-semantic-green font-semibold' : 'text-semantic-red font-semibold'
                      }
                    >
                      {formatPct(ret)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Parity Notices */}
          {detailNotices.length > 0 && (
            <div className="rounded-md border border-border-subtle bg-surface p-3 space-y-1">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-semantic-amber">
                Live Execution Parity Notes
              </div>
              <ul className="list-disc pl-4 space-y-0.5 text-[11px] text-text-secondary">
                {detailNotices.map((n, idx) => (
                  <li key={idx}>{n}</li>
                ))}
              </ul>
            </div>
          )}

          {/* Paginated Trades Ledger */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-medium text-text-secondary">
                Trade Ledger ({selectedDetail.totalTradesCount.toLocaleString()} total trades)
              </div>
              <div className="flex items-center gap-2">
                <a
                  href={`/api/lab/runs/${encodeURIComponent(selectedDetail.id)}/trades.csv`}
                  download
                  className="inline-flex items-center gap-1.5 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-[11px] font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover"
                >
                  <FileSpreadsheet className="h-3.5 w-3.5" aria-hidden="true" />
                  Export Trades CSV
                </a>
                {totalPages > 1 && (
                  <div className="flex items-center gap-1 text-[11px] font-mono">
                    <button
                      type="button"
                      disabled={tradesPage <= 1}
                      onClick={() => setTradesPage((p) => Math.max(1, p - 1))}
                      className="rounded border border-border-strong bg-surface px-2 py-1 text-text-secondary disabled:opacity-40"
                    >
                      Prev
                    </button>
                    <span className="px-1.5 text-text-muted">
                      {tradesPage}/{totalPages}
                    </span>
                    <button
                      type="button"
                      disabled={tradesPage >= totalPages}
                      onClick={() => setTradesPage((p) => Math.min(totalPages, p + 1))}
                      className="rounded border border-border-strong bg-surface px-2 py-1 text-text-secondary disabled:opacity-40"
                    >
                      Next
                    </button>
                  </div>
                )}
              </div>
            </div>

            {selectedDetail.trades.length === 0 ? (
              <div className="rounded-md border border-border-subtle bg-surface px-3 py-4 text-center text-xs text-text-muted">
                No closed trades recorded for this run.
              </div>
            ) : (
              <div className="overflow-x-auto rounded-md border border-border-subtle bg-surface">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-border-subtle text-[11px] text-text-muted">
                      <th className="py-2 px-2.5">Symbol</th>
                      <th className="py-2 px-2">Side</th>
                      <th className="py-2 px-2">Entry → Exit (UTC)</th>
                      <th className="py-2 px-2 text-right">Entry</th>
                      <th className="py-2 px-2 text-right">Exit</th>
                      <th className="py-2 px-2">Reason</th>
                      <th className="py-2 px-2 text-right">Fees / Fund</th>
                      <th className="py-2 px-2 text-right">Net PnL</th>
                      <th className="py-2 px-2.5 text-right">Eq % / R</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border-subtle/70 font-mono tabular-nums">
                    {selectedDetail.trades.map((t) => (
                      <tr key={t.id} className="hover:bg-surface-hover/40">
                        <td className="py-2 px-2.5 font-semibold text-text-primary">{t.symbol}</td>
                        <td className="py-2 px-2">
                          <span
                            className={
                              t.side === 'LONG' ? 'text-semantic-green' : 'text-semantic-red'
                            }
                          >
                            {t.side}
                          </span>
                        </td>
                        <td className="py-2 px-2 text-[11px] text-text-muted whitespace-nowrap">
                          {formatDateTimeShort(t.entryTime)} → {formatDateTimeShort(t.exitTime)}
                        </td>
                        <td className="py-2 px-2 text-right text-text-secondary">{t.entryPrice}</td>
                        <td className="py-2 px-2 text-right text-text-secondary">{t.exitPrice}</td>
                        <td className="py-2 px-2 text-[11px]">
                          <span
                            className={
                              t.exitReason === 'ISO_LIQ'
                                ? 'text-semantic-amber font-semibold'
                                : t.exitReason === 'STOP_LOSS'
                                  ? 'text-semantic-red'
                                  : t.exitReason === 'TAKE_PROFIT'
                                    ? 'text-semantic-green'
                                    : 'text-text-secondary'
                            }
                          >
                            {t.exitReason}
                          </span>
                        </td>
                        <td className="py-2 px-2 text-right text-[11px] text-text-muted whitespace-nowrap">
                          -{t.feesUsdt.toFixed(2)} / {t.fundingUsdt >= 0 ? '+' : ''}
                          {t.fundingUsdt.toFixed(2)}
                        </td>
                        <td
                          className={`py-2 px-2 text-right font-semibold ${
                            t.netPnl >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                          }`}
                        >
                          {t.netPnl >= 0 ? '+' : ''}
                          {formatUsdt(t.netPnl)}
                        </td>
                        <td
                          className={`py-2 px-2.5 text-right text-[11px] whitespace-nowrap ${
                            t.pnlPctEquity >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                          }`}
                        >
                          {t.pnlPctEquity >= 0 ? '+' : ''}
                          {t.pnlPctEquity.toFixed(2)}% ({t.rMultiple.toFixed(2)}R)
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      )}

      <StrategyLabDeployModal
        open={deployModalOpen}
        run={selectedDetail}
        accounts={accounts}
        defaultAccountId={targetAccountId}
        currentConfig={currentConfig}
        notices={detailNotices}
        deploying={deploying}
        error={deployError}
        onClose={() => setDeployModalOpen(false)}
        onConfirm={handleConfirmDeploy}
      />
    </div>
  );
};
