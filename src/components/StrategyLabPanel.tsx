import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AreaSeries,
  ColorType,
  createChart,
  type UTCTimestamp,
} from 'lightweight-charts';
import {
  AlertTriangle,
  BookmarkPlus,
  Database,
  Download,
  FileSpreadsheet,
  FlaskConical,
  FolderUp,
  Globe,
  Play,
  RefreshCw,
  Rocket,
  Search,
  Square,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  parseAndValidateStrategySpec,
  type CustomStrategySummary,
  type StrategySpec,
} from '../../shared/schemas/strategySpec';
import {
  SymbolSchema,
  type AccountSummary,
  type BotConfig,
  type LabDatasetCoverage,
  type LabRunDetail,
  type LabRunSummary,
  type LabSymbolStatus,
  type PresetName,
  type Timeframe,
  type TradingSymbol,
} from '../../shared/schemas/trading';
import type { MutationResult } from '../hooks/useTradingSocket';
import { formatPct, formatUsdt, getChartPalette } from '../utils/format';
import {
  applySpecToSetupDraft,
  createDefaultSetupDraft,
  draftToLabRunPayload,
  summarizeCoverageForTimeframe,
  type StrategySetupDraft,
} from '../utils/strategySetup';
import { StrategyLabDeployModal } from './StrategyLabDeployModal';
import { StrategySetupForm } from './StrategySetupForm';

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

interface SyncProgressInfo {
  symbol: TradingSymbol;
  stage: 'DISCOVERY' | 'KLINES' | 'FUNDING';
  fetchedBars: number;
  fetchedFunding: number;
  completedSymbols: number;
  totalSymbols: number;
}

interface StrategyLabPanelProps {
  accounts: readonly AccountSummary[];
  targetAccountId: string;
  currentConfig: BotConfig;
  customStrategies: readonly CustomStrategySummary[];
  defaultEquity: number;
  onLabWriteRequest: LabWriteRequestFn;
  onDeployedToAccount?: (accountId: string) => void;
}

const TIMEFRAMES: Timeframe[] = ['1H', '2H', '4H', '12H', '1D'];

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
  onDeployedToAccount,
}) => {
  // Unified Setup Draft (1:1 with Live Sleeves)
  const [draft, setDraft] = useState<StrategySetupDraft>(() => {
    const base = createDefaultSetupDraft(currentConfig);
    return {
      ...base,
      sourceMode: 'PRESET',
      preset:
        currentConfig.preset === 'CUSTOM_STRATEGY' ? 'D34_ST34_ISO1Pct' : currentConfig.preset,
      initialEquity: Math.max(500, Math.round(defaultEquity)),
      runName: 'D34/ST3.4 ISO 1% Sandbox',
    };
  });
  const [activeCustomSpec, setActiveCustomSpec] = useState<StrategySpec | null>(null);
  const [specParseError, setSpecParseError] = useState<string | null>(null);

  // Dataset manager state
  const [coverage, setCoverage] = useState<LabDatasetCoverage[]>([]);
  const [coverageSearch, setCoverageSearch] = useState('');
  const [showAllCoverage, setShowAllCoverage] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncProgress, setSyncProgress] = useState<SyncProgressInfo | null>(null);
  const [syncTimeframe, setSyncTimeframe] = useState<Timeframe>('1D');
  const [syncStartDate, setSyncStartDate] = useState<string>(() =>
    toDateInputValue(Date.now() - 365 * 24 * 60 * 60 * 1000)
  );
  const [syncEndDate, setSyncEndDate] = useState<string>(() => toDateInputValue(Date.now()));
  const [syncIncludeFunding, setSyncIncludeFunding] = useState(true);

  // Single CSV & Bulk Historical Import state
  const [importTab, setImportTab] = useState<'none' | 'single' | 'bulk'>('none');
  const [csvSymbol, setCsvSymbol] = useState<string>('BTCUSDT');
  const [csvTimeframe, setCsvTimeframe] = useState<Timeframe>('1D');
  const [csvStatus, setCsvStatus] = useState<LabSymbolStatus>('IMPORTED');
  const [csvListingDate, setCsvListingDate] = useState<string>('');
  const [csvText, setCsvText] = useState('');
  const [fundingCsvText, setFundingCsvText] = useState('');
  const [csvImporting, setCsvImporting] = useState(false);

  const [bulkTimeframe, setBulkTimeframe] = useState<Timeframe>('1D');
  const [bulkStatus, setBulkStatus] = useState<LabSymbolStatus>('DELISTED');
  const [bulkFiles, setBulkFiles] = useState<
    Array<{ filename: string; csvText: string; fundingCsvText?: string }>
  >([]);
  const [bulkImporting, setBulkImporting] = useState(false);
  const bulkFileInputRef = useRef<HTMLInputElement | null>(null);

  // Runs & Detail state
  const [runs, setRuns] = useState<LabRunSummary[]>([]);
  const [activeRun, setActiveRun] = useState<ActiveRunInfo | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [selectedDetail, setSelectedDetail] = useState<LabRunDetail | null>(null);
  const [detailNotices, setDetailNotices] = useState<string[]>([]);
  const [tradesPage, setTradesPage] = useState<number>(1);
  const [compareIds, setCompareIds] = useState<string[]>([]);
  const [compareDetails, setCompareDetails] = useState<LabRunDetail[]>([]);

  // Feedback & modal state
  const [launching, setLaunching] = useState(false);
  const [savingToLib, setSavingToLib] = useState(false);
  const [deployModalOpen, setDeployModalOpen] = useState(false);
  const [deploying, setDeploying] = useState(false);
  const [deployError, setDeployError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const chartContainerRef = useRef<HTMLDivElement | null>(null);
  const prevSyncingRef = useRef(false);

  const syncedSymbolsForDraftTf = useMemo(
    () => summarizeCoverageForTimeframe(coverage, draft.timeframe).symbolsForTimeframe,
    [coverage, draft.timeframe]
  );

  const fetchDatasets = useCallback(async () => {
    try {
      const res = await fetch('/api/lab/datasets');
      if (!res.ok) return;
      const data = (await res.json()) as {
        coverage?: LabDatasetCoverage[];
        syncing?: boolean;
        syncProgress?: SyncProgressInfo | null;
        lastSyncResult?: { totalBarsUpserted: number; totalFundingUpserted: number; symbols: unknown[] } | null;
        lastSyncError?: string | null;
      };
      if (data.coverage) setCoverage(data.coverage);
      const isNowSyncing = Boolean(data.syncing);
      setSyncing(isNowSyncing);
      setSyncProgress(data.syncProgress ?? null);

      if (prevSyncingRef.current && !isNowSyncing) {
        if (data.lastSyncError) {
          setFeedback({ type: 'err', text: `Sync ended: ${data.lastSyncError}` });
        } else if (data.lastSyncResult) {
          setFeedback({
            type: 'ok',
            text: `Synced ${data.lastSyncResult.symbols.length} symbols (${data.lastSyncResult.totalBarsUpserted.toLocaleString()} bars, ${data.lastSyncResult.totalFundingUpserted.toLocaleString()} funding rates).`,
          });
        }
      }
      prevSyncingRef.current = isNowSyncing;
    } catch {
      // Ignore transient poll errors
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
      if (data.runs) {
        setRuns(data.runs);
        setSelectedRunId((prev) => prev ?? data.runs?.[0]?.id ?? null);
      }
      setActiveRun(data.activeRun ?? null);
    } catch {
      // Ignore transient poll errors
    }
  }, []);

  const fetchRunDetail = useCallback(async (runId: string, page: number) => {
    try {
      const res = await fetch(
        `/api/lab/runs/${encodeURIComponent(runId)}?tradesPage=${page}&tradesPageSize=50`
      );
      if (!res.ok) return;
      const data = (await res.json()) as { run?: LabRunDetail; notices?: string[] };
      if (data.run) setSelectedDetail(data.run);
      setDetailNotices(data.notices ?? []);
    } catch {
      // Ignore
    }
  }, []);

  useEffect(() => {
    void fetchDatasets();
    void fetchRuns();
  }, [fetchDatasets, fetchRuns]);

  // Poll active backtest run every 1s
  useEffect(() => {
    if (!activeRun) return;
    const timer = setInterval(() => {
      void fetchRuns();
      if (selectedRunId) {
        void fetchRunDetail(selectedRunId, tradesPage);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [activeRun, fetchRuns, fetchRunDetail, selectedRunId, tradesPage]);

  // Poll active exchange-wide dataset sync every 1.5s
  useEffect(() => {
    if (!syncing) return;
    const timer = setInterval(() => {
      void fetchDatasets();
    }, 1500);
    return () => clearInterval(timer);
  }, [syncing, fetchDatasets]);

  useEffect(() => {
    if (!selectedRunId) {
      setSelectedDetail(null);
      return;
    }
    void fetchRunDetail(selectedRunId, tradesPage);
  }, [selectedRunId, tradesPage, fetchRunDetail]);

  useEffect(() => {
    if (compareIds.length < 2) {
      setCompareDetails([]);
      return;
    }
    let cancelled = false;
    void Promise.all(
      compareIds.map(async (id) => {
        const res = await fetch(`/api/lab/runs/${encodeURIComponent(id)}?tradesPage=1&tradesPageSize=1`);
        if (!res.ok) return null;
        const data = (await res.json()) as { run?: LabRunDetail };
        return data.run ?? null;
      })
    ).then((items) => {
      if (!cancelled) {
        setCompareDetails(items.filter((x): x is LabRunDetail => x !== null));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [compareIds]);

  // Strategy Source Handlers (using shared applySpecToSetupDraft)
  const handleSelectPreset = useCallback((nextPreset: PresetName) => {
    setActiveCustomSpec(null);
    setSpecParseError(null);
    setDraft((prev) => {
      if (nextPreset === 'D34_ST34_ISO1Pct') {
        return {
          ...prev,
          sourceMode: 'PRESET',
          preset: nextPreset,
          symbolMode: 'FIXED',
          universeMode: 'SELECTED',
          timeframe: '4H',
          sizingMode: 'RISK_PCT',
          riskPerTradePct: 1.0,
          marginMode: 'ISOLATED',
          isolatedMarginCapPct: 1.0,
          maxLeverage: 5,
          maxGrossLeverageCap: 5,
          slMode: 'ATR_PCT',
          slAtrMultiplier: 2.5,
          slMinDistancePct: 1.5,
          slMaxDistancePct: 10.0,
          tpRMultiple: null,
          useTrailingAtrStop: false,
          cooldownBars: 6,
          reentryLockoutAfterStop: true,
          orderMode: 'POST_ONLY_LIMIT',
          spotOverlayEnabled: false,
          runName: 'D34/ST3.4 ISO 1% Sandbox',
        };
      }
      return {
        ...prev,
        sourceMode: 'PRESET',
        preset: nextPreset,
        symbolMode: 'FIXED',
        universeMode: 'SELECTED',
        timeframe: '4H',
        sizingMode: 'RISK_PCT',
        riskPerTradePct: 6.0,
        marginMode: 'CROSS',
        isolatedMarginCapPct: null,
        maxLeverage: 5,
        maxGrossLeverageCap: 5,
        slMode: 'ATR_PCT',
        slAtrMultiplier: 2.0,
        tpRMultiple: 3.0,
        spotOverlayEnabled: false,
        runName: `${nextPreset} Lab Run`,
      };
    });
  }, []);

  const handleSelectSavedStrategy = useCallback(
    async (strategyId: string) => {
      if (!strategyId) {
        setDraft((prev) => ({ ...prev, strategyId: '' }));
        setActiveCustomSpec(null);
        return;
      }
      setDraft((prev) => ({ ...prev, sourceMode: 'SAVED_SPEC', strategyId }));
      setSpecParseError(null);
      try {
        const res = await fetch(`/api/strategies/${encodeURIComponent(strategyId)}`);
        if (!res.ok) return;
        const data = (await res.json()) as { spec?: StrategySpec; rawSpecJson?: string };
        if (data.spec) {
          setActiveCustomSpec(data.spec);
          const syncedForSpecTf = summarizeCoverageForTimeframe(
            coverage,
            data.spec.universe.timeframe
          ).symbolsForTimeframe;
          setDraft((prev) =>
            applySpecToSetupDraft(prev, data.spec!, {
              sourceMode: 'SAVED_SPEC',
              rawJson: data.rawSpecJson,
              syncedSymbols: syncedForSpecTf,
            })
          );
          setSyncTimeframe(data.spec.universe.timeframe);
        }
      } catch {
        // Ignore
      }
    },
    [coverage]
  );

  const handleCustomJsonLoaded = useCallback(
    (rawJson: string, filename?: string) => {
      setDraft((prev) => ({ ...prev, sourceMode: 'CUSTOM_JSON', inlineSpecJson: rawJson }));
      const trimmed = rawJson.trim();
      if (!trimmed) {
        setActiveCustomSpec(null);
        setSpecParseError(null);
        return;
      }
      try {
        const rawObj = JSON.parse(trimmed) as unknown;
        const validated = parseAndValidateStrategySpec(rawObj);
        if (!validated.valid || !validated.spec) {
          setActiveCustomSpec(null);
          setSpecParseError(
            validated.errors
              .slice(0, 3)
              .map((e) => `${e.path}: ${e.message}`)
              .join(' | ') || 'Strategy JSON failed apexsleeve.strategy.v1 validation'
          );
          return;
        }
        const spec = validated.spec;
        setActiveCustomSpec(spec);
        setSpecParseError(null);
        const syncedForSpecTf = summarizeCoverageForTimeframe(
          coverage,
          spec.universe.timeframe
        ).symbolsForTimeframe;
        setDraft((prev) =>
          applySpecToSetupDraft(prev, spec, {
            sourceMode: 'CUSTOM_JSON',
            rawJson: trimmed,
            syncedSymbols: syncedForSpecTf,
          })
        );
        setSyncTimeframe(spec.universe.timeframe);
        setFeedback({
          type: 'ok',
          text: `Loaded ${filename ? `"${filename}"` : 'spec'} -> ${spec.name} (${spec.universe.timeframe}, ${spec.universe.symbolMode}${
            spec.spotCollateralOverlay?.enabled
              ? `, ${spec.spotCollateralOverlay.rebalanceFreq} Spot BTC overlay`
              : ''
          }). All 6 sections auto-populated.`,
        });
      } catch (err) {
        setActiveCustomSpec(null);
        setSpecParseError(err instanceof Error ? err.message : 'Invalid JSON syntax');
      }
    },
    [coverage]
  );

  const handleLoadExampleSpec = useCallback(
    async (template: 'idls-v2' | 'd34') => {
      try {
        const res = await fetch(
          template === 'idls-v2'
            ? '/api/strategies/example?template=idls-v2'
            : '/api/strategies/example'
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as { spec?: StrategySpec };
        if (data.spec) {
          handleCustomJsonLoaded(JSON.stringify(data.spec, null, 2), `${template}.strategy.json`);
        }
      } catch (err) {
        setFeedback({
          type: 'err',
          text: err instanceof Error ? err.message : 'Failed to load example spec',
        });
      }
    },
    [handleCustomJsonLoaded]
  );

  // Dataset Sync Handlers
  const handleSyncDatasets = async (syncAllActiveLinearPerps: boolean) => {
    const startTs = dateInputToUtcStart(syncStartDate);
    const endTs = dateInputToUtcEnd(syncEndDate);
    if (!startTs || !endTs || endTs <= startTs) {
      setFeedback({ type: 'err', text: 'Select a valid start and end date range before syncing.' });
      return;
    }

    const targetSymbols = syncAllActiveLinearPerps
      ? []
      : Array.from(new Set([...draft.symbols, draft.benchmarkSymbol]));

    if (!syncAllActiveLinearPerps && targetSymbols.length === 0) {
      setFeedback({ type: 'err', text: 'Select at least 1 symbol to sync.' });
      return;
    }

    setSyncing(true);
    prevSyncingRef.current = true;
    setFeedback(null);

    const res = await onLabWriteRequest<{
      async?: boolean;
      result?: { totalBarsUpserted: number; totalFundingUpserted: number; symbols: unknown[] };
      coverage?: LabDatasetCoverage[];
    }>('/api/lab/datasets/sync', 'POST', {
      symbols: targetSymbols,
      syncAllActiveLinearPerps,
      timeframe: syncTimeframe,
      startTs,
      endTs,
      includeFunding: syncIncludeFunding,
    });

    if (!res.ok) {
      setSyncing(false);
      prevSyncingRef.current = false;
      setFeedback({ type: 'err', text: res.error ?? 'Public Bybit dataset sync failed' });
      return;
    }

    if (res.data?.coverage) setCoverage(res.data.coverage);
    if (res.data?.async) {
      setFeedback({
        type: 'ok',
        text: 'Started exchange-wide Bybit Linear USDT Perps sync in background. Progress updates live below.',
      });
    } else {
      setSyncing(false);
      prevSyncingRef.current = false;
      const r = res.data?.result;
      setFeedback({
        type: 'ok',
        text: `Synced ${r?.totalBarsUpserted ?? 0} closed candles and ${r?.totalFundingUpserted ?? 0} funding settlements (${syncTimeframe}).`,
      });
    }
  };

  const handleCancelSync = async () => {
    const res = await onLabWriteRequest('/api/lab/datasets/sync/cancel', 'POST');
    if (res.ok) {
      setFeedback({ type: 'ok', text: 'Cancellation signal sent to active dataset sync.' });
    }
  };

  // Single CSV Import
  const handleImportCsv = async () => {
    const cleanSym = csvSymbol.trim().toUpperCase();
    if (!SymbolSchema.safeParse(cleanSym).success) {
      setFeedback({ type: 'err', text: 'Enter a valid *USDT symbol (e.g. BTCUSDT, WIFUSDT, LUNA2USDT).' });
      return;
    }
    if (!csvText.trim()) {
      setFeedback({ type: 'err', text: 'Paste CSV content or upload a .csv file first.' });
      return;
    }
    setCsvImporting(true);
    setFeedback(null);
    const listingTime = csvListingDate ? dateInputToUtcStart(csvListingDate) : undefined;
    const res = await onLabWriteRequest<{
      result?: { importedBars: number; importedFundingRates: number; symbol: string; status: string };
      coverage?: LabDatasetCoverage[];
    }>('/api/lab/datasets/import-csv', 'POST', {
      symbol: cleanSym,
      timeframe: csvTimeframe,
      csvText,
      fundingCsvText: fundingCsvText.trim() ? fundingCsvText : undefined,
      status: csvStatus,
      listingTime: listingTime ?? undefined,
    });
    setCsvImporting(false);
    if (!res.ok) {
      setFeedback({ type: 'err', text: res.error ?? 'CSV import failed' });
      return;
    }
    if (res.data?.coverage) setCoverage(res.data.coverage);
    setCsvText('');
    setFundingCsvText('');
    setFeedback({
      type: 'ok',
      text: `Imported ${res.data?.result?.importedBars ?? 0} bars + ${res.data?.result?.importedFundingRates ?? 0} funding points for ${cleanSym} (${csvTimeframe}, ${res.data?.result?.status ?? csvStatus}).`,
    });
  };

  // Multi-File Bulk Historical Import (OHLCV + optional *_funding.csv pairing)
  const handleBulkFilesSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = Array.from(e.target.files ?? []);
    if (fileList.length === 0) return;

    const klineMap = new Map<string, { filename: string; csvText: string }>();
    const fundingMap = new Map<string, string>();

    for (const file of fileList) {
      const text = await file.text();
      const lower = file.name.toLowerCase();
      const symMatch = file.name.toUpperCase().match(/([A-Z0-9]{2,16}USDT)/);
      const key = symMatch ? symMatch[1] : file.name;
      if (lower.includes('funding')) {
        fundingMap.set(key, text);
      } else {
        klineMap.set(key, { filename: file.name, csvText: text });
      }
    }

    const assembled: Array<{ filename: string; csvText: string; fundingCsvText?: string }> = [];
    for (const [key, item] of klineMap.entries()) {
      assembled.push({
        filename: item.filename,
        csvText: item.csvText,
        fundingCsvText: fundingMap.get(key),
      });
    }
    setBulkFiles(assembled);
    e.target.value = '';
  };

  const handleRunBulkImport = async () => {
    if (bulkFiles.length === 0) return;
    setBulkImporting(true);
    setFeedback(null);
    const res = await onLabWriteRequest<{
      result?: {
        importedCount: number;
        failedCount: number;
        totalBarsImported: number;
        totalFundingImported: number;
      };
      coverage?: LabDatasetCoverage[];
    }>('/api/lab/datasets/import-bulk', 'POST', {
      defaultTimeframe: bulkTimeframe,
      defaultStatus: bulkStatus,
      files: bulkFiles,
    });
    setBulkImporting(false);
    if (!res.ok) {
      setFeedback({ type: 'err', text: res.error ?? 'Bulk dataset import failed' });
      return;
    }
    if (res.data?.coverage) setCoverage(res.data.coverage);
    setBulkFiles([]);
    const r = res.data?.result;
    setFeedback({
      type: r && r.failedCount > 0 ? 'err' : 'ok',
      text: `Bulk imported ${r?.importedCount ?? 0} file(s) (${r?.totalBarsImported ?? 0} bars, ${r?.totalFundingImported ?? 0} funding pts)${
        r && r.failedCount > 0 ? ` — ${r.failedCount} failed.` : '.'
      }`,
    });
  };

  // Run Launch / Cancel / Save / Deploy / Delete
  const handleLaunchRun = async () => {
    if (draft.sourceMode !== 'PRESET' && specParseError) {
      setFeedback({ type: 'err', text: `Fix Strategy Spec JSON error first: ${specParseError}` });
      return;
    }
    setLaunching(true);
    setFeedback(null);

    const payload = draftToLabRunPayload(draft, activeCustomSpec);
    const res = await onLabWriteRequest<{ run?: LabRunSummary }>('/api/lab/runs', 'POST', payload);
    setLaunching(false);

    if (!res.ok) {
      setFeedback({ type: 'err', text: res.error ?? 'Failed to start Strategy Lab backtest' });
      return;
    }
    if (res.data?.run) {
      setSelectedRunId(res.data.run.id);
      setTradesPage(1);
    }
    await fetchRuns();
  };

  const handleCancelRun = async () => {
    if (!activeRun) return;
    await onLabWriteRequest(`/api/lab/runs/${encodeURIComponent(activeRun.runId)}/cancel`, 'POST');
    await fetchRuns();
  };

  const handleSaveToLibrary = async () => {
    if (!selectedDetail) return;
    setSavingToLib(true);
    setFeedback(null);
    const res = await onLabWriteRequest<{ strategy?: { id: string; name: string } }>(
      `/api/lab/runs/${encodeURIComponent(selectedDetail.id)}/save-to-library`,
      'POST',
      {}
    );
    setSavingToLib(false);
    if (!res.ok) {
      setFeedback({ type: 'err', text: res.error ?? 'Failed to save strategy to library' });
      return;
    }
    setFeedback({
      type: 'ok',
      text: `Saved "${res.data?.strategy?.name ?? selectedDetail.name}" to Strategy Library (${res.data?.strategy?.id ?? ''}).`,
    });
    await fetchRuns();
    await fetchRunDetail(selectedDetail.id, tradesPage);
  };

  const handleConfirmDeploy = async (accountId: string) => {
    if (!selectedDetail) return;
    setDeploying(true);
    setDeployError(null);
    const res = await onLabWriteRequest<{ accountId?: string; mode?: string }>(
      `/api/lab/runs/${encodeURIComponent(selectedDetail.id)}/deploy`,
      'POST',
      { accountId }
    );
    setDeploying(false);
    if (!res.ok) {
      setDeployError(res.error ?? 'Failed to deploy strategy to account');
      return;
    }
    setDeployModalOpen(false);
    const accName = accounts.find((a) => a.id === accountId)?.name ?? accountId;
    setFeedback({
      type: 'ok',
      text: `Deployed "${selectedDetail.name}" 1:1 to ${accName} (mode preserved: ${res.data?.mode ?? 'PAPER'}).`,
    });
    await fetchRuns();
    await fetchRunDetail(selectedDetail.id, tradesPage);
    onDeployedToAccount?.(accountId);
  };

  const handleDeleteRun = async (runId: string) => {
    const res = await onLabWriteRequest(`/api/lab/runs/${encodeURIComponent(runId)}`, 'DELETE');
    if (!res.ok) {
      setFeedback({ type: 'err', text: res.error ?? 'Failed to delete run' });
      return;
    }
    setCompareIds((prev) => prev.filter((id) => id !== runId));
    if (selectedRunId === runId) {
      setSelectedRunId(null);
      setSelectedDetail(null);
    }
    await fetchRuns();
  };

  const toggleCompare = (runId: string) => {
    setCompareIds((prev) => {
      if (prev.includes(runId)) return prev.filter((id) => id !== runId);
      if (prev.length >= 3) return [...prev.slice(1), runId];
      return [...prev, runId];
    });
  };

  // Equity Curve Chart Rendering
  const chartSeries = useMemo(() => {
    if (!selectedDetail?.equityCurve.length) return [];
    const dedup = new Map<number, number>();
    for (const pt of selectedDetail.equityCurve) {
      dedup.set(Math.floor(pt.timestamp / 1000), pt.equity);
    }
    return Array.from(dedup.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([time, value]) => ({ time: time as UTCTimestamp, value }));
  }, [selectedDetail]);

  useEffect(() => {
    const el = chartContainerRef.current;
    if (!el || chartSeries.length === 0) return;

    const { surfaceElevated, borderSubtle, textMuted, semanticGreen, semanticRed } =
      getChartPalette();
    const isPositive = (selectedDetail?.metrics?.retPct ?? 0) >= 0;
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
  }, [chartSeries, selectedDetail?.metrics?.retPct]);

  const filteredCoverage = useMemo(() => {
    const q = coverageSearch.trim().toUpperCase();
    if (!q) return coverage;
    return coverage.filter(
      (row) =>
        row.symbol.includes(q) ||
        row.timeframe.includes(q) ||
        (row.status ?? 'ACTIVE').includes(q)
    );
  }, [coverage, coverageSearch]);

  const visibleCoverage = showAllCoverage ? filteredCoverage : filteredCoverage.slice(0, 20);
  const coverageSummaryAllTf = useMemo(
    () => summarizeCoverageForTimeframe(coverage, syncTimeframe),
    [coverage, syncTimeframe]
  );

  const metrics = selectedDetail?.metrics ?? null;
  const totalPages = selectedDetail
    ? Math.max(1, Math.ceil(selectedDetail.totalTradesCount / selectedDetail.tradesPageSize))
    : 1;

  return (
    <div className="space-y-4" data-testid="strategy-lab-panel">
      {/* Header Banner */}
      <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <FlaskConical className="h-4 w-4 text-accent-primary shrink-0" aria-hidden="true" />
            <h2 className="text-sm font-semibold text-text-primary">
              Strategy Lab — Isolated Sandbox &amp; Full-Universe Replay
            </h2>
            <span className="font-mono text-[11px] text-semantic-green">
              Zero Live Risk · 1:1 Live Setup Parity
            </span>
          </div>
          <p className="text-xs text-text-muted mt-1">
            Sync individual coins, all active Bybit Linear USDT perpetuals, or bulk-import survivorship-free CSVs (including delisted coins). Validated runs deploy 1:1 to Live Sleeves without re-entering settings.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {activeRun ? (
            <button
              type="button"
              onClick={() => void handleCancelRun()}
              className="inline-flex items-center gap-1.5 rounded-md border border-semantic-red bg-semantic-red/15 px-3 py-2 text-xs font-semibold text-semantic-red hover:bg-semantic-red/25 transition-colors whitespace-nowrap min-h-[38px]"
            >
              <Square className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Cancel Run ({activeRun.progressPct}%)</span>
            </button>
          ) : (
            <button
              type="button"
              disabled={launching}
              onClick={() => void handleLaunchRun()}
              data-testid="lab-run-backtest-btn"
              className="inline-flex items-center gap-1.5 rounded-md bg-accent-primary px-4 py-2 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover disabled:opacity-50 transition-colors whitespace-nowrap min-h-[38px]"
            >
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{launching ? 'Starting...' : 'Run Lab Backtest'}</span>
            </button>
          )}
        </div>
      </section>

      {feedback && (
        <div
          role={feedback.type === 'err' ? 'alert' : 'status'}
          className={`rounded-md border px-3.5 py-2.5 text-xs ${
            feedback.type === 'err'
              ? 'border-semantic-red/40 bg-semantic-red-muted/30 text-semantic-red'
              : 'border-semantic-green/40 bg-semantic-green-muted/30 text-semantic-green'
          }`}
        >
          {feedback.text}
        </div>
      )}

      {/* ==================================================================== */}
      {/* UNIFIED 6-SECTION STRATEGY SETUP FORM (1:1 WITH LIVE SLEEVES)        */}
      {/* ==================================================================== */}
      <StrategySetupForm
        mode="lab"
        idPrefix="lab"
        draft={draft}
        onChange={setDraft}
        customStrategies={customStrategies}
        activeCustomSpec={activeCustomSpec}
        onSelectPreset={handleSelectPreset}
        onSelectSavedStrategy={(id) => void handleSelectSavedStrategy(id)}
        onCustomJsonLoaded={handleCustomJsonLoaded}
        onLoadExampleSpec={(tpl) => void handleLoadExampleSpec(tpl)}
        coverage={coverage}
        liveAvailableSymbols={syncedSymbolsForDraftTf}
        specParseError={specParseError}
        disabled={Boolean(activeRun) || launching}
        footerActions={
          <button
            type="button"
            disabled={Boolean(activeRun) || launching}
            onClick={() => void handleLaunchRun()}
            className="inline-flex items-center gap-1.5 rounded-md bg-accent-primary px-4 py-2 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover disabled:opacity-50 transition-colors whitespace-nowrap min-h-[38px]"
          >
            <Play className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{launching ? 'Starting...' : 'Run Lab Backtest'}</span>
          </button>
        }
      />

      {/* ==================================================================== */}
      {/* HISTORICAL DATASET MANAGER (PUBLIC BYBIT SYNC + BULK DELISTED IMPORT)*/}
      {/* ==================================================================== */}
      <section
        aria-label="Historical Dataset Manager"
        className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-3"
      >
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Database className="h-4 w-4 text-accent-primary shrink-0" aria-hidden="true" />
            <h3 className="text-xs font-semibold uppercase tracking-wider text-text-primary">
              Historical Dataset Store (Isolated SQLite)
            </h3>
            <span className="font-mono text-[11px] tabular-nums text-text-muted">
              {coverage.length} series · {coverageSummaryAllTf.activeSymbols} active +{' '}
              {coverageSummaryAllTf.delistedOrImportedSymbols} delisted/imported on {syncTimeframe}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setImportTab((t) => (t === 'single' ? 'none' : 'single'))}
              data-testid="lab-toggle-csv-btn"
              className={`inline-flex items-center gap-1 rounded border px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap min-h-[34px] ${
                importTab === 'single'
                  ? 'border-accent-primary bg-accent-primary/15 text-accent-primary'
                  : 'border-border-strong bg-surface text-text-primary hover:bg-surface-hover'
              }`}
            >
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Import CSV</span>
            </button>

            <button
              type="button"
              onClick={() => setImportTab((t) => (t === 'bulk' ? 'none' : 'bulk'))}
              data-testid="lab-toggle-bulk-btn"
              className={`inline-flex items-center gap-1 rounded border px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap min-h-[34px] ${
                importTab === 'bulk'
                  ? 'border-accent-primary bg-accent-primary/15 text-accent-primary'
                  : 'border-border-strong bg-surface text-text-primary hover:bg-surface-hover'
              }`}
            >
              <FolderUp className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Bulk Import (Delisted / Offline)</span>
            </button>
          </div>
        </div>

        {/* Public Bybit Sync Bar */}
        <div className="rounded-md border border-border-subtle bg-surface p-3 space-y-2.5">
          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-2.5 items-end">
            <div>
              <label htmlFor="sync-tf" className="block text-[11px] text-text-muted mb-1">
                Timeframe
              </label>
              <select
                id="sync-tf"
                value={syncTimeframe}
                onChange={(e) => setSyncTimeframe(e.target.value as Timeframe)}
                className="w-full rounded-md border border-border-strong bg-surface-elevated px-2.5 py-1.5 text-xs text-text-primary min-h-[36px]"
              >
                {TIMEFRAMES.map((tf) => (
                  <option key={tf} value={tf}>
                    {tf}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="sync-start" className="block text-[11px] text-text-muted mb-1">
                From (UTC)
              </label>
              <input
                id="sync-start"
                type="date"
                value={syncStartDate}
                onChange={(e) => setSyncStartDate(e.target.value)}
                className="w-full rounded-md border border-border-strong bg-surface-elevated px-2 py-1.5 text-xs font-mono text-text-primary min-h-[36px]"
              />
            </div>

            <div>
              <label htmlFor="sync-end" className="block text-[11px] text-text-muted mb-1">
                To (UTC)
              </label>
              <input
                id="sync-end"
                type="date"
                value={syncEndDate}
                onChange={(e) => setSyncEndDate(e.target.value)}
                className="w-full rounded-md border border-border-strong bg-surface-elevated px-2 py-1.5 text-xs font-mono text-text-primary min-h-[36px]"
              />
            </div>

            <div className="flex items-center h-[36px]">
              <label className="inline-flex items-center gap-1.5 text-xs text-text-secondary cursor-pointer">
                <input
                  type="checkbox"
                  checked={syncIncludeFunding}
                  onChange={(e) => setSyncIncludeFunding(e.target.checked)}
                  className="rounded border-border-strong"
                />
                <span>Sync Funding</span>
              </label>
            </div>

            <div className="col-span-2 flex flex-wrap items-center justify-end gap-2">
              {syncing ? (
                <button
                  type="button"
                  onClick={() => void handleCancelSync()}
                  data-testid="lab-cancel-sync-btn"
                  className="inline-flex items-center gap-1.5 rounded-md border border-semantic-red bg-semantic-red/15 px-3 py-1.5 text-xs font-semibold text-semantic-red hover:bg-semantic-red/25 transition-colors min-h-[36px]"
                >
                  <Square className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Cancel Sync</span>
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => void handleSyncDatasets(false)}
                    data-testid="lab-sync-selected-btn"
                    className="inline-flex items-center gap-1.5 rounded-md border border-border-strong bg-surface-elevated px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-surface-hover transition-colors whitespace-nowrap min-h-[36px]"
                  >
                    <RefreshCw className="h-3.5 w-3.5 text-accent-primary" aria-hidden="true" />
                    <span>Sync Selected ({draft.symbols.length})</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => void handleSyncDatasets(true)}
                    data-testid="lab-sync-all-perps-btn"
                    className="inline-flex items-center gap-1.5 rounded-md border border-accent-primary bg-accent-primary/15 px-3 py-1.5 text-xs font-semibold text-accent-primary hover:bg-accent-primary/25 transition-colors whitespace-nowrap min-h-[36px]"
                  >
                    <Globe className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Sync All Active Bybit Linear Perps</span>
                  </button>
                </>
              )}
            </div>
          </div>

          {syncing && (
            <div
              role="status"
              className="rounded border border-accent-primary/40 bg-accent-primary/10 px-3 py-2 text-xs font-mono text-text-primary flex flex-wrap items-center justify-between gap-2"
            >
              <span>
                {syncProgress?.stage === 'DISCOVERY'
                  ? 'Discovering active Bybit Linear USDT perpetual instruments...'
                  : syncProgress
                    ? `Syncing ${syncProgress.symbol} (${syncProgress.stage}) · ${syncProgress.completedSymbols}/${syncProgress.totalSymbols} symbols · ${syncProgress.fetchedBars} bars, ${syncProgress.fetchedFunding} funding`
                    : 'Syncing Bybit V5 public market data...'}
              </span>
              {syncProgress && syncProgress.totalSymbols > 0 && (
                <span>
                  {Math.round((syncProgress.completedSymbols / syncProgress.totalSymbols) * 100)}%
                </span>
              )}
            </div>
          )}
        </div>

        {/* Single CSV Import Drawer */}
        {importTab === 'single' && (
          <div className="rounded-md border border-border-strong bg-surface p-3 space-y-2.5">
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
              <div>
                <label htmlFor="csv-symbol" className="block text-[11px] text-text-muted mb-1">
                  Symbol (*USDT)
                </label>
                <input
                  id="csv-symbol"
                  data-testid="lab-csv-symbol"
                  type="text"
                  value={csvSymbol}
                  onChange={(e) => setCsvSymbol(e.target.value.toUpperCase())}
                  placeholder="WIFUSDT or LUNA2USDT"
                  className="w-full rounded-md border border-border-strong bg-surface-elevated px-2.5 py-1.5 text-xs font-mono uppercase text-text-primary min-h-[36px]"
                />
              </div>

              <div>
                <label htmlFor="csv-tf" className="block text-[11px] text-text-muted mb-1">
                  Timeframe
                </label>
                <select
                  id="csv-tf"
                  data-testid="lab-csv-tf"
                  value={csvTimeframe}
                  onChange={(e) => setCsvTimeframe(e.target.value as Timeframe)}
                  className="w-full rounded-md border border-border-strong bg-surface-elevated px-2.5 py-1.5 text-xs text-text-primary min-h-[36px]"
                >
                  {TIMEFRAMES.map((tf) => (
                    <option key={tf} value={tf}>
                      {tf}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label htmlFor="csv-status" className="block text-[11px] text-text-muted mb-1">
                  Symbol Status
                </label>
                <select
                  id="csv-status"
                  value={csvStatus}
                  onChange={(e) => setCsvStatus(e.target.value as LabSymbolStatus)}
                  className="w-full rounded-md border border-border-strong bg-surface-elevated px-2.5 py-1.5 text-xs text-text-primary min-h-[36px]"
                >
                  <option value="IMPORTED">IMPORTED</option>
                  <option value="DELISTED">DELISTED (Closed Pair)</option>
                  <option value="ACTIVE">ACTIVE</option>
                </select>
              </div>

              <div>
                <label htmlFor="csv-listing" className="block text-[11px] text-text-muted mb-1">
                  Listing Date (Optional)
                </label>
                <input
                  id="csv-listing"
                  type="date"
                  value={csvListingDate}
                  onChange={(e) => setCsvListingDate(e.target.value)}
                  className="w-full rounded-md border border-border-strong bg-surface-elevated px-2 py-1.5 text-xs font-mono text-text-primary min-h-[36px]"
                />
              </div>

              <div className="flex items-end">
                <button
                  type="button"
                  disabled={csvImporting || !csvText.trim()}
                  onClick={() => void handleImportCsv()}
                  data-testid="lab-csv-submit-btn"
                  className="w-full rounded-md bg-accent-primary px-3 py-1.5 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover disabled:opacity-50 transition-colors min-h-[36px]"
                >
                  {csvImporting ? 'Importing...' : 'Import CSV'}
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-2.5">
              <div>
                <label htmlFor="csv-ohlcv-text" className="block text-[11px] text-text-muted mb-1">
                  OHLCV CSV (header: open_time,open,high,low,close,volume[,quote_volume,funding_rate])
                </label>
                <textarea
                  id="csv-ohlcv-text"
                  data-testid="lab-csv-textarea"
                  rows={4}
                  value={csvText}
                  onChange={(e) => setCsvText(e.target.value)}
                  placeholder="open_time,open,high,low,close,volume,quote_volume,funding_rate&#10;2024-01-01T00:00:00Z,42000,43000,41500,42800,1200,51360000,0.0001"
                  className="w-full rounded-md border border-border-strong bg-surface-elevated p-2 font-mono text-[11px] text-text-primary"
                />
              </div>
              <div>
                <label htmlFor="csv-funding-text" className="block text-[11px] text-text-muted mb-1">
                  Optional Separate Funding CSV (header: funding_time,funding_rate)
                </label>
                <textarea
                  id="csv-funding-text"
                  rows={4}
                  value={fundingCsvText}
                  onChange={(e) => setFundingCsvText(e.target.value)}
                  placeholder="funding_time,funding_rate&#10;2024-01-01T00:00:00Z,0.0001"
                  className="w-full rounded-md border border-border-strong bg-surface-elevated p-2 font-mono text-[11px] text-text-primary"
                />
              </div>
            </div>
          </div>
        )}

        {/* Multi-File Bulk Historical Import Drawer (Survivorship-Free / Delisted Support) */}
        {importTab === 'bulk' && (
          <div className="rounded-md border border-border-strong bg-surface p-3 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <p className="text-xs text-text-secondary">
                Select multiple <span className="font-mono">.csv</span> files (e.g.{' '}
                <span className="font-mono">LUNA2USDT_1D.csv</span>,{' '}
                <span className="font-mono">LUNA2USDT_funding.csv</span>). Symbols are inferred from filenames and paired automatically.
              </p>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <select
                  aria-label="Bulk import default timeframe"
                  value={bulkTimeframe}
                  onChange={(e) => setBulkTimeframe(e.target.value as Timeframe)}
                  className="rounded-md border border-border-strong bg-surface-elevated px-2.5 py-1.5 text-xs text-text-primary min-h-[34px]"
                >
                  {TIMEFRAMES.map((tf) => (
                    <option key={tf} value={tf}>
                      {tf}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="Bulk import default status"
                  value={bulkStatus}
                  onChange={(e) => setBulkStatus(e.target.value as LabSymbolStatus)}
                  className="rounded-md border border-border-strong bg-surface-elevated px-2.5 py-1.5 text-xs text-text-primary min-h-[34px]"
                >
                  <option value="DELISTED">Tag as DELISTED</option>
                  <option value="IMPORTED">Tag as IMPORTED</option>
                  <option value="ACTIVE">Tag as ACTIVE</option>
                </select>
                <input
                  ref={bulkFileInputRef}
                  type="file"
                  accept=".csv,text/csv"
                  multiple
                  onChange={(e) => void handleBulkFilesSelected(e)}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => bulkFileInputRef.current?.click()}
                  className="inline-flex items-center gap-1 rounded-md border border-border-strong bg-surface-elevated px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-surface-hover min-h-[34px]"
                >
                  <FolderUp className="h-3.5 w-3.5 text-accent-primary" aria-hidden="true" />
                  <span>Select CSV Files</span>
                </button>
                <button
                  type="button"
                  disabled={bulkImporting || bulkFiles.length === 0}
                  onClick={() => void handleRunBulkImport()}
                  className="rounded-md bg-accent-primary px-3 py-1.5 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover disabled:opacity-50 min-h-[34px]"
                >
                  {bulkImporting ? 'Importing...' : `Import ${bulkFiles.length} File(s)`}
                </button>
              </div>
            </div>

            {bulkFiles.length > 0 && (
              <div className="flex flex-wrap gap-1.5 text-[11px] font-mono text-text-secondary">
                {bulkFiles.slice(0, 16).map((f) => (
                  <span
                    key={f.filename}
                    className="rounded border border-border-subtle bg-surface-elevated px-2 py-0.5"
                  >
                    {f.filename}
                    {f.fundingCsvText ? ' (+funding)' : ''}
                  </span>
                ))}
                {bulkFiles.length > 16 && <span>+{bulkFiles.length - 16} more</span>}
              </div>
            )}
          </div>
        )}

        {/* Searchable Dataset Coverage Table */}
        {coverage.length > 0 && (
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="relative w-full max-w-xs">
                <Search
                  className="h-3.5 w-3.5 text-text-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                  aria-hidden="true"
                />
                <input
                  type="text"
                  value={coverageSearch}
                  onChange={(e) => setCoverageSearch(e.target.value)}
                  placeholder={`Search ${coverage.length} cached datasets...`}
                  aria-label="Search cached datasets"
                  className="w-full rounded-md border border-border-strong bg-surface pl-8 pr-2.5 py-1 text-xs font-mono text-text-primary placeholder:text-text-muted min-h-[32px]"
                />
              </div>
              {filteredCoverage.length > 20 && (
                <button
                  type="button"
                  onClick={() => setShowAllCoverage((v) => !v)}
                  className="text-xs font-medium text-accent-primary hover:underline whitespace-nowrap"
                >
                  {showAllCoverage ? 'Show top 20' : `Show all ${filteredCoverage.length}`}
                </button>
              )}
            </div>

            <div className="overflow-x-auto max-h-60 overflow-y-auto rounded-md border border-border-subtle">
              <table className="w-full text-left border-collapse text-xs">
                <thead className="sticky top-0 bg-surface">
                  <tr className="border-b border-border-subtle text-[11px] text-text-muted">
                    <th className="py-1.5 px-2.5 font-medium">Symbol</th>
                    <th className="py-1.5 px-2 font-medium">TF</th>
                    <th className="py-1.5 px-2 font-medium">Status</th>
                    <th className="py-1.5 px-2 font-medium text-right">Bars</th>
                    <th className="py-1.5 px-2 font-medium">Range (UTC)</th>
                    <th className="py-1.5 px-2 font-medium text-right">Funding Pts</th>
                    <th className="py-1.5 px-2.5 font-medium text-right">Listing Date</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-subtle/50 font-mono tabular-nums">
                  {visibleCoverage.map((row) => (
                    <tr key={`${row.symbol}-${row.timeframe}`} className="hover:bg-surface-hover/40">
                      <td className="py-1.5 px-2.5 font-semibold text-text-primary">{row.symbol}</td>
                      <td className="py-1.5 px-2 text-text-secondary">{row.timeframe}</td>
                      <td className="py-1.5 px-2">
                        <span
                          className={`text-[10px] font-semibold ${
                            row.status === 'DELISTED'
                              ? 'text-semantic-amber'
                              : row.status === 'IMPORTED'
                                ? 'text-accent-primary'
                                : 'text-semantic-green'
                          }`}
                        >
                          {row.status ?? 'ACTIVE'}
                        </span>
                      </td>
                      <td className="py-1.5 px-2 text-right text-text-primary">
                        {row.barCount.toLocaleString()}
                      </td>
                      <td className="py-1.5 px-2 text-text-muted">
                        {formatDateShort(row.minOpenTime)} → {formatDateShort(row.maxOpenTime)}
                      </td>
                      <td className="py-1.5 px-2 text-right text-text-secondary">
                        {row.fundingCount.toLocaleString()}
                      </td>
                      <td className="py-1.5 px-2.5 text-right text-text-muted">
                        {formatDateShort(row.listingTime ?? null)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>

      {/* ==================================================================== */}
      {/* RUN HISTORY & DETAIL REPORT                                          */}
      {/* ==================================================================== */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        {/* Saved Lab Runs List */}
        <section
          aria-label="Strategy Lab Run History"
          className="xl:col-span-4 rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-3"
        >
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-text-primary">
              Lab Runs ({runs.length})
            </h3>
            {compareIds.length >= 2 && (
              <button
                type="button"
                onClick={() => setCompareIds([])}
                className="text-[11px] text-accent-primary hover:underline"
              >
                Clear Compare ({compareIds.length})
              </button>
            )}
          </div>

          {runs.length === 0 ? (
            <p className="text-xs text-text-muted py-6 text-center">
              No Strategy Lab runs yet. Sync or import data and click Run Lab Backtest above.
            </p>
          ) : (
            <div className="space-y-2 max-h-[540px] overflow-y-auto pr-1">
              {runs.map((run) => {
                const isSelected = run.id === selectedRunId;
                const isCompared = compareIds.includes(run.id);
                return (
                  <div
                    key={run.id}
                    className={`rounded-md border p-2.5 transition-colors cursor-pointer ${
                      isSelected
                        ? 'border-accent-primary bg-accent-primary/10'
                        : 'border-border-subtle bg-surface hover:border-border-strong'
                    }`}
                    onClick={() => {
                      setSelectedRunId(run.id);
                      setTradesPage(1);
                    }}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-text-primary truncate">
                          {run.name}
                        </div>
                        <div className="text-[11px] font-mono text-text-muted mt-0.5">
                          {run.timeframe} · {run.config.symbols.length} sym · {run.status}
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        {run.status === 'COMPLETED' && (
                          <button
                            type="button"
                            title="Compare run"
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleCompare(run.id);
                            }}
                            className={`rounded border px-1.5 py-0.5 text-[10px] font-mono ${
                              isCompared
                                ? 'border-accent-primary bg-accent-primary/20 text-accent-primary'
                                : 'border-border-subtle text-text-muted hover:text-text-primary'
                            }`}
                          >
                            {isCompared ? 'CMP' : '+Cmp'}
                          </button>
                        )}
                        <button
                          type="button"
                          aria-label={`Delete run ${run.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleDeleteRun(run.id);
                          }}
                          className="rounded p-1 text-text-muted hover:text-semantic-red"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    </div>

                    {run.metrics && (
                      <div className="grid grid-cols-3 gap-1.5 mt-2 pt-1.5 border-t border-border-subtle/50 font-mono text-[11px] tabular-nums">
                        <span
                          className={
                            run.metrics.retPct >= 0 ? 'text-semantic-green font-semibold' : 'text-semantic-red font-semibold'
                          }
                        >
                          {formatPct(run.metrics.retPct)}
                        </span>
                        <span className="text-text-secondary text-center">
                          SR {run.metrics.sharpe.toFixed(2)}
                        </span>
                        <span className="text-semantic-red text-right">
                          -{run.metrics.maxDdPct.toFixed(1)}%
                        </span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Selected Run Detail + Equity Curve + Actions */}
        <section
          aria-label="Strategy Lab Run Details"
          className="xl:col-span-8 rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-4"
        >
          {!selectedDetail ? (
            <div className="py-12 text-center text-xs text-text-muted">
              Select a completed Strategy Lab run on the left to inspect its equity curve, UTA collateral stats, parity notes, trades, and 1:1 Deploy action.
            </div>
          ) : (
            <>
              {/* Detail Header & Promote/Deploy Actions */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-text-primary">{selectedDetail.name}</h3>
                  <div className="text-[11px] font-mono text-text-muted">
                    {selectedDetail.id} · {selectedDetail.sourceType} · {selectedDetail.timeframe} ·{' '}
                    {selectedDetail.config.symbols.length} symbol(s)
                    {selectedDetail.deployedAccountId && (
                      <span className="text-semantic-green ml-2">
                        · Deployed to {selectedDetail.deployedAccountId}
                      </span>
                    )}
                  </div>
                </div>

                {selectedDetail.status === 'COMPLETED' && (
                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      disabled={savingToLib}
                      onClick={() => void handleSaveToLibrary()}
                      className="inline-flex items-center gap-1 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-medium text-text-primary hover:bg-surface-hover transition-colors min-h-[34px]"
                    >
                      <BookmarkPlus className="h-3.5 w-3.5 text-accent-primary" aria-hidden="true" />
                      <span>{savingToLib ? 'Saving...' : 'Save to Library'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setDeployError(null);
                        setDeployModalOpen(true);
                      }}
                      data-testid="lab-deploy-btn"
                      className="inline-flex items-center gap-1 rounded-md bg-accent-primary px-3 py-1.5 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover transition-colors min-h-[34px]"
                    >
                      <Rocket className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Deploy to Account</span>
                    </button>

                    <a
                      href={`/api/lab/runs/${encodeURIComponent(selectedDetail.id)}/export-spec`}
                      className="inline-flex items-center gap-1 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-medium text-text-secondary hover:text-text-primary min-h-[34px]"
                    >
                      <Download className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Spec</span>
                    </a>

                    <a
                      href={`/api/lab/runs/${encodeURIComponent(selectedDetail.id)}/export-trades.csv`}
                      className="inline-flex items-center gap-1 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-medium text-text-secondary hover:text-text-primary min-h-[34px]"
                    >
                      <FileSpreadsheet className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>CSV</span>
                    </a>
                  </div>
                )}
              </div>

              {selectedDetail.errorText && (
                <div role="alert" className="rounded border border-semantic-red/40 bg-semantic-red-muted/20 px-3 py-2 text-xs text-semantic-red">
                  {selectedDetail.errorText}
                </div>
              )}

              {metrics && (
                <>
                  {/* KPI Grid */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                    <div className="rounded-md border border-border-subtle bg-surface p-2.5">
                      <span className="block text-[11px] text-text-muted">Total Return / CAGR</span>
                      <span
                        className={`block font-mono text-sm font-semibold tabular-nums mt-0.5 ${
                          metrics.retPct >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                        }`}
                      >
                        {formatPct(metrics.retPct)} ({formatPct(metrics.cagrPct)}/yr)
                      </span>
                      <span className="block font-mono text-[10px] text-text-muted">
                        Final {formatUsdt(metrics.finalEquity)}
                      </span>
                    </div>

                    <div className="rounded-md border border-border-subtle bg-surface p-2.5">
                      <span className="block text-[11px] text-text-muted">Sharpe / Sortino / Calmar</span>
                      <span className="block font-mono text-sm font-semibold tabular-nums text-text-primary mt-0.5">
                        {metrics.sharpe.toFixed(2)} / {metrics.sortino.toFixed(2)}
                      </span>
                      <span className="block font-mono text-[10px] text-text-muted">
                        Calmar {metrics.calmar.toFixed(2)} · PF {formatPf(metrics.profitFactor)}
                      </span>
                    </div>

                    <div className="rounded-md border border-border-subtle bg-surface p-2.5">
                      <span className="block text-[11px] text-text-muted">Max DD / Worst Trade</span>
                      <span className="block font-mono text-sm font-semibold tabular-nums text-semantic-red mt-0.5">
                        -{metrics.maxDdPct.toFixed(2)}%
                      </span>
                      <span className="block font-mono text-[10px] text-text-muted">
                        Worst {metrics.worstTradePct.toFixed(2)}% · IsoLiq {metrics.isoLiqCount}
                      </span>
                    </div>

                    <div className="rounded-md border border-border-subtle bg-surface p-2.5">
                      <span className="block text-[11px] text-text-muted">Trades / Fees / Funding</span>
                      <span className="block font-mono text-sm font-semibold tabular-nums text-text-primary mt-0.5">
                        {metrics.trades} ({metrics.winRate.toFixed(1)}% win)
                      </span>
                      <span className="block font-mono text-[10px] text-text-muted">
                        Fees {metrics.feesPaidPct.toFixed(2)}% · Fund {metrics.fundingPaidPct.toFixed(2)}%
                      </span>
                    </div>
                  </div>

                  {/* UTA Spot Collateral Overlay Telemetry */}
                  {metrics.spotBtcQtyFinal !== undefined && (
                    <div className="rounded-md border border-accent-primary/30 bg-surface p-3 grid grid-cols-2 sm:grid-cols-5 gap-2.5 font-mono text-xs tabular-nums">
                      <div>
                        <span className="block font-sans text-[10px] text-text-muted">Final Spot BTC</span>
                        <span className="font-semibold text-text-primary">
                          {metrics.spotBtcQtyFinal.toFixed(4)} BTC
                        </span>
                      </div>
                      <div>
                        <span className="block font-sans text-[10px] text-text-muted">Rebalances</span>
                        <span className="text-text-primary">{metrics.spotCollateralRebalances ?? 0}</span>
                      </div>
                      <div>
                        <span className="block font-sans text-[10px] text-text-muted">USDT Borrow Interest</span>
                        <span className="text-semantic-amber">
                          {formatUsdt(metrics.usdtBorrowInterestUsdt ?? 0)}
                        </span>
                      </div>
                      <div>
                        <span className="block font-sans text-[10px] text-text-muted">BTC Haircut</span>
                        <span className="text-text-primary">
                          {(metrics.effectiveBtcHaircutPct ?? 5).toFixed(1)}%
                        </span>
                      </div>
                      <div>
                        <span className="block font-sans text-[10px] text-text-muted">Min Eff. Collateral Ratio</span>
                        <span className="text-text-primary">
                          {metrics.minEffectiveCollateralRatio !== null &&
                          metrics.minEffectiveCollateralRatio !== undefined
                            ? `${(metrics.minEffectiveCollateralRatio * 100).toFixed(1)}%`
                            : '—'}
                        </span>
                      </div>
                    </div>
                  )}

                  {/* Parity & Mechanics Notes */}
                  {metrics.parityNotes && metrics.parityNotes.length > 0 && (
                    <div className="rounded-md border border-border-subtle bg-surface px-3 py-2 space-y-1">
                      <div className="flex items-center gap-1.5 text-[11px] font-semibold text-text-secondary">
                        <AlertTriangle className="h-3.5 w-3.5 text-semantic-amber shrink-0" aria-hidden="true" />
                        <span>Execution Parity Notes</span>
                      </div>
                      <ul className="list-disc pl-4 space-y-0.5 text-[11px] text-text-muted">
                        {metrics.parityNotes.map((note, idx) => (
                          <li key={idx}>{note}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {/* Equity Curve */}
                  <div
                    ref={chartContainerRef}
                    data-testid="lab-equity-chart"
                    className="w-full h-[220px] rounded-md border border-border-subtle overflow-hidden"
                  />

                  {/* Run Comparison Table */}
                  {compareDetails.length >= 2 && (
                    <div className="rounded-md border border-border-subtle bg-surface p-3 space-y-2">
                      <div className="text-xs font-semibold text-text-primary">
                        Side-by-Side Run Comparison
                      </div>
                      <div className="overflow-x-auto">
                        <table className="w-full text-left border-collapse text-xs font-mono tabular-nums">
                          <thead>
                            <tr className="border-b border-border-subtle text-[11px] font-sans text-text-muted">
                              <th className="py-1.5 pr-2">Run</th>
                              <th className="py-1.5 px-2 text-right">Return</th>
                              <th className="py-1.5 px-2 text-right">CAGR</th>
                              <th className="py-1.5 px-2 text-right">Sharpe</th>
                              <th className="py-1.5 px-2 text-right">Max DD</th>
                              <th className="py-1.5 pl-2 text-right">Trades</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-border-subtle/50">
                            {compareDetails.map((c) => (
                              <tr key={c.id}>
                                <td className="py-1.5 pr-2 font-sans text-text-primary">{c.name}</td>
                                <td className="py-1.5 px-2 text-right">
                                  {c.metrics ? formatPct(c.metrics.retPct) : '—'}
                                </td>
                                <td className="py-1.5 px-2 text-right">
                                  {c.metrics ? formatPct(c.metrics.cagrPct) : '—'}
                                </td>
                                <td className="py-1.5 px-2 text-right">
                                  {c.metrics ? c.metrics.sharpe.toFixed(2) : '—'}
                                </td>
                                <td className="py-1.5 px-2 text-right text-semantic-red">
                                  {c.metrics ? `-${c.metrics.maxDdPct.toFixed(2)}%` : '—'}
                                </td>
                                <td className="py-1.5 pl-2 text-right">{c.metrics?.trades ?? 0}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  {/* Paginated Trades Ledger */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold text-text-primary">
                        Simulated Trades ({selectedDetail.totalTradesCount})
                      </span>
                      <div className="flex items-center gap-2 font-mono text-[11px]">
                        <button
                          type="button"
                          disabled={tradesPage <= 1}
                          onClick={() => setTradesPage((p) => Math.max(1, p - 1))}
                          className="rounded border border-border-strong px-2 py-0.5 disabled:opacity-40"
                        >
                          Prev
                        </button>
                        <span className="text-text-muted">
                          Page {tradesPage} / {totalPages}
                        </span>
                        <button
                          type="button"
                          disabled={tradesPage >= totalPages}
                          onClick={() => setTradesPage((p) => Math.min(totalPages, p + 1))}
                          className="rounded border border-border-strong px-2 py-0.5 disabled:opacity-40"
                        >
                          Next
                        </button>
                      </div>
                    </div>

                    {selectedDetail.trades.length === 0 ? (
                      <p className="text-xs text-text-muted py-4 text-center">
                        No closed trades in this simulation window.
                      </p>
                    ) : (
                      <div className="overflow-x-auto rounded-md border border-border-subtle">
                        <table className="w-full text-left border-collapse text-xs">
                          <thead className="bg-surface">
                            <tr className="border-b border-border-subtle text-[11px] text-text-muted">
                              <th className="py-1.5 px-2">Symbol</th>
                              <th className="py-1.5 px-2">Side</th>
                              <th className="py-1.5 px-2">Entry → Exit (UTC)</th>
                              <th className="py-1.5 px-2">Reason</th>
                              <th className="py-1.5 px-2 text-right">R</th>
                              <th className="py-1.5 px-2 text-right">Net PnL</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-border-subtle/50 font-mono tabular-nums">
                            {selectedDetail.trades.map((t) => (
                              <tr key={t.id} className="hover:bg-surface-hover/40">
                                <td className="py-1.5 px-2 font-semibold text-text-primary">
                                  {t.symbol}
                                </td>
                                <td
                                  className={`py-1.5 px-2 font-semibold ${
                                    t.side === 'LONG' ? 'text-semantic-green' : 'text-semantic-red'
                                  }`}
                                >
                                  {t.side}
                                </td>
                                <td className="py-1.5 px-2 text-[11px] text-text-muted">
                                  {formatDateTimeShort(t.entryTime)} → {formatDateTimeShort(t.exitTime)}
                                </td>
                                <td className="py-1.5 px-2 text-[11px] text-text-secondary">
                                  {t.exitReason}
                                </td>
                                <td
                                  className={`py-1.5 px-2 text-right ${
                                    t.rMultiple >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                                  }`}
                                >
                                  {t.rMultiple >= 0 ? '+' : ''}
                                  {t.rMultiple.toFixed(2)}R
                                </td>
                                <td
                                  className={`py-1.5 px-2 text-right font-semibold ${
                                    t.netPnl >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                                  }`}
                                >
                                  {formatUsdt(t.netPnl, true)}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                </>
              )}
            </>
          )}
        </section>
      </div>

      {/* Deploy to Account Confirmation Modal */}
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
