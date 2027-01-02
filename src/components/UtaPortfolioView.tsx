import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FlaskConical,
  History,
  KeyRound,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Trash2,
  Wallet,
} from 'lucide-react';
import {
  buildPortableUtaPortfolioExport,
  formatUtaExportFilename,
  PROTECTED_LIVE_RUN_ID,
  type UtaFlattenResult,
  type UtaLabDataSourceMode,
  type UtaLabRunDetail,
  type UtaPortfolioMode,
  type UtaPortfolioStateResponse,
  type UtaSleeveId,
} from '../../shared/schemas/utaPortfolioSpec';
import type { CustomStrategySummary } from '../../shared/schemas/strategySpec';
import type { AuthStatus } from '../../shared/schemas/trading';
import type { MutationResult } from '../hooks/useTradingSocket';
import {
  evaluateUtaPortfolioHealth,
  formatRelativeAge,
  type BotHealthActionId,
  type BotHealthLevel,
} from '../utils/botHealth';
import { escapeCsvCell as escapeCsvCellClient } from '../utils/csvExport';
import { formatDailyRebalanceWindow, formatUtcAndEtTime } from '../utils/format';
import { BotHealthBanner } from './BotHealthBanner';
import { UtaActionHistoryPanel } from './UtaActionHistoryPanel';
import {
  WorkspaceTabBar,
  type UnifiedStrategyTabId,
  type WorkspaceTabItem,
} from './WorkspaceTabBar';

type LegacyUtaSubTab = UnifiedStrategyTabId | 'sleeves' | 'history' | 'safety';
type UtaDraftSection = 'sleeves' | 'config' | 'subaccount';

function normalizeInitialSubTab(tab?: LegacyUtaSubTab): UnifiedStrategyTabId {
  switch (tab) {
    case 'history':
    case 'activity':
      return 'activity';
    case 'safety':
    case 'setup':
      return 'setup';
    case 'lab':
      return 'lab';
    case 'sleeves':
    case 'monitor':
    default:
      return 'monitor';
  }
}

interface UtaPortfolioViewProps {
  onAuthorizedRequest: <T>(
    url: string,
    method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    body?: Record<string, unknown>
  ) => Promise<MutationResult<T>>;
  onAuthorizedGet?: <T>(url: string) => Promise<MutationResult<T>>;
  authStatus?: AuthStatus | null;
  onOpenAuth?: () => void;
  initialSubTab?: LegacyUtaSubTab;
  onHealthChange?: (level: BotHealthLevel) => void;
  customStrategies?: readonly CustomStrategySummary[];
  onSwitchToSingleStrategy?: () => void;
  liveUtaState?: UtaPortfolioStateResponse | null;
  utaActionSeq?: number;
}

const SLEEVE_ORDER: UtaSleeveId[] = [
  'TREND_L',
  'FLSH_R2',
  'FLSH_Z25',
  'IDLS_V3',
  'PFADE',
  'XS_14D',
  'SPOT_BTC',
];

function handleFiniteNumberChange(
  e: React.ChangeEvent<HTMLInputElement>,
  setter: (value: number) => void
): void {
  const next = e.target.valueAsNumber;
  if (Number.isFinite(next)) {
    setter(next);
  }
}

const LabMetricCard: React.FC<{
  label: string;
  value: string;
  subText: string;
  subClassName?: string;
}> = ({ label, value, subText, subClassName = 'text-text-secondary' }) => (
  <div className="rounded-lg border border-border-subtle bg-surface-elevated p-3.5">
    <div className="text-[11px] text-text-muted">{label}</div>
    <div className="mt-1 font-mono text-base font-semibold tabular-nums text-text-primary">
      {value}
    </div>
    <div className={`text-[11px] font-mono tabular-nums ${subClassName}`}>{subText}</div>
  </div>
);

function formatUsd(value: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  const abs = Math.abs(safe);
  if (abs < 0.005) return '$0.00';
  const sign = safe < 0 ? '-' : '';
  if (abs >= 1_000_000) {
    return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  }
  return `${sign}$${abs.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatFeeUsd(feesUsdt: number): string {
  const abs = Math.abs(Number.isFinite(feesUsdt) ? feesUsdt : 0);
  if (abs < 0.005) return '$0.00';
  return `-${formatUsd(abs)}`;
}

function formatSignedPct(value: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  const sign = safe > 0 ? '+' : '';
  return `${sign}${safe.toFixed(1)}%`;
}

function deriveRunSymbolCount(run: UtaLabRunDetail): number | null {
  if (run.dataSourceNote) {
    const match = run.dataSourceNote.match(/\b(\d+)\s+(?:real\s+Bybit\s+V5\s+)?symbols?\b/i);
    if (match) {
      const n = Number.parseInt(match[1], 10);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  if (run.trades.length > 0) {
    const distinct = new Set(run.trades.map((t) => t.symbol).filter(Boolean));
    if (distinct.size > 0) return distinct.size;
  }
  return null;
}


function getSleeveSummaryText(sleeveId: UtaSleeveId): string {
  switch (sleeveId) {
    case 'TREND_L':
      return 'Top-5 qv_med20 (>= $10M, age >= 120), max 2 slots. BTC > EMA(100) rising, cl > DH(34), prem_avg6 <= 0%. 4u pyramid (0.2/0.5/1.2/18%), 28x/22x local lev, 12% iso cap, SL clip(3x ATR20, 1-25%), Exit ST(20, 3.4) < 0 or prem_avg6 >= +12bp & cl < EMA(20).';
    case 'FLSH_R2':
      return 'Top-10 (>= $10M, age >= 120), max 3 slots. any(prem_low <= -0.15%, 3), cl > op, close pos >= 0.55, cl > EMA(20), BTC > EMA(200). 4u pyramid (1.5/2.2/3.0/3.8%), 10x/8x CROSS. Exit ST(20, 3.4) < 0 or prem_avg6 >= +0.10%.';
    case 'FLSH_Z25':
      return 'Same filters as FLSH_R2 with any(prem_z540 <= -2.5, 3). 4u pyramid (3.0/4.4/6.0/7.6%), 18x/14x CROSS. Exit ST(20, 3.4) < 0 or (prem_z540 >= +2.0 & cl < EMA(20)).';
    case 'IDLS_V3':
      return '00:00 UTC pure crypto (>= $10M/d, age >= 5d, spread <= 10bp, excl BTC), max 10 slots x 10%. Top-10 24h losers, BTC 24h >= 0%, EMA20 < EMA50, cl < EMA20, fund >= -0.25%/d. CROSS, SL +20%, TP -35%, 21d hold, fund exit < -0.50%/d & 1h bleed <= -2.0%.';
    case 'PFADE':
      return '00:00 UTC pure crypto (>= $5M/d, age >= 5d, excl BTC), max 10 slots x 10%. hi_7d/prev_lo_7d - 1 >= +80%, ret_1d < -5%, cl <= 0.85*hi_7d, BTC >= 0%, fund >= -0.25%/d. CROSS, SL +25%, TP -40%, 21d hold, fund exit < -0.50%/d & 1h bleed <= -2.0%.';
    case 'XS_14D':
      return '7d med qv >= $10M/d, age >= 30d, rebalance every 3 UTC days. Rank ret_14d / max(std_14d, 0.01). Long Top-5 (50%) + Short Bottom-5 (50%, excl BTC, skip fund < -0.40%/d). CROSS, no per-coin SL.';
    case 'SPOT_BTC':
      return 'Hold Spot BTCUSDT as UTA collateral (0% perp funding), daily 00:00 UTC target weight rebalance, no per-coin SL.';
  }
}

export const UtaPortfolioView: React.FC<UtaPortfolioViewProps> = ({
  onAuthorizedRequest,
  onAuthorizedGet,
  authStatus,
  onOpenAuth,
  initialSubTab = 'monitor',
  onHealthChange,
  liveUtaState,
  utaActionSeq = 0,
}) => {
  const [subTab, setSubTab] = useState<UnifiedStrategyTabId>(() =>
    normalizeInitialSubTab(initialSubTab)
  );
  const [historyRefreshSignal, setHistoryRefreshSignal] = useState(0);
  const [state, setState] = useState<UtaPortfolioStateResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshingState, setRefreshingState] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsAuth, setNeedsAuth] = useState(false);
  const [statusNotice, setStatusNotice] = useState<{
    type: 'ok' | 'error';
    text: string;
  } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busyHealthAction, setBusyHealthAction] = useState<BotHealthActionId | null>(null);

  useEffect(() => {
    setSubTab(normalizeInitialSubTab(initialSubTab));
  }, [initialSubTab]);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  // Unified Setup & Safety Draft State (SINGLE home for all live settings)
  const [draftToggles, setDraftToggles] = useState<Record<UtaSleeveId, boolean>>({
    TREND_L: true,
    FLSH_R2: true,
    FLSH_Z25: true,
    IDLS_V3: true,
    PFADE: true,
    XS_14D: true,
    SPOT_BTC: true,
  });
  const [draftWeightInputs, setDraftWeightInputs] = useState<Record<UtaSleeveId, string>>({
    TREND_L: '0.85',
    FLSH_R2: '0.15',
    FLSH_Z25: '0.15',
    IDLS_V3: '0.95',
    PFADE: '0.35',
    XS_14D: '0.35',
    SPOT_BTC: '0.5',
  });
  const [targetMode, setTargetMode] = useState<UtaPortfolioMode>('BACKTEST_ONLY');
  const [targetEnabled, setTargetEnabled] = useState(false);
  const [liveConfirmInput, setLiveConfirmInput] = useState('');
  const [liveRebalFeeBps, setLiveRebalFeeBps] = useState(10);
  const [liveBorrowAprPct, setLiveBorrowAprPct] = useState(12);
  const [probeMmrBuffer, setProbeMmrBuffer] = useState(1.2);
  const [shortCapEnabled, setShortCapEnabled] = useState(true);
  const [shortCapEquityThreshold, setShortCapEquityThreshold] = useState(5_000_000);
  const [shortCapMaxPerSlot, setShortCapMaxPerSlot] = useState(350_000);
  const [savingConfig, setSavingConfig] = useState(false);
  const [copiedSpec, setCopiedSpec] = useState(false);
  const [expandedSleeveId, setExpandedSleeveId] = useState<UtaSleeveId | null>(null);
  const [showAllSafetyWarnings, setShowAllSafetyWarnings] = useState(false);

  // Dedicated Subaccount binding state
  const [subaccountId, setSubaccountId] = useState('');
  const [subaccountLabel, setSubaccountLabel] = useState('');
  const [bybitUid, setBybitUid] = useState('');
  const [linkedAccountId, setLinkedAccountId] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [apiSecret, setApiSecret] = useState('');
  const [bindingSubaccount, setBindingSubaccount] = useState(false);

  // Utility & danger zone state
  const [evaluatingPaper, setEvaluatingPaper] = useState(false);
  const [runningLiveCycle, setRunningLiveCycle] = useState(false);
  const [fetchingPrem, setFetchingPrem] = useState(false);
  const [flattening, setFlattening] = useState(false);
  const [flattenIncludeSpotBtc, setFlattenIncludeSpotBtc] = useState(false);
  const [flattenConfirmOpen, setFlattenConfirmOpen] = useState(false);

  // Decoupled Lab-only runner state (NEVER marks live Setup & Safety dirty!)
  const [labDataSourceMode, setLabDataSourceMode] = useState<UtaLabDataSourceMode>('BYBIT_REAL');
  const [labInitialEquity, setLabInitialEquity] = useState(2000);
  const [labDays, setLabDays] = useState(180);
  const [labRebalFeeBps, setLabRebalFeeBps] = useState(10);
  const [labBorrowAprPct, setLabBorrowAprPct] = useState(12);
  const [labRunning, setLabRunning] = useState(false);
  const [selectedRun, setSelectedRun] = useState<UtaLabRunDetail | null>(null);

  const hasLoadedInitialRunRef = useRef(false);
  const hasSeededLabDefaultsRef = useRef(false);
  const stateSeqRef = useRef(0);
  const stateAbortRef = useRef<AbortController | null>(null);
  const runSeqRef = useRef(0);
  const runAbortRef = useRef<AbortController | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const dirtySectionsRef = useRef<Record<UtaDraftSection, boolean>>({
    sleeves: false,
    config: false,
    subaccount: false,
  });

  useEffect(() => {
    return () => {
      stateAbortRef.current?.abort();
      runAbortRef.current?.abort();
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!flattenConfirmOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !flattening) {
        setFlattenConfirmOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [flattenConfirmOpen, flattening]);

  const authorizedGetJson = useCallback(
    async <T,>(
      url: string,
      signal: AbortSignal
    ): Promise<{ ok: boolean; data?: T; error?: string; needsAuth?: boolean; aborted?: boolean }> => {
      if (onAuthorizedGet) {
        const res = await onAuthorizedGet<T>(url);
        if (signal.aborted) return { ok: false, aborted: true };
        return res;
      }
      try {
        const res = await fetch(url, { signal });
        if (res.status === 401) {
          return { ok: false, needsAuth: true, error: 'Authentication required' };
        }
        if (!res.ok) {
          return { ok: false, error: `HTTP ${res.status}` };
        }
        const data = (await res.json()) as T;
        return { ok: true, data };
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
          return { ok: false, aborted: true };
        }
        return { ok: false, error: err instanceof Error ? err.message : 'Request failed' };
      }
    },
    [onAuthorizedGet]
  );

  const syncDraftsFromState = useCallback(
    (data: UtaPortfolioStateResponse, forceSections?: UtaDraftSection[]) => {
      const shouldSync = (section: UtaDraftSection) =>
        Boolean(forceSections?.includes(section)) || !dirtySectionsRef.current[section];

      if (shouldSync('sleeves')) {
        const toggles = {} as Record<UtaSleeveId, boolean>;
        const weightInputs = {} as Record<UtaSleeveId, string>;
        for (const id of SLEEVE_ORDER) {
          toggles[id] = data.spec.sleeves[id].enabled;
          weightInputs[id] = String(data.spec.sleeves[id].weight);
        }
        setDraftToggles(toggles);
        setDraftWeightInputs(weightInputs);
        dirtySectionsRef.current.sleeves = false;
      }

      if (shouldSync('config')) {
        setTargetMode(data.spec.mode);
        setTargetEnabled(data.spec.enabled);
        setLiveRebalFeeBps(data.spec.rebalanceFeeBps);
        setLiveBorrowAprPct(data.spec.usdtBorrowAprPct);
        setProbeMmrBuffer(data.spec.sleeves.TREND_L.probeMmrBufferMult);
        setShortCapEnabled(data.spec.altcoinShortCapacityCap.enabled);
        setShortCapEquityThreshold(data.spec.altcoinShortCapacityCap.activateAboveEquityUsdt);
        setShortCapMaxPerSlot(data.spec.altcoinShortCapacityCap.maxNotionalPerSlotUsdt);
        dirtySectionsRef.current.config = false;
      }

      if (shouldSync('subaccount')) {
        if (data.spec.subaccount.dedicatedSubaccountId) {
          setSubaccountId(data.spec.subaccount.dedicatedSubaccountId);
          setSubaccountLabel(data.spec.subaccount.subaccountLabel);
          setBybitUid(data.spec.subaccount.bybitUid);
          setLinkedAccountId(data.spec.subaccount.linkedApexAccountId ?? '');
        } else {
          setSubaccountId('');
          setSubaccountLabel('');
          setBybitUid('');
          setLinkedAccountId('');
        }
        dirtySectionsRef.current.subaccount = false;
      }

      // Seed decoupled Lab defaults once from initial server state
      if (!hasSeededLabDefaultsRef.current) {
        hasSeededLabDefaultsRef.current = true;
        setLabRebalFeeBps(data.spec.rebalanceFeeBps);
        setLabBorrowAprPct(data.spec.usdtBorrowAprPct);
      }
    },
    []
  );

  const fetchUtaState = useCallback(
    async (isManualRefresh = false) => {
      const seq = ++stateSeqRef.current;
      stateAbortRef.current?.abort();
      const controller = new AbortController();
      stateAbortRef.current = controller;
      if (isManualRefresh) setRefreshingState(true);

      try {
        setError(null);
        const res = await authorizedGetJson<UtaPortfolioStateResponse>(
          '/api/uta-portfolio/state',
          controller.signal
        );
        if (res.aborted || seq !== stateSeqRef.current) return;
        if (res.needsAuth) {
          hasLoadedInitialRunRef.current = false;
          setState(null);
          setSelectedRun(null);
          setNeedsAuth(true);
          return;
        }
        if (!res.ok || !res.data) {
          throw new Error(res.error ?? 'Unable to load UTA 7-Engine state');
        }
        setNeedsAuth(false);
        const data = res.data;
        setState(data);
        syncDraftsFromState(data);
        if (data.recentRuns.length > 0 && !hasLoadedInitialRunRef.current) {
          const latestRes = await authorizedGetJson<UtaLabRunDetail>(
            `/api/uta-portfolio/runs/${encodeURIComponent(data.recentRuns[0].id)}`,
            controller.signal
          );
          if (latestRes.aborted || seq !== stateSeqRef.current) return;
          if (latestRes.needsAuth) {
            hasLoadedInitialRunRef.current = false;
            setState(null);
            setSelectedRun(null);
            setNeedsAuth(true);
            return;
          }
          if (latestRes.ok && latestRes.data) {
            hasLoadedInitialRunRef.current = true;
            setSelectedRun(latestRes.data);
          }
        }
      } catch (err) {
        if (seq !== stateSeqRef.current) return;
        setError(err instanceof Error ? err.message : 'Unable to load UTA 7-Engine state');
      } finally {
        if (seq === stateSeqRef.current) {
          setLoading(false);
          setRefreshingState(false);
        }
      }
    },
    [authorizedGetJson, syncDraftsFromState, authStatus?.configured, authStatus?.authenticated]
  );

  useEffect(() => {
    void fetchUtaState();
  }, [fetchUtaState]);

  // Apply live WebSocket UTA state updates without clobbering dirty form drafts
  useEffect(() => {
    if (!liveUtaState || needsAuth) return;
    setState(liveUtaState);
    syncDraftsFromState(liveUtaState);
    setLoading(false);
    if (onHealthChange) {
      onHealthChange(evaluateUtaPortfolioHealth(liveUtaState, false).level);
    }
  }, [liveUtaState, needsAuth, syncDraftsFromState, onHealthChange]);

  // Trigger live refresh of UTA action history panel on uta:action WS events
  useEffect(() => {
    if (utaActionSeq > 0) {
      setHistoryRefreshSignal((n) => n + 1);
    }
  }, [utaActionSeq]);

  const draftGrossTarget = useMemo(() => {
    return SLEEVE_ORDER.reduce((sum, id) => {
      if (!draftToggles[id]) return sum;
      const raw = draftWeightInputs[id];
      const parsed = raw.trim() === '' ? 0 : parseFloat(raw);
      return sum + (Number.isFinite(parsed) ? parsed : 0);
    }, 0);
  }, [draftToggles, draftWeightInputs]);

  const unifiedConfigDirty = useMemo(() => {
    if (!state) return false;
    const spec = state.spec;
    const sleevesDirty = SLEEVE_ORDER.some((id) => {
      const raw = draftWeightInputs[id];
      if (raw.trim() === '') return true;
      const parsed = parseFloat(raw);
      return (
        draftToggles[id] !== spec.sleeves[id].enabled ||
        !Number.isFinite(parsed) ||
        Math.abs(parsed - spec.sleeves[id].weight) > 1e-6
      );
    });
    const configDirty =
      Math.abs(liveRebalFeeBps - spec.rebalanceFeeBps) > 1e-6 ||
      Math.abs(liveBorrowAprPct - spec.usdtBorrowAprPct) > 1e-6 ||
      Math.abs(probeMmrBuffer - spec.sleeves.TREND_L.probeMmrBufferMult) > 1e-6 ||
      shortCapEnabled !== spec.altcoinShortCapacityCap.enabled ||
      Math.abs(shortCapEquityThreshold - spec.altcoinShortCapacityCap.activateAboveEquityUsdt) >
        1e-6 ||
      Math.abs(shortCapMaxPerSlot - spec.altcoinShortCapacityCap.maxNotionalPerSlotUsdt) > 1e-6 ||
      targetMode !== spec.mode ||
      (targetMode !== 'BACKTEST_ONLY' && targetEnabled !== spec.enabled);
    return sleevesDirty || configDirty;
  }, [
    state,
    draftToggles,
    draftWeightInputs,
    liveRebalFeeBps,
    liveBorrowAprPct,
    probeMmrBuffer,
    shortCapEnabled,
    shortCapEquityThreshold,
    shortCapMaxPerSlot,
    targetMode,
    targetEnabled,
  ]);

  const health = useMemo(
    () => (state ? evaluateUtaPortfolioHealth(state, unifiedConfigDirty, nowMs) : null),
    [state, unifiedConfigDirty, nowMs]
  );

  useEffect(() => {
    if (health) {
      onHealthChange?.(health.level);
    }
  }, [health?.level, onHealthChange]);

  const handleDiscardConfig = () => {
    if (!state) return;
    syncDraftsFromState(state, ['sleeves', 'config']);
    setLiveConfirmInput('');
    setStatusNotice(null);
  };

  const handleSaveConfig = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const parsedWeights = {} as Record<UtaSleeveId, number>;
    for (const id of SLEEVE_ORDER) {
      const raw = draftWeightInputs[id].trim();
      const val = raw === '' ? Number.NaN : Number(raw);
      if (!Number.isFinite(val) || val < 0 || val > 3) {
        setStatusNotice({
          type: 'error',
          text: `Enter a valid weight between 0 and 3 for ${id} before saving.`,
        });
        return;
      }
      parsedWeights[id] = val;
    }

    const payload: Record<string, unknown> = {
      sleeveToggles: draftToggles,
      sleeveWeights: parsedWeights,
      rebalanceFeeBps: liveRebalFeeBps,
      usdtBorrowAprPct: liveBorrowAprPct,
      probeMmrBufferMult: probeMmrBuffer,
      altcoinShortCapacityCap: {
        enabled: shortCapEnabled,
        activateAboveEquityUsdt: shortCapEquityThreshold,
        maxNotionalPerSlotUsdt: shortCapMaxPerSlot,
      },
    };
    if (state && (targetMode !== state.spec.mode || targetEnabled !== state.spec.enabled)) {
      payload.mode = targetMode;
      payload.enabled = targetMode === 'BACKTEST_ONLY' ? false : targetEnabled;
      if (targetMode === 'LIVE') {
        payload.confirmationText = liveConfirmInput.trim();
      }
    }

    setSavingConfig(true);
    setStatusNotice(null);
    const res = await onAuthorizedRequest<UtaPortfolioStateResponse>(
      '/api/uta-portfolio/config',
      'PATCH',
      payload
    );
    setSavingConfig(false);
    if (res.ok && res.data) {
      setState(res.data);
      syncDraftsFromState(res.data, ['sleeves', 'config']);
      setLiveConfirmInput('');
      setStatusNotice({
        type: 'ok',
        text: `Saved multi-sleeve config (Mode: ${res.data.spec.mode}, Enabled: ${res.data.spec.enabled ? 'Yes' : 'No'}, Gross Target: ${res.data.computedGrossTarget.toFixed(2)}x).`,
      });
    } else if (!res.needsAuth) {
      setStatusNotice({
        type: 'error',
        text: res.error ?? 'Failed to save portfolio configuration',
      });
    }
  };

  const triggerBlobDownload = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const resolveDraftWeightsForExport = (
    currentSpec: UtaPortfolioStateResponse['spec']
  ): Record<UtaSleeveId, number> => {
    const out = {} as Record<UtaSleeveId, number>;
    for (const id of SLEEVE_ORDER) {
      const raw = draftWeightInputs[id].trim();
      const parsed = raw === '' ? Number.NaN : Number(raw);
      out[id] =
        Number.isFinite(parsed) && parsed >= 0 && parsed <= 3
          ? parsed
          : currentSpec.sleeves[id].weight;
    }
    return out;
  };

  const handleExportStrategyJson = () => {
    if (!state) return;
    try {
      const portable = buildPortableUtaPortfolioExport(state.spec, {
        sleeveToggles: draftToggles,
        sleeveWeights: resolveDraftWeightsForExport(state.spec),
      });
      const filename = formatUtaExportFilename(portable);
      const blob = new Blob([`${JSON.stringify(portable, null, 2)}\n`], {
        type: 'application/json;charset=utf-8',
      });
      triggerBlobDownload(blob, filename);
      setStatusNotice({
        type: 'ok',
        text: `Exported ${filename} (Gross Target ${portable.grossTargetLeverage.toFixed(2)}x — credentials omitted).`,
      });
    } catch (err) {
      setStatusNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to export portfolio strategy JSON',
      });
    }
  };

  const handleCopyStrategyJson = async () => {
    if (!state) return;
    try {
      const portable = buildPortableUtaPortfolioExport(state.spec, {
        sleeveToggles: draftToggles,
        sleeveWeights: resolveDraftWeightsForExport(state.spec),
      });
      await navigator.clipboard.writeText(`${JSON.stringify(portable, null, 2)}\n`);
      setCopiedSpec(true);
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = window.setTimeout(() => {
        copiedTimerRef.current = null;
        setCopiedSpec(false);
      }, 2000);
      setStatusNotice({
        type: 'ok',
        text: `Copied portable ${portable.schemaVersion} JSON to clipboard (credentials omitted).`,
      });
    } catch (err) {
      setStatusNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Clipboard copy unavailable — use Export JSON instead',
      });
    }
  };

  const handleExportRunSpec = (run: UtaLabRunDetail) => {
    if (!state) return;
    try {
      let portable;
      if (run.specSnapshot) {
        portable = buildPortableUtaPortfolioExport(run.specSnapshot);
      } else {
        const toggles: Partial<Record<UtaSleeveId, boolean>> = {};
        const weights: Partial<Record<UtaSleeveId, number>> = {};
        for (const attr of run.sleeveAttribution) {
          toggles[attr.sleeveId] = attr.enabled;
          weights[attr.sleeveId] = attr.weight;
        }
        portable = buildPortableUtaPortfolioExport(state.spec, {
          sleeveToggles: toggles,
          sleeveWeights: weights,
        });
      }
      const blob = new Blob([`${JSON.stringify(portable, null, 2)}\n`], {
        type: 'application/json;charset=utf-8',
      });
      triggerBlobDownload(blob, `${run.id}.portfolio.json`);
      setStatusNotice({
        type: 'ok',
        text: run.specSnapshot
          ? `Exported ${run.id}.portfolio.json from stored run snapshot.`
          : `Exported ${run.id}.portfolio.json (legacy run — non-weight settings from current spec).`,
      });
    } catch (err) {
      setStatusNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to export run spec',
      });
    }
  };

  const handleExportRunTradesCsv = (run: UtaLabRunDetail) => {
    try {
      const headers = [
        'id',
        'sleeveId',
        'symbol',
        'side',
        'marginMode',
        'units',
        'entryTimeUtc',
        'exitTimeUtc',
        'entryPrice',
        'exitPrice',
        'notionalUsdt',
        'effectiveLeverage',
        'grossPnlUsdt',
        'feesUsdt',
        'fundingUsdt',
        'netPnlUsdt',
        'exitReason',
      ];
      const rows = run.trades.map((t) =>
        [
          t.id,
          t.sleeveId,
          t.symbol,
          t.side,
          t.marginMode,
          t.units,
          Number.isFinite(t.entryTime) ? new Date(t.entryTime).toISOString() : '',
          Number.isFinite(t.exitTime) ? new Date(t.exitTime).toISOString() : '',
          t.entryPrice,
          t.exitPrice,
          t.notionalUsdt,
          t.effectiveLeverage,
          t.grossPnlUsdt,
          t.feesUsdt,
          t.fundingUsdt,
          t.netPnlUsdt,
          t.exitReason,
        ]
          .map(escapeCsvCellClient)
          .join(',')
      );
      const blob = new Blob([`${[headers.join(','), ...rows].join('\n')}\n`], {
        type: 'text/csv;charset=utf-8',
      });
      triggerBlobDownload(blob, `${run.id}.trades.csv`);
    } catch (err) {
      setStatusNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to export trades CSV',
      });
    }
  };

  const handleSelectExistingAccount = useCallback(
    (nextAccountId: string) => {
      dirtySectionsRef.current.subaccount = true;
      setLinkedAccountId(nextAccountId);
      if (!nextAccountId) return;
      const acct = state?.availableSubaccounts.find((a) => a.id === nextAccountId);
      if (!acct) return;
      if (acct.blockedReason) {
        setStatusNotice({ type: 'error', text: acct.blockedReason });
        return;
      }
      setSubaccountId(acct.id);
      setSubaccountLabel(acct.name);
      setBybitUid(acct.bybitUid ?? '');
      let modeNote = '';
      if (acct.mode === 'DEMO' || acct.mode === 'TESTNET' || acct.mode === 'PAPER') {
        dirtySectionsRef.current.config = true;
        setTargetMode(acct.mode);
        modeNote = ` Engine Mode preview aligned to ${acct.mode} — click Save Portfolio Config after binding.`;
      }
      setStatusNotice({
        type: 'ok',
        text: `Selected eligible account "${acct.name}" (${acct.mode}) — auto-filled subaccount details.${modeNote}`,
      });
    },
    [state]
  );

  const selectedLinkedAccount = useMemo(
    () => state?.availableSubaccounts.find((a) => a.id === linkedAccountId) ?? null,
    [state, linkedAccountId]
  );

  const handleBindSubaccount = async (e: React.FormEvent) => {
    e.preventDefault();
    setBindingSubaccount(true);
    setStatusNotice(null);
    const payload: Record<string, unknown> = {
      dedicatedSubaccountId: subaccountId.trim(),
      subaccountLabel: subaccountLabel.trim(),
      bybitUid: bybitUid.trim(),
      linkedApexAccountId: linkedAccountId.trim() || null,
    };
    if (apiKey.trim() || apiSecret.trim()) {
      payload.apiKey = apiKey.trim();
      payload.apiSecret = apiSecret.trim();
    }
    const res = await onAuthorizedRequest<UtaPortfolioStateResponse>(
      '/api/uta-portfolio/subaccount',
      'POST',
      payload
    );
    setBindingSubaccount(false);
    if (res.ok && res.data) {
      setState(res.data);
      syncDraftsFromState(res.data, ['subaccount']);
      setApiKey('');
      setApiSecret('');
      setStatusNotice({
        type: 'ok',
        text: `Bound dedicated Bybit subaccount "${res.data.spec.subaccount.subaccountLabel}".`,
      });
    } else if (!res.needsAuth) {
      setStatusNotice({ type: 'error', text: res.error ?? 'Subaccount binding refused' });
    }
  };

  const handleUnbindSubaccount = async () => {
    setBindingSubaccount(true);
    setStatusNotice(null);
    const res = await onAuthorizedRequest<UtaPortfolioStateResponse>(
      '/api/uta-portfolio/subaccount',
      'DELETE'
    );
    setBindingSubaccount(false);
    if (res.ok && res.data) {
      setState(res.data);
      syncDraftsFromState(res.data, ['subaccount', 'config']);
      setApiKey('');
      setApiSecret('');
      setStatusNotice({
        type: 'ok',
        text: 'Unbound dedicated subaccount and reverted mode to PAPER (if previously remote).',
      });
    } else if (!res.needsAuth) {
      setStatusNotice({ type: 'error', text: res.error ?? 'Failed to unbind subaccount' });
    }
  };

  const handleRunPaperEval = async () => {
    setEvaluatingPaper(true);
    setStatusNotice(null);
    const res = await onAuthorizedRequest<UtaPortfolioStateResponse>(
      '/api/uta-portfolio/evaluate',
      'POST'
    );
    setEvaluatingPaper(false);
    if (res.ok && res.data) {
      setState(res.data);
      setHistoryRefreshSignal((v) => v + 1);
      setStatusNotice({
        type: 'ok',
        text: `Evaluated isolated paper rebalance snapshot (${formatUsd(res.data.runtime.paperEquityUsdt)}).`,
      });
    } else if (!res.needsAuth) {
      setStatusNotice({ type: 'error', text: res.error ?? 'Paper evaluation failed' });
    }
  };

  const handleRunLiveCycle = async () => {
    setRunningLiveCycle(true);
    setStatusNotice(null);
    const res = await onAuthorizedRequest<{
      result: {
        ran4h: boolean;
        ran1d: boolean;
        reconciledCount: number;
        ordersPlaced: number;
        errors: string[];
      };
      state: UtaPortfolioStateResponse;
    }>('/api/uta-portfolio/run-cycle', 'POST');
    setRunningLiveCycle(false);
    if (res.ok && res.data) {
      setState(res.data.state);
      setHistoryRefreshSignal((v) => v + 1);
      const r = res.data.result;
      setStatusNotice({
        type: r.errors.length > 0 ? 'error' : 'ok',
        text:
          r.errors.length > 0
            ? `${res.data.state.spec.mode} cycle completed with error: ${r.errors[0]}`
            : `${res.data.state.spec.mode} cycle complete (4h=${String(r.ran4h)}, 1d=${String(r.ran1d)}, reconciled=${r.reconciledCount}, orders=${r.ordersPlaced}).`,
      });
    } else if (!res.needsAuth) {
      setStatusNotice({ type: 'error', text: res.error ?? 'Remote execution cycle failed' });
    }
  };

  const handleRefreshPrem4h = async () => {
    setFetchingPrem(true);
    setStatusNotice(null);
    const res = await onAuthorizedRequest<{
      ok: boolean;
      symbolsFetched: number;
      totalBarsCached: number;
    }>('/api/uta-portfolio/prem/fetch', 'POST', {});
    setFetchingPrem(false);
    if (res.ok && res.data) {
      await fetchUtaState();
      setStatusNotice({
        type: 'ok',
        text: `Fetched Bybit V5 4H premium bars for ${res.data.symbolsFetched} symbols (${res.data.totalBarsCached} cached bars).`,
      });
    } else if (!res.needsAuth) {
      setStatusNotice({ type: 'error', text: res.error ?? 'Premium fetch failed' });
    }
  };

  const handleEmergencyFlatten = async () => {
    if (flattening) return;
    setFlattening(true);
    setStatusNotice(null);
    try {
      const res = await onAuthorizedRequest<UtaFlattenResult>(
        '/api/uta-portfolio/flatten',
        'POST',
        { includeSpotBtc: flattenIncludeSpotBtc }
      );
      if (res.ok && res.data) {
        await fetchUtaState();
        setHistoryRefreshSignal((v) => v + 1);
        const spotSummary =
          res.data.spotBtcAction === 'SOLD'
            ? `Spot BTC collateral SOLD (${res.data.spotBtcQty} BTC)`
            : res.data.spotBtcAction === 'KEPT'
              ? `Spot BTC collateral KEPT (${res.data.spotBtcQty} BTC)`
              : 'no Spot BTC held';
        setStatusNotice({
          type: res.data.ok ? 'ok' : 'error',
          text: res.data.ok
            ? `Flattened dedicated subaccount "${res.data.subaccountId}": closed ${res.data.closedPositions.length} perp position(s), cancelled orders, ${spotSummary}.`
            : `Flatten completed with errors (${res.data.errors.join('; ')}) · ${spotSummary}`,
        });
      } else if (!res.needsAuth) {
        setStatusNotice({ type: 'error', text: res.error ?? 'Emergency flatten failed' });
      }
    } finally {
      setFlattening(false);
      setFlattenConfirmOpen(false);
    }
  };

  const handleRunLabBacktest = async (e: React.FormEvent) => {
    e.preventDefault();
    setLabRunning(true);
    setStatusNotice(null);
    const res = await onAuthorizedRequest<UtaLabRunDetail>(
      '/api/uta-portfolio/lab/run',
      'POST',
      {
        dataSourceMode: labDataSourceMode,
        initialEquityUsdt: labInitialEquity,
        days: labDays,
        rebalanceFeeBps: labRebalFeeBps,
        usdtBorrowAprPct: labBorrowAprPct,
        useLiveBybitPremFetch: labDataSourceMode === 'BYBIT_REAL',
      }
    );
    setLabRunning(false);
    if (res.ok && res.data) {
      setSelectedRun(res.data);
      hasLoadedInitialRunRef.current = true;
      await fetchUtaState();
      setStatusNotice({
        type: 'ok',
        text: `Backtest complete [${res.data.dataSourceMode}]: Final ${formatUsd(res.data.finalEquityUsdt)} | CAGR ${formatSignedPct(res.data.cagrPct)} | Sharpe ${res.data.sharpe.toFixed(2)}.`,
      });
    } else if (!res.needsAuth) {
      setStatusNotice({ type: 'error', text: res.error ?? 'UTA Lab backtest failed' });
    }
  };

  const handleSelectSavedRun = async (runId: string) => {
    const seq = ++runSeqRef.current;
    runAbortRef.current?.abort();
    const controller = new AbortController();
    runAbortRef.current = controller;

    try {
      const res = await authorizedGetJson<UtaLabRunDetail>(
        `/api/uta-portfolio/runs/${encodeURIComponent(runId)}`,
        controller.signal
      );
      if (res.aborted || seq !== runSeqRef.current) return;
      if (res.needsAuth) {
        hasLoadedInitialRunRef.current = false;
        setState(null);
        setSelectedRun(null);
        setNeedsAuth(true);
        onOpenAuth?.();
        return;
      }
      if (!res.ok || !res.data) {
        setStatusNotice({
          type: 'error',
          text: res.error ?? `Failed to load saved backtest run "${runId}".`,
        });
        return;
      }
      hasLoadedInitialRunRef.current = true;
      setSelectedRun(res.data);
    } catch (err) {
      if (seq !== runSeqRef.current) return;
      setStatusNotice({
        type: 'error',
        text: err instanceof Error ? err.message : `Failed to load saved backtest run "${runId}".`,
      });
    }
  };

  const handleHealthAction = async (actionId: BotHealthActionId) => {
    if (actionId === 'open-setup') {
      setSubTab('setup');
      return;
    }
    if (actionId === 'fetch-prem') {
      setBusyHealthAction('fetch-prem');
      try {
        await handleRefreshPrem4h();
      } finally {
        setBusyHealthAction(null);
      }
      return;
    }
    if (actionId === 'paper-eval') {
      setBusyHealthAction('paper-eval');
      try {
        await handleRunPaperEval();
      } finally {
        setBusyHealthAction(null);
      }
    }
  };

  // Equity curve SVG geometry
  const equitySvg = useMemo(() => {
    if (!selectedRun || selectedRun.equityCurve.length < 2) return null;
    const pts = selectedRun.equityCurve;
    const width = 760;
    const height = 210;
    const padX = 12;
    const padY = 16;
    const values = pts.map((p) => p.equityUsdt);
    const minVal = Math.min(...values);
    const maxVal = Math.max(...values);
    const span = Math.max(1, maxVal - minVal);
    const coords = pts.map((p, idx) => {
      const x = padX + (idx / (pts.length - 1)) * (width - padX * 2);
      const y = height - padY - ((p.equityUsdt - minVal) / span) * (height - padY * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    const areaPath = `M ${coords[0]} L ${coords.join(' L ')} L ${(width - padX).toFixed(1)},${(
      height - padY
    ).toFixed(1)} L ${padX.toFixed(1)},${(height - padY).toFixed(1)} Z`;
    return {
      width,
      height,
      polyline: coords.join(' '),
      areaPath,
      minVal,
      maxVal,
      startDate: pts[0].dateUtc,
      endDate: pts[pts.length - 1].dateUtc,
    };
  }, [selectedRun]);

  if (loading && !state) {
    return (
      <div className="space-y-4">
        <div className="h-24 rounded-lg border border-border-subtle bg-surface-elevated animate-pulse" />
        <div className="h-64 rounded-lg border border-border-subtle bg-surface-elevated animate-pulse" />
      </div>
    );
  }

  if (needsAuth && !state) {
    return (
      <div className="rounded-lg border border-border-strong bg-surface-elevated p-5 text-sm text-text-primary flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="font-semibold">Operator Sign-In Required</div>
          <p className="text-xs text-text-secondary">
            Sign in to view and manage the isolated UTA 7-Engine Portfolio, health status, backtest runs, and subaccount settings.
          </p>
        </div>
        {onOpenAuth && (
          <button
            type="button"
            onClick={onOpenAuth}
            className="rounded-md bg-accent-primary px-3.5 py-2 text-xs font-semibold text-white hover:bg-accent-primary-hover shrink-0"
          >
            Sign In
          </button>
        )}
      </div>
    );
  }

  if (error && !state) {
    return (
      <div className="rounded-lg border border-semantic-red/40 bg-semantic-red-muted/30 p-5 text-sm text-text-primary flex items-center justify-between gap-4">
        <span>Unable to load UTA 7-Engine Portfolio: {error}</span>
        <button
          type="button"
          onClick={() => void fetchUtaState()}
          className="rounded-md border border-border-strong bg-surface px-3 py-1.5 text-xs font-medium hover:bg-surface-hover"
        >
          Retry
        </button>
      </div>
    );
  }

  if (!state || !health) return null;

  const { spec, runtime, positions, safetyWarnings } = state;
  const activeSleeveCount = SLEEVE_ORDER.filter((id) => spec.sleeves[id].enabled).length;
  const isRemoteMode = spec.mode === 'DEMO' || spec.mode === 'TESTNET' || spec.mode === 'LIVE';
  const labDiffersFromLive =
    Math.abs(labRebalFeeBps - spec.rebalanceFeeBps) > 1e-6 ||
    Math.abs(labBorrowAprPct - spec.usdtBorrowAprPct) > 1e-6;
  const visibleWarnings = showAllSafetyWarnings ? safetyWarnings : safetyWarnings.slice(0, 2);

  const workspaceTabs: WorkspaceTabItem<UnifiedStrategyTabId>[] = [
    {
      id: 'monitor',
      label: 'Monitor',
      Icon: Activity,
      testId: 'uta-tab-monitor',
      dotLevel: health.level,
      badgeText: `${activeSleeveCount}/7`,
    },
    {
      id: 'setup',
      label: 'Setup & Safety',
      mobileLabel: 'Setup',
      Icon: Sliders,
      testId: 'uta-tab-setup',
      showUnsavedDot: unifiedConfigDirty,
    },
    {
      id: 'activity',
      label: 'Activity',
      Icon: History,
      testId: 'uta-tab-activity',
      badgeText: state.actionCount ? String(state.actionCount) : undefined,
    },
    {
      id: 'lab',
      label: 'Lab & Research',
      mobileLabel: 'Lab',
      Icon: FlaskConical,
      testId: 'uta-tab-lab',
    },
  ];

  return (
    <div className="space-y-4" data-testid="uta-portfolio-view">
      {/* Unified 4-Tab Workspace Navigation */}
      <WorkspaceTabBar
        ariaLabel="Multi-sleeve portfolio workspace sections"
        tabs={workspaceTabs}
        activeTab={subTab}
        onSelect={setSubTab}
      />

      {/* Explicit Isolation / Subaccount Scope Bar (matches Single-Strategy scope notice) */}
      <div className="rounded-lg border border-border-subtle bg-surface-elevated px-4 py-2 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
        <div className="text-text-secondary min-w-0 sm:truncate">
          Dedicated subaccount:{' '}
          <span className="font-mono font-semibold text-text-primary">
            {spec.subaccount.dedicatedSubaccountId
              ? `${spec.subaccount.subaccountLabel || spec.subaccount.dedicatedSubaccountId}`
              : 'Unbound'}
          </span>
          <span className="text-text-muted">
            {' '}· Independent of top-bar account switcher · Isolated{' '}
            <span className="font-mono">uta_portfolio_*</span> tables
          </span>
        </div>
        <span className="font-mono text-[11px] text-text-muted whitespace-nowrap shrink-0">
          {formatDailyRebalanceWindow()}
        </span>
      </div>

      {statusNotice && (
        <div
          role="status"
          data-testid="uta-status-notice"
          className={`rounded-lg border px-4 py-2.5 text-xs flex items-center justify-between gap-3 ${
            statusNotice.type === 'ok'
              ? 'border-semantic-green/40 bg-semantic-green-muted/30 text-semantic-green'
              : 'border-semantic-red/40 bg-semantic-red-muted/35 text-semantic-red'
          }`}
        >
          <span>{statusNotice.text}</span>
          <button
            type="button"
            onClick={() => setStatusNotice(null)}
            className="text-text-secondary hover:text-text-primary text-xs underline shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* ==================================================================== */}
      {/* TAB 1: MONITOR (READ-ONLY REVIEW-FIRST — NO DUPLICATE FORMS)         */}
      {/* ==================================================================== */}
      {subTab === 'monitor' && (
        <div className="space-y-4" data-testid="uta-monitor-view">
          <BotHealthBanner
            health={health}
            testId="uta-bot-health-banner"
            onAction={(id) => void handleHealthAction(id)}
            busyAction={busyHealthAction}
            onRefresh={() => void fetchUtaState(true)}
            refreshing={refreshingState}
            extraHeaderAction={
              <button
                type="button"
                onClick={() => setSubTab('setup')}
                className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-medium text-text-primary hover:bg-surface-hover min-h-[40px] sm:min-h-[34px] whitespace-nowrap"
              >
                <Sliders className="h-3.5 w-3.5 text-accent-primary" aria-hidden="true" />
                <span>Edit Setup</span>
              </button>
            }
          />

          {/* Compact 4-Card Summary Strip (1:1 parity with Single-Strategy) */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="rounded-lg border border-border-subtle bg-surface-elevated p-3.5 min-w-0">
              <div className="text-[11px] text-text-muted">Mode &amp; Gross Target</div>
              <div className="mt-1 font-mono text-sm font-semibold text-text-primary" data-testid="uta-gross-target">
                {state.computedGrossTarget.toFixed(2)}x gross
              </div>
              <div
                data-testid="uta-runtime-mode"
                className={`mt-0.5 font-mono text-[11px] font-semibold ${
                  spec.mode === 'LIVE'
                    ? 'text-semantic-red'
                    : spec.mode === 'DEMO' || spec.mode === 'TESTNET'
                      ? 'text-accent-primary'
                      : spec.mode === 'PAPER'
                        ? 'text-semantic-amber'
                        : 'text-text-muted'
                }`}
              >
                {spec.mode} · {spec.enabled ? 'ENABLED' : 'DISABLED'}
              </div>
            </div>

            <div className="rounded-lg border border-border-subtle bg-surface-elevated p-3.5 min-w-0">
              <div className="text-[11px] text-text-muted">Paper Snapshot / Ref</div>
              <div className="mt-1 font-mono text-sm font-semibold tabular-nums text-text-primary">
                {formatUsd(runtime.paperEquityUsdt)}
              </div>
              <div className="mt-0.5 font-mono text-[11px] tabular-nums text-text-muted truncate">
                Ref +{spec.benchmark.cagrPct.toFixed(1)}% · Sh {spec.benchmark.sharpe.toFixed(2)}
              </div>
            </div>

            <div className="rounded-lg border border-border-subtle bg-surface-elevated p-3.5 min-w-0">
              <div className="text-[11px] text-text-muted">Tracked Positions</div>
              <div className="mt-1 font-mono text-sm font-semibold tabular-nums text-text-primary">
                {positions.length} open
              </div>
              <div className="mt-0.5 font-mono text-[11px] tabular-nums text-text-muted">
                {positions.length > 0
                  ? `${formatUsd(positions.reduce((s, p) => s + p.unrealizedPnlUsdt, 0))} unreal.`
                  : 'Flat across sleeves'}
              </div>
            </div>

            <div className="rounded-lg border border-border-subtle bg-surface-elevated p-3.5 min-w-0">
              <div className="text-[11px] text-text-muted">Prem 4H Cache / Eval</div>
              <div className="mt-1 font-mono text-sm font-semibold tabular-nums text-text-primary">
                {runtime.premCacheBars.toLocaleString()} bars
              </div>
              <div className="mt-0.5 font-mono text-[11px] tabular-nums text-text-muted">
                {runtime.premCacheSymbols} sym · Eval {formatRelativeAge(runtime.lastEvaluatedAt, nowMs)}
              </div>
            </div>
          </div>

          {/* Live Backend Safety Warnings (replaces static hardcoded risk text) */}
          {safetyWarnings.length > 0 && (
            <section
              data-testid="uta-safety-warnings"
              className="rounded-lg border border-semantic-amber/40 bg-semantic-amber-muted/20 p-3.5 space-y-2"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-semibold text-semantic-amber">
                  <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>Active Strategy Risk Disclosures ({safetyWarnings.length})</span>
                </div>
                {safetyWarnings.length > 2 && (
                  <button
                    type="button"
                    onClick={() => setShowAllSafetyWarnings((v) => !v)}
                    className="text-[11px] font-medium text-text-secondary hover:text-text-primary underline"
                  >
                    {showAllSafetyWarnings ? 'Show less' : `Show all ${safetyWarnings.length}`}
                  </button>
                )}
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                {visibleWarnings.map((w, idx) => (
                  <div
                    key={`${w.title}-${idx}`}
                    className={`rounded-md border px-3 py-2 text-xs bg-surface/90 ${
                      w.severity === 'CRITICAL'
                        ? 'border-semantic-red/45'
                        : 'border-semantic-amber/35'
                    }`}
                  >
                    <div
                      className={`font-semibold text-[11px] ${
                        w.severity === 'CRITICAL' ? 'text-semantic-red' : 'text-semantic-amber'
                      }`}
                    >
                      {w.title}
                    </div>
                    <p className="text-[11px] text-text-secondary mt-0.5 leading-relaxed">
                      {w.message}
                    </p>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Tracked Open Portfolio Positions (NEW — previously fetched and never rendered!) */}
          <section
            data-testid="uta-positions-section"
            className="rounded-lg border border-border-subtle bg-surface-elevated p-4"
          >
            <div className="flex items-center justify-between gap-2 mb-3">
              <div>
                <h3 className="text-sm font-semibold text-text-primary">Open Portfolio Positions</h3>
                <p className="text-xs text-text-muted">
                  Live/paper positions tracked across all 7 isolated UTA sleeves
                </p>
              </div>
              <span className="font-mono text-xs text-text-muted">{positions.length} open</span>
            </div>

            {positions.length === 0 ? (
              <div className="rounded-md border border-dashed border-border-subtle bg-surface/40 px-4 py-6 text-center text-xs text-text-muted">
                No open UTA portfolio positions tracked right now.
              </div>
            ) : (
              <>
                <div className="hidden md:block overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-border-subtle text-[11px] font-medium text-text-muted">
                        <th className="py-2 pr-2">Sleeve / Symbol</th>
                        <th className="py-2 px-2">Side / Margin</th>
                        <th className="py-2 px-2 text-right">Entry / Mark</th>
                        <th className="py-2 px-2 text-right">SL / TP / Liq</th>
                        <th className="py-2 px-2 text-right">Notional (Lev)</th>
                        <th className="py-2 px-2 text-right">Unreal. PnL</th>
                        <th className="py-2 pl-2 text-right">Funding / Hold</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border-subtle/70 font-mono tabular-nums">
                      {positions.map((pos) => (
                        <tr key={pos.id} className="hover:bg-surface-hover/40">
                          <td className="py-2 pr-2">
                            <div className="font-semibold text-text-primary">{pos.symbol}</div>
                            <div className="text-[10px] text-text-muted">
                              {pos.sleeveId} · u{pos.units}
                            </div>
                          </td>
                          <td className="py-2 px-2">
                            <span
                              className={`inline-block rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                                pos.side === 'LONG'
                                  ? 'bg-semantic-green-muted text-semantic-green'
                                  : 'bg-semantic-red-muted text-semantic-red'
                              }`}
                            >
                              {pos.side}
                            </span>
                            <span
                              className={`ml-1.5 text-[10px] ${
                                pos.marginMode === 'CROSS' ? 'text-semantic-amber' : 'text-text-muted'
                              }`}
                            >
                              {pos.marginMode}
                            </span>
                          </td>
                          <td className="py-2 px-2 text-right text-text-secondary">
                            {pos.entryPrice.toFixed(pos.entryPrice >= 100 ? 2 : 4)} /{' '}
                            <span className="text-text-primary">
                              {pos.markPrice.toFixed(pos.markPrice >= 100 ? 2 : 4)}
                            </span>
                          </td>
                          <td className="py-2 px-2 text-right text-[11px]">
                            <span className="text-semantic-red">
                              {pos.stopLoss ? pos.stopLoss.toFixed(pos.stopLoss >= 100 ? 2 : 4) : '—'}
                            </span>
                            <span className="text-text-muted"> / </span>
                            <span className="text-semantic-green">
                              {pos.takeProfit ? pos.takeProfit.toFixed(pos.takeProfit >= 100 ? 2 : 4) : '—'}
                            </span>
                            {pos.isolatedLiqPrice ? (
                              <span className="block text-[10px] text-text-muted">
                                Liq {pos.isolatedLiqPrice.toFixed(pos.isolatedLiqPrice >= 100 ? 2 : 4)}
                              </span>
                            ) : null}
                          </td>
                          <td className="py-2 px-2 text-right text-text-secondary">
                            {formatUsd(pos.notionalUsdt)}{' '}
                            <span className="text-text-muted">({pos.effectiveLeverage.toFixed(1)}x)</span>
                          </td>
                          <td
                            className={`py-2 px-2 text-right font-semibold ${
                              pos.unrealizedPnlUsdt >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                            }`}
                          >
                            {formatUsd(pos.unrealizedPnlUsdt)}
                          </td>
                          <td className="py-2 pl-2 text-right text-[11px] text-text-secondary">
                            <div>{formatUsd(pos.cumulativeFundingUsdt)}</div>
                            <div className="text-[10px] text-text-muted">{pos.holdDays ?? 0}d</div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className="md:hidden space-y-2.5">
                  {positions.map((pos) => (
                    <div
                      key={pos.id}
                      className="rounded-md border border-border-subtle bg-surface p-3 space-y-1.5 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5">
                          <span className="font-semibold text-text-primary">{pos.symbol}</span>
                          <span className="font-mono text-[10px] text-text-muted">{pos.sleeveId}</span>
                        </div>
                        <span
                          className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                            pos.side === 'LONG'
                              ? 'bg-semantic-green-muted text-semantic-green'
                              : 'bg-semantic-red-muted text-semantic-red'
                          }`}
                        >
                          {pos.side} · {pos.marginMode}
                        </span>
                      </div>
                      <div className="flex items-center justify-between font-mono text-[11px] tabular-nums text-text-secondary">
                        <span>{formatUsd(pos.notionalUsdt)} ({pos.effectiveLeverage.toFixed(1)}x)</span>
                        <span
                          className={
                            pos.unrealizedPnlUsdt >= 0
                              ? 'text-semantic-green font-semibold'
                              : 'text-semantic-red font-semibold'
                          }
                        >
                          {formatUsd(pos.unrealizedPnlUsdt)}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-1 font-mono text-[10px] tabular-nums text-text-muted border-t border-border-subtle/60 pt-1.5">
                        <span>
                          Entry {pos.entryPrice.toFixed(pos.entryPrice >= 100 ? 2 : 4)} → Mark{' '}
                          <span className="text-text-secondary">
                            {pos.markPrice.toFixed(pos.markPrice >= 100 ? 2 : 4)}
                          </span>
                        </span>
                        <span>
                          SL{' '}
                          <span className="text-semantic-red">
                            {pos.stopLoss ? pos.stopLoss.toFixed(pos.stopLoss >= 100 ? 2 : 4) : '—'}
                          </span>
                          {' / '}
                          TP{' '}
                          <span className="text-semantic-green">
                            {pos.takeProfit ? pos.takeProfit.toFixed(pos.takeProfit >= 100 ? 2 : 4) : '—'}
                          </span>
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}
          </section>

          {/* Read-Only 7-Sleeve Status Table (click row to expand full rules) */}
          <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
              <div>
                <h3 className="text-sm font-semibold text-text-primary">
                  7-Engine Sleeve Status (BY_FULL_INV_D)
                </h3>
                <p className="text-xs text-text-muted">
                  Click any sleeve to inspect entry/exit rules and risk flags. Edit weights or toggles in Setup &amp; Safety.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSubTab('setup')}
                className="text-xs font-medium text-accent-primary hover:underline whitespace-nowrap"
              >
                Edit Sleeves →
              </button>
            </div>

            <div className="hidden md:block overflow-x-auto">
              <table className="w-full min-w-[780px] lg:min-w-0 table-fixed text-left border-collapse">
                <thead>
                  <tr className="border-b border-border-subtle text-[11px] font-medium text-text-muted">
                    <th className="py-2 pr-2 w-[28%]">Sleeve</th>
                    <th className="py-2 px-2 w-[15%]">TF / Direction</th>
                    <th className="py-2 px-2 w-[14%]">Margin</th>
                    <th className="py-2 px-2 w-[13%]">Stop-Loss</th>
                    <th className="py-2 px-2 w-[10%] text-right">Weight</th>
                    <th className="py-2 px-2 w-[11%] text-center">Risk Flags</th>
                    <th className="py-2 pl-2 w-[9%] text-right">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-subtle/70 text-xs">
                  {SLEEVE_ORDER.map((id) => {
                    const sleeve = spec.sleeves[id];
                    const expanded = expandedSleeveId === id;
                    const hasCritical = sleeve.warnings.some((w) => w.severity === 'CRITICAL');
                    return (
                      <React.Fragment key={id}>
                        <tr
                          data-testid={`uta-sleeve-row-${id}`}
                          className={`hover:bg-surface-hover/50 transition-colors ${sleeve.enabled ? '' : 'opacity-60'}`}
                        >
                          <td className="py-2.5 pr-2">
                            <button
                              type="button"
                              onClick={() => setExpandedSleeveId(expanded ? null : id)}
                              className="flex items-center gap-1.5 text-left group w-full min-w-0"
                            >
                              {expanded ? (
                                <ChevronDown className="h-3.5 w-3.5 text-text-muted shrink-0" />
                              ) : (
                                <ChevronRight className="h-3.5 w-3.5 text-text-muted shrink-0" />
                              )}
                              <div className="min-w-0">
                                <div className="font-semibold text-text-primary truncate group-hover:text-accent-primary">
                                  {sleeve.displayName}
                                </div>
                                <div className="text-[11px] font-mono text-text-muted truncate">{id}</div>
                              </div>
                            </button>
                          </td>
                          <td className="py-2.5 px-2 font-mono text-[11px] text-text-secondary truncate">
                            {sleeve.timeframe} · {sleeve.direction}
                          </td>
                          <td className="py-2.5 px-2 font-mono text-[11px] truncate">
                            <span className={sleeve.marginMode === 'CROSS' ? 'text-semantic-amber font-medium' : 'text-text-secondary'}>
                              {sleeve.marginMode}
                              {id === 'TREND_L' ? ' (12%)' : ''}
                            </span>
                          </td>
                          <td className="py-2.5 px-2 font-mono text-[11px] truncate">
                            <span className={!sleeve.hasPerCoinSl ? 'text-semantic-amber font-medium' : 'text-text-secondary'}>
                              {sleeve.hasPerCoinSl ? 'Per-coin SL' : 'None'}
                            </span>
                          </td>
                          <td className="py-2.5 px-2 text-right font-mono tabular-nums text-text-primary">
                            {sleeve.weight.toFixed(2)}x
                          </td>
                          <td className="py-2.5 px-2 text-center">
                            {sleeve.warnings.length > 0 ? (
                              <span
                                className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-mono font-semibold ${
                                  hasCritical
                                    ? 'bg-semantic-red-muted/40 text-semantic-red'
                                    : 'bg-semantic-amber-muted/35 text-semantic-amber'
                                }`}
                                title={sleeve.warnings.map((w) => w.label).join(' · ')}
                              >
                                <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                                {sleeve.warnings.length} flag{sleeve.warnings.length > 1 ? 's' : ''}
                              </span>
                            ) : (
                              <span className="text-[11px] font-mono text-text-muted">Clear</span>
                            )}
                          </td>
                          <td className="py-2.5 pl-2 text-right font-mono text-[10px] font-semibold">
                            <span className={sleeve.enabled ? 'text-semantic-green' : 'text-text-muted'}>
                              {sleeve.enabled ? 'ON' : 'OFF'}
                            </span>
                          </td>
                        </tr>
                        {expanded && (
                          <tr className="bg-surface/60">
                            <td colSpan={7} className="px-4 py-3 space-y-2">
                              <p className="text-xs text-text-secondary leading-relaxed">
                                {getSleeveSummaryText(id)}
                              </p>
                              {sleeve.warnings.length > 0 && (
                                <div className="flex flex-wrap gap-2">
                                  {sleeve.warnings.map((w) => (
                                    <span
                                      key={w.code}
                                      data-testid={`uta-warning-${id}-${w.code}`}
                                      title={w.detail}
                                      className={`inline-flex items-center gap-1.5 rounded border px-2.5 py-1 text-[11px] font-medium ${
                                        w.severity === 'CRITICAL'
                                          ? 'border-semantic-red/50 bg-semantic-red-muted/40 text-semantic-red'
                                          : 'border-semantic-amber/40 bg-semantic-amber-muted/30 text-semantic-amber'
                                      }`}
                                    >
                                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                                      <span>{w.label}</span>
                                    </span>
                                  ))}
                                </div>
                              )}
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="md:hidden space-y-2.5">
              {SLEEVE_ORDER.map((id) => {
                const sleeve = spec.sleeves[id];
                const expanded = expandedSleeveId === id;
                return (
                  <div
                    key={id}
                    className={`rounded-lg border border-border-subtle bg-surface p-3 space-y-2 ${sleeve.enabled ? '' : 'opacity-65'}`}
                  >
                    <button
                      type="button"
                      onClick={() => setExpandedSleeveId(expanded ? null : id)}
                      className="w-full flex items-center justify-between gap-2 text-left"
                    >
                      <div className="min-w-0 flex items-center gap-1.5">
                        {expanded ? (
                          <ChevronDown className="h-3.5 w-3.5 text-text-muted shrink-0" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5 text-text-muted shrink-0" />
                        )}
                        <div className="min-w-0">
                          <div className="text-sm font-semibold text-text-primary truncate">
                            {sleeve.displayName}
                          </div>
                          <div className="text-[11px] font-mono text-text-muted">
                            {sleeve.timeframe} · {sleeve.marginMode} · {sleeve.weight.toFixed(2)}x
                          </div>
                        </div>
                      </div>
                      <span
                        className={`font-mono text-[10px] font-semibold px-1.5 py-0.5 rounded shrink-0 ${
                          sleeve.enabled
                            ? 'bg-semantic-green-muted/35 text-semantic-green'
                            : 'bg-surface-hover text-text-muted'
                        }`}
                      >
                        {sleeve.enabled ? 'ON' : 'OFF'}
                      </span>
                    </button>
                    {expanded && (
                      <div className="pt-2 border-t border-border-subtle/70 text-xs text-text-secondary leading-relaxed space-y-2">
                        <p>{getSleeveSummaryText(id)}</p>
                        {sleeve.warnings.length > 0 && (
                          <div className="flex flex-wrap gap-1.5">
                            {sleeve.warnings.map((w) => (
                              <span
                                key={w.code}
                                className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[10px] font-medium ${
                                  w.severity === 'CRITICAL'
                                    ? 'border-semantic-red/50 bg-semantic-red-muted/40 text-semantic-red'
                                    : 'border-semantic-amber/40 bg-semantic-amber-muted/30 text-semantic-amber'
                                }`}
                              >
                                <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                                <span>{w.label}</span>
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        </div>
      )}

      {/* ==================================================================== */}
      {/* TAB 2: SETUP & SAFETY (SINGLE SOURCE OF TRUTH — NO DUPLICATES)       */}
      {/* ==================================================================== */}
      {subTab === 'setup' && (
        <div className="space-y-4" data-testid="uta-setup-view">
          {/* Sticky Action Header Bar */}
          <div className="lg:sticky lg:top-[64px] z-20 rounded-lg border border-border-subtle bg-surface-elevated/95 backdrop-blur-sm px-4 py-3 space-y-2.5 shadow-sm">
            <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
              <div className="min-w-0">
                <h2 className="text-sm font-semibold text-text-primary">
                  Multi-Sleeve Setup, Subaccount &amp; Safety
                </h2>
                <p className="text-xs text-text-muted mt-0.5">
                  Single place for mode, subaccount credentials, costs, risk guards, and sleeve weights.
                </p>
              </div>
              <div className="flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center gap-2 w-full xl:w-auto">
                <button
                  type="button"
                  onClick={handleExportStrategyJson}
                  data-testid="uta-export-strategy-btn"
                  className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-primary hover:bg-surface-hover min-h-[44px] sm:min-h-[38px]"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Export JSON</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleCopyStrategyJson()}
                  data-testid="uta-copy-strategy-btn"
                  className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover min-h-[44px] sm:min-h-[38px]"
                >
                  {copiedSpec ? (
                    <Check className="h-3.5 w-3.5 text-semantic-green" aria-hidden="true" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  <span>{copiedSpec ? 'Copied' : 'Copy JSON'}</span>
                </button>
                {unifiedConfigDirty && (
                  <button
                    type="button"
                    disabled={savingConfig}
                    onClick={handleDiscardConfig}
                    className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover min-h-[44px] sm:min-h-[38px]"
                  >
                    <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Discard</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={!unifiedConfigDirty || savingConfig}
                  onClick={() => void handleSaveConfig()}
                  data-testid="uta-save-sleeves-btn"
                  className="inline-flex items-center justify-center gap-2 rounded-md bg-accent-primary px-4 py-2 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover disabled:opacity-45 min-h-[44px] sm:min-h-[38px]"
                >
                  <Save className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{savingConfig ? 'Saving...' : 'Save Portfolio Config'}</span>
                </button>
              </div>
            </div>

            {unifiedConfigDirty && (
              <div
                role="status"
                data-testid="uta-unsaved-banner"
                className="rounded-md border border-semantic-amber/50 bg-semantic-amber-muted/35 px-3 py-2 text-xs text-semantic-amber flex items-center gap-2"
              >
                <span className="h-2 w-2 rounded-full bg-semantic-amber shrink-0" aria-hidden="true" />
                <span>
                  <strong>Unsaved changes</strong> — click <strong>Save Portfolio Config</strong> to apply changes (Gross Target: {draftGrossTarget.toFixed(2)}x).
                </span>
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* 1. Runtime Mode & Utilities */}
            <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-4">
              <div className="flex items-center gap-2">
                <Sliders className="h-4 w-4 text-accent-primary shrink-0" aria-hidden="true" />
                <div>
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-text-primary">
                    1. Runtime Mode &amp; Controls
                  </h3>
                  <p className="text-[11px] text-text-muted">
                    Defaults to BACKTEST_ONLY (disabled at startup).
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="flex flex-col gap-1 text-xs text-text-secondary">
                  <span>Engine Mode</span>
                  <select
                    aria-label="UTA Engine Mode"
                    value={targetMode}
                    onChange={(e) => {
                      dirtySectionsRef.current.config = true;
                      setTargetMode(e.target.value as UtaPortfolioMode);
                    }}
                    className="rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono text-text-primary min-h-[38px]"
                  >
                    <option value="BACKTEST_ONLY">BACKTEST_ONLY (Disabled)</option>
                    <option value="PAPER">PAPER (Isolated Simulation)</option>
                    <option value="DEMO">DEMO (Bybit V5 Demo Trading)</option>
                    <option value="TESTNET">TESTNET (Bybit V5 Testnet)</option>
                    <option value="LIVE">LIVE (Dedicated Subaccount Required)</option>
                  </select>
                </label>

                <label className="flex flex-col gap-1 text-xs text-text-secondary">
                  <span>Runtime Enabled</span>
                  <button
                    type="button"
                    disabled={targetMode === 'BACKTEST_ONLY'}
                    onClick={() => {
                      dirtySectionsRef.current.config = true;
                      setTargetEnabled((v) => !v);
                    }}
                    className={`rounded-md border px-3 py-2 text-xs font-mono font-semibold text-left min-h-[38px] disabled:opacity-45 ${
                      targetEnabled && targetMode !== 'BACKTEST_ONLY'
                        ? 'border-semantic-green/50 bg-semantic-green-muted/35 text-semantic-green'
                        : 'border-border-strong bg-surface text-text-muted'
                    }`}
                  >
                    {targetMode === 'BACKTEST_ONLY'
                      ? 'DISABLED (Backtest Only)'
                      : targetEnabled
                        ? 'ENABLED'
                        : 'DISABLED'}
                  </button>
                </label>
              </div>

              {targetMode === 'LIVE' && (
                <label className="flex flex-col gap-1 text-xs text-semantic-red">
                  <span>Type ENABLE_UTA_LIVE to confirm LIVE mode</span>
                  <input
                    type="text"
                    placeholder="ENABLE_UTA_LIVE"
                    value={liveConfirmInput}
                    onChange={(e) => setLiveConfirmInput(e.target.value)}
                    className="rounded-md border border-semantic-red/50 bg-surface px-3 py-2 text-xs font-mono text-text-primary min-h-[38px]"
                  />
                </label>
              )}

              <div className="pt-2 border-t border-border-subtle flex flex-wrap items-center gap-2">
                {isRemoteMode ? (
                  <button
                    type="button"
                    disabled={runningLiveCycle || !spec.enabled}
                    data-testid="uta-run-remote-cycle-btn"
                    title={
                      spec.enabled
                        ? `Trigger an immediate ${spec.mode} reconciliation & closed-bar cycle`
                        : `Enable ${spec.mode} runtime and save config first`
                    }
                    onClick={() => void handleRunLiveCycle()}
                    className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-primary hover:bg-surface-hover disabled:opacity-50 min-h-[38px]"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 text-accent-primary ${runningLiveCycle ? 'animate-spin' : ''}`} aria-hidden="true" />
                    <span>{runningLiveCycle ? 'Running Cycle...' : `Run ${spec.mode} Cycle`}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={evaluatingPaper}
                    data-testid="uta-run-paper-eval-btn"
                    title="Run isolated paper evaluation snapshot"
                    onClick={() => void handleRunPaperEval()}
                    className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-primary hover:bg-surface-hover disabled:opacity-50 min-h-[38px]"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 text-accent-primary ${evaluatingPaper ? 'animate-spin' : ''}`} aria-hidden="true" />
                    <span>{evaluatingPaper ? 'Evaluating...' : 'Run Paper Eval'}</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={fetchingPrem}
                  onClick={() => void handleRefreshPrem4h()}
                  className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover disabled:opacity-50 min-h-[38px]"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${fetchingPrem ? 'animate-spin' : ''}`} aria-hidden="true" />
                  <span>{fetchingPrem ? 'Fetching...' : `Fetch prem_4h (${runtime.premCacheBars} bars)`}</span>
                </button>
              </div>
            </section>

            {/* 2. Dedicated Bybit Subaccount Binding */}
            <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-3.5">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2">
                  <KeyRound className="h-4 w-4 text-accent-primary shrink-0" aria-hidden="true" />
                  <div>
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-text-primary">
                      2. Dedicated Bybit Subaccount
                    </h3>
                    <p className="text-[11px] text-text-muted">
                      Accounts running <span className="font-mono">{PROTECTED_LIVE_RUN_ID}</span> are blocked.
                    </p>
                  </div>
                </div>
                {spec.subaccount.dedicatedSubaccountId && (
                  <button
                    type="button"
                    disabled={bindingSubaccount}
                    onClick={() => void handleUnbindSubaccount()}
                    className="inline-flex items-center gap-1 rounded-md border border-semantic-red/40 px-2.5 py-1 text-xs text-semantic-red hover:bg-semantic-red-muted/30 shrink-0"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Unbind</span>
                  </button>
                )}
              </div>

              {!runtime.encryptionKeyConfigured && (
                <div
                  data-testid="uta-encryption-warning"
                  className="rounded-md border border-semantic-red/50 bg-semantic-red-muted/30 px-3 py-2 text-xs text-semantic-red flex items-start gap-2"
                >
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                  <div>
                    <strong>Fail-Closed Encryption:</strong> Set{' '}
                    <span className="font-mono">ACCOUNT_ENCRYPTION_KEY</span> or{' '}
                    <span className="font-mono">APP_AUTH_SECRET</span> before binding standalone keys or enabling LIVE mode.
                  </div>
                </div>
              )}

              {spec.subaccount.dedicatedSubaccountId && (
                <div className="rounded-md border border-semantic-green/40 bg-semantic-green-muted/20 px-3 py-2 text-xs">
                  <div className="flex items-center gap-1.5 font-semibold text-semantic-green">
                    <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Bound: {spec.subaccount.subaccountLabel}</span>
                  </div>
                  <div className="font-mono text-[11px] text-text-secondary mt-0.5">
                    {spec.subaccount.dedicatedSubaccountId}
                    {spec.subaccount.apiKeyMasked
                      ? ` · Key ${spec.subaccount.apiKeyMasked}`
                      : spec.subaccount.linkedApexAccountId
                        ? ` · Reusing Accounts keys (${spec.subaccount.linkedApexAccountId})`
                        : ''}
                  </div>
                </div>
              )}

              <form onSubmit={(e) => void handleBindSubaccount(e)} className="space-y-3">
                {state.availableSubaccounts.length > 0 && (
                  <label className="flex flex-col gap-1 text-xs text-text-secondary">
                    <span>Link Existing Eligible Account (optional)</span>
                    <select
                      value={linkedAccountId}
                      onChange={(e) => handleSelectExistingAccount(e.target.value)}
                      className="rounded-md border border-border-strong bg-surface px-3 py-2 text-xs text-text-primary min-h-[38px]"
                    >
                      <option value="">Standalone API key (recommended)</option>
                      {state.availableSubaccounts.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name} ({a.blockedReason ? 'Protected - Blocked' : a.mode})
                        </option>
                      ))}
                    </select>
                    {selectedLinkedAccount?.blockedReason && (
                      <span className="text-[11px] text-semantic-red">
                        {selectedLinkedAccount.blockedReason}
                      </span>
                    )}
                  </label>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <label className="flex flex-col gap-1 text-xs text-text-secondary">
                    <span>Dedicated Subaccount ID</span>
                    <input
                      type="text"
                      required
                      placeholder="bybit-sub-uta-full7"
                      value={subaccountId}
                      onChange={(e) => {
                        dirtySectionsRef.current.subaccount = true;
                        setSubaccountId(e.target.value);
                      }}
                      className="rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono text-text-primary min-h-[38px]"
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-xs text-text-secondary">
                    <span>Subaccount Label</span>
                    <input
                      type="text"
                      required
                      placeholder="UTA Full7 Sub"
                      value={subaccountLabel}
                      onChange={(e) => {
                        dirtySectionsRef.current.subaccount = true;
                        setSubaccountLabel(e.target.value);
                      }}
                      className="rounded-md border border-border-strong bg-surface px-3 py-2 text-xs text-text-primary min-h-[38px]"
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-xs text-text-secondary">
                    <span>API Key</span>
                    <input
                      type="password"
                      autoComplete="off"
                      placeholder={linkedAccountId ? 'Optional (reuses linked)' : 'Encrypted on server'}
                      value={apiKey}
                      onChange={(e) => {
                        dirtySectionsRef.current.subaccount = true;
                        setApiKey(e.target.value);
                      }}
                      className="rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono text-text-primary min-h-[38px]"
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-xs text-text-secondary">
                    <span>API Secret</span>
                    <input
                      type="password"
                      autoComplete="off"
                      placeholder={linkedAccountId ? 'Optional (reuses linked)' : 'Encrypted on server'}
                      value={apiSecret}
                      onChange={(e) => {
                        dirtySectionsRef.current.subaccount = true;
                        setApiSecret(e.target.value);
                      }}
                      className="rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono text-text-primary min-h-[38px]"
                    />
                  </label>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="submit"
                    disabled={bindingSubaccount}
                    data-testid="uta-bind-subaccount-btn"
                    className="inline-flex items-center justify-center gap-1.5 rounded-md bg-accent-primary px-3.5 py-2 text-xs font-semibold text-white hover:bg-accent-primary-hover disabled:opacity-50 min-h-[38px]"
                  >
                    <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{bindingSubaccount ? 'Binding...' : 'Bind Subaccount'}</span>
                  </button>
                  <input
                    type="text"
                    placeholder="Bybit UID (optional)"
                    value={bybitUid}
                    onChange={(e) => {
                      dirtySectionsRef.current.subaccount = true;
                      setBybitUid(e.target.value);
                    }}
                    className="flex-1 min-w-[140px] rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono text-text-primary min-h-[38px]"
                  />
                </div>
              </form>
            </section>
          </div>

          {/* 3. Portfolio Costs & Risk Guards */}
          <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Wallet className="h-4 w-4 text-accent-primary shrink-0" aria-hidden="true" />
                <h3 className="text-xs font-semibold uppercase tracking-wider text-text-primary">
                  3. Portfolio Costs &amp; Risk Guards
                </h3>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-[11px] text-text-muted">Altcoin Short Capacity Cap</span>
                <button
                  type="button"
                  onClick={() => {
                    dirtySectionsRef.current.config = true;
                    setShortCapEnabled((v) => !v);
                  }}
                  className={`rounded border px-2 py-0.5 text-[10px] font-mono font-semibold ${
                    shortCapEnabled
                      ? 'border-semantic-green/50 bg-semantic-green-muted/35 text-semantic-green'
                      : 'border-border-strong bg-surface text-text-muted'
                  }`}
                >
                  {shortCapEnabled ? 'CAP ON' : 'CAP OFF'}
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
              <label className="flex flex-col gap-1 text-xs text-text-secondary">
                <span>Rebal Fee (bps)</span>
                <input
                  type="number"
                  min="0"
                  max="100"
                  step="1"
                  value={liveRebalFeeBps}
                  onChange={(e) => {
                    dirtySectionsRef.current.config = true;
                    handleFiniteNumberChange(e, setLiveRebalFeeBps);
                  }}
                  className="rounded-md border border-border-strong bg-surface px-3 py-2 font-mono text-xs tabular-nums text-text-primary min-h-[38px]"
                />
              </label>

              <label className="flex flex-col gap-1 text-xs text-text-secondary">
                <span>USDT Borrow APR (%)</span>
                <input
                  type="number"
                  min="0"
                  max="100"
                  step="0.5"
                  value={liveBorrowAprPct}
                  onChange={(e) => {
                    dirtySectionsRef.current.config = true;
                    handleFiniteNumberChange(e, setLiveBorrowAprPct);
                  }}
                  className="rounded-md border border-border-strong bg-surface px-3 py-2 font-mono text-xs tabular-nums text-text-primary min-h-[38px]"
                />
              </label>

              <label className="flex flex-col gap-1 text-xs text-text-secondary">
                <span>Trend_L Probe MMR Mult</span>
                <input
                  type="number"
                  min="1.0"
                  max="5.0"
                  step="0.1"
                  value={probeMmrBuffer}
                  onChange={(e) => {
                    dirtySectionsRef.current.config = true;
                    handleFiniteNumberChange(e, setProbeMmrBuffer);
                  }}
                  className="rounded-md border border-border-strong bg-surface px-3 py-2 font-mono text-xs tabular-nums text-text-primary min-h-[38px]"
                />
              </label>

              <label className="flex flex-col gap-1 text-xs text-text-secondary">
                <span>Short Cap Above ($)</span>
                <input
                  type="number"
                  min="0"
                  step="500000"
                  disabled={!shortCapEnabled}
                  value={shortCapEquityThreshold}
                  onChange={(e) => {
                    dirtySectionsRef.current.config = true;
                    handleFiniteNumberChange(e, setShortCapEquityThreshold);
                  }}
                  className="rounded-md border border-border-strong bg-surface px-3 py-2 font-mono text-xs tabular-nums text-text-primary min-h-[38px] disabled:opacity-50"
                />
              </label>

              <label className="flex flex-col gap-1 text-xs text-text-secondary">
                <span>Max Short / Slot ($)</span>
                <input
                  type="number"
                  min="1000"
                  step="25000"
                  disabled={!shortCapEnabled}
                  value={shortCapMaxPerSlot}
                  onChange={(e) => {
                    dirtySectionsRef.current.config = true;
                    handleFiniteNumberChange(e, setShortCapMaxPerSlot);
                  }}
                  className="rounded-md border border-border-strong bg-surface px-3 py-2 font-mono text-xs tabular-nums text-text-primary min-h-[38px] disabled:opacity-50"
                />
              </label>
            </div>
          </section>

          {/* 4. Editable Sleeve Allocation & Weights */}
          <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
              <div className="flex items-center gap-2">
                <Shield className="h-4 w-4 text-accent-primary shrink-0" aria-hidden="true" />
                <div>
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-text-primary">
                    4. Sleeve Allocation &amp; Weights (BY_FULL_INV_D)
                  </h3>
                  <p className="text-[11px] text-text-muted">
                    Draft gross target: <span className="font-mono text-text-primary">{draftGrossTarget.toFixed(2)}x</span> ({SLEEVE_ORDER.filter((id) => draftToggles[id]).length}/7 sleeves enabled). Click Save Portfolio Config above to apply.
                  </p>
                </div>
              </div>
              <span className="font-mono text-[11px] text-text-muted">
                Ref ({spec.benchmark.dataSource}): {formatUsd(spec.benchmark.finalEquityUsdt)} · +{spec.benchmark.cagrPct.toFixed(1)}% CAGR
              </span>
            </div>

            <div className="hidden md:block overflow-x-auto">
              <table className="w-full min-w-[780px] lg:min-w-0 table-fixed text-left border-collapse">
                <thead>
                  <tr className="border-b border-border-subtle text-[11px] font-medium text-text-muted">
                    <th className="py-2 pr-2 w-[30%]">Sleeve</th>
                    <th className="py-2 px-2 w-[15%]">TF / Direction</th>
                    <th className="py-2 px-2 w-[15%]">Margin / SL</th>
                    <th className="py-2 px-2 w-[14%] text-right">Weight (x)</th>
                    <th className="py-2 px-2 w-[15%] text-center">Risk Flags</th>
                    <th className="py-2 pl-2 w-[11%] text-right">Active</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-subtle/70 text-xs">
                  {SLEEVE_ORDER.map((id) => {
                    const sleeve = spec.sleeves[id];
                    const enabled = draftToggles[id];
                    const hasCritical = sleeve.warnings.some((w) => w.severity === 'CRITICAL');
                    return (
                      <tr key={id} className={`hover:bg-surface-hover/50 ${enabled ? '' : 'opacity-65'}`}>
                        <td className="py-2.5 pr-2">
                          <div className="font-semibold text-text-primary truncate">{sleeve.displayName}</div>
                          <div className="text-[11px] font-mono text-text-muted">{id}</div>
                        </td>
                        <td className="py-2.5 px-2 font-mono text-[11px] text-text-secondary">
                          {sleeve.timeframe} · {sleeve.direction}
                        </td>
                        <td className="py-2.5 px-2 font-mono text-[11px]">
                          <span className={sleeve.marginMode === 'CROSS' ? 'text-semantic-amber' : 'text-text-secondary'}>
                            {sleeve.marginMode}
                          </span>
                          <span className="text-text-muted"> · {sleeve.hasPerCoinSl ? 'SL' : 'No SL'}</span>
                        </td>
                        <td className="py-2.5 px-2 text-right">
                          <input
                            type="number"
                            step="0.05"
                            min="0"
                            max="3"
                            aria-label={`${sleeve.displayName} weight`}
                            value={draftWeightInputs[id]}
                            onChange={(e) => {
                              const raw = e.target.value;
                              dirtySectionsRef.current.sleeves = true;
                              setDraftWeightInputs((prev) => ({ ...prev, [id]: raw }));
                            }}
                            className="w-20 rounded-md border border-border-strong bg-surface px-2 py-1 text-right font-mono text-xs tabular-nums text-text-primary min-h-[32px]"
                          />
                        </td>
                        <td className="py-2.5 px-2 text-center">
                          {sleeve.warnings.length > 0 ? (
                            <span
                              className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-mono font-semibold ${
                                hasCritical
                                  ? 'bg-semantic-red-muted/40 text-semantic-red'
                                  : 'bg-semantic-amber-muted/35 text-semantic-amber'
                              }`}
                              title={sleeve.warnings.map((w) => w.label).join(' · ')}
                            >
                              <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                              {sleeve.warnings.length} flag{sleeve.warnings.length > 1 ? 's' : ''}
                            </span>
                          ) : (
                            <span className="text-[11px] font-mono text-text-muted">Clear</span>
                          )}
                        </td>
                        <td className="py-2.5 pl-2 text-right">
                          <button
                            type="button"
                            role="switch"
                            aria-checked={enabled}
                            aria-label={`Toggle ${sleeve.displayName}`}
                            data-testid={`uta-toggle-${id}`}
                            onClick={() => {
                              dirtySectionsRef.current.sleeves = true;
                              setDraftToggles((prev) => ({ ...prev, [id]: !prev[id] }));
                            }}
                            className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
                              enabled ? 'bg-accent-primary' : 'bg-border-strong'
                            }`}
                          >
                            <span
                              className={`inline-block h-4 w-4 transform rounded-full bg-text-primary transition-transform ${
                                enabled ? 'translate-x-6' : 'translate-x-1'
                              }`}
                            />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="md:hidden space-y-2.5">
              {SLEEVE_ORDER.map((id) => {
                const sleeve = spec.sleeves[id];
                const enabled = draftToggles[id];
                return (
                  <div
                    key={id}
                    className={`rounded-md border border-border-subtle bg-surface p-3 space-y-2 ${enabled ? '' : 'opacity-65'}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-sm font-semibold text-text-primary truncate">{sleeve.displayName}</div>
                        <div className="text-[11px] font-mono text-text-muted">
                          {sleeve.timeframe} · {sleeve.marginMode}
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={enabled}
                        aria-label={`Toggle ${sleeve.displayName}`}
                        onClick={() => {
                          dirtySectionsRef.current.sleeves = true;
                          setDraftToggles((prev) => ({ ...prev, [id]: !prev[id] }));
                        }}
                        className="flex items-center justify-center min-h-[44px] min-w-[48px]"
                      >
                        <span
                          className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
                            enabled ? 'bg-accent-primary' : 'bg-border-strong'
                          }`}
                        >
                          <span
                            className={`inline-block h-4 w-4 transform rounded-full bg-text-primary transition-transform ${
                              enabled ? 'translate-x-6' : 'translate-x-1'
                            }`}
                          />
                        </span>
                      </button>
                    </div>
                    <div className="flex items-center justify-between gap-2 pt-1 border-t border-border-subtle/70">
                      <span className="text-[11px] text-text-muted">Weight (x)</span>
                      <input
                        type="number"
                        step="0.05"
                        min="0"
                        max="3"
                        aria-label={`${sleeve.displayName} weight mobile`}
                        value={draftWeightInputs[id]}
                        onChange={(e) => {
                          const raw = e.target.value;
                          dirtySectionsRef.current.sleeves = true;
                          setDraftWeightInputs((prev) => ({ ...prev, [id]: raw }));
                        }}
                        className="w-24 rounded-md border border-border-strong bg-surface-elevated px-2.5 py-1 text-right font-mono text-xs tabular-nums text-text-primary min-h-[36px]"
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {/* 5. Danger Zone & Isolated Audit Log */}
          <section className="rounded-lg border border-semantic-red/35 bg-surface-elevated p-4 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wider text-semantic-red">
                  5. Danger Zone — Emergency Flatten
                </h3>
                <p className="text-[11px] text-text-muted mt-0.5">
                  Cancels open orders, closes all linear positions on the dedicated UTA subaccount, and disables the scheduler.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <label className="inline-flex items-center gap-1.5 text-[11px] text-text-secondary cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={flattenIncludeSpotBtc}
                    onChange={(e) => setFlattenIncludeSpotBtc(e.target.checked)}
                    data-testid="uta-flatten-include-spot-checkbox"
                    className="rounded border-border-strong bg-surface accent-semantic-red"
                  />
                  <span>Also sell Spot BTC collateral</span>
                </label>
                <button
                  type="button"
                  disabled={
                    flattening ||
                    !spec.subaccount.dedicatedSubaccountId ||
                    !spec.subaccount.hasStoredCredentials
                  }
                  onClick={() => setFlattenConfirmOpen(true)}
                  data-testid="uta-emergency-flatten-btn"
                  className="inline-flex items-center justify-center gap-1.5 rounded-md border border-semantic-red/60 bg-semantic-red-muted/35 px-3 py-2 text-xs font-semibold text-semantic-red hover:bg-semantic-red-muted/55 disabled:opacity-45 min-h-[38px]"
                >
                  <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{flattening ? 'Flattening...' : 'Emergency Flatten (UTA Sub)'}</span>
                </button>
              </div>
            </div>

            {state.recentLogs.length > 0 && (
              <div className="pt-3 border-t border-border-subtle space-y-2">
                <div className="text-xs font-semibold text-text-primary">
                  Isolated UTA Engine Audit Log ({state.recentLogs.length})
                </div>
                <div className="max-h-52 overflow-y-auto rounded-md border border-border-subtle bg-surface divide-y divide-border-subtle">
                  {state.recentLogs.map((entry) => (
                    <div
                      key={entry.id}
                      className="px-3 py-1.5 text-[11px] font-mono flex flex-col sm:flex-row sm:items-baseline gap-0.5 sm:gap-2"
                    >
                      <div className="flex items-center gap-2 shrink-0">
                        <span className="text-text-muted shrink-0">
                          {formatUtcAndEtTime(entry.timestamp)}
                        </span>
                        <span
                          className={`shrink-0 font-semibold ${
                            entry.level === 'RISK' || entry.level === 'ERROR'
                              ? 'text-semantic-red'
                              : entry.level === 'WARN'
                                ? 'text-semantic-amber'
                                : 'text-text-secondary'
                          }`}
                        >
                          [{entry.component}]
                        </span>
                      </div>
                      <span className="text-text-secondary min-w-0 break-all sm:break-words">{entry.message}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>
        </div>
      )}

      {/* ==================================================================== */}
      {/* TAB 3: ACTIVITY (ACTION & COIN SCAN HISTORY)                         */}
      {/* ==================================================================== */}
      {subTab === 'activity' && (
        <UtaActionHistoryPanel
          onRunPaperEval={handleRunPaperEval}
          evaluatingPaper={evaluatingPaper}
          refreshSignal={historyRefreshSignal}
          onAuthorizedGet={onAuthorizedGet}
        />
      )}

      {/* ==================================================================== */}
      {/* TAB 4: LAB & RESEARCH (DECOUPLED RUN-ONLY INPUTS)                    */}
      {/* ==================================================================== */}
      {subTab === 'lab' && (
        <div className="space-y-5">
          <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4 sm:p-5 space-y-3">
            <div className="flex flex-col gap-3">
              <div>
                <h3 className="text-sm font-semibold text-text-primary">
                  Isolated 7-Sleeve UTA Portfolio Lab Backtest
                </h3>
                <p className="text-xs text-text-muted mt-0.5">
                  Strict causal execution (close[t-1] to open[t]), stop-first intrabar fills. Inputs here are local to the simulation and never modify your live config.
                </p>
              </div>
              <form
                onSubmit={(e) => void handleRunLabBacktest(e)}
                className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-[minmax(200px,1.5fr)_repeat(4,minmax(0,1fr))_auto] gap-2.5 items-end w-full"
              >
                <label className="col-span-2 sm:col-span-1 flex flex-col gap-1 text-[11px] text-text-muted min-w-0">
                  <span>Data Source</span>
                  <select
                    aria-label="UTA Lab Data Source Mode"
                    data-testid="uta-lab-datasource-select"
                    value={labDataSourceMode}
                    onChange={(e) => setLabDataSourceMode(e.target.value as UtaLabDataSourceMode)}
                    className="w-full rounded-md border border-border-strong bg-surface px-2.5 py-1.5 font-mono text-xs text-text-primary min-h-[38px]"
                  >
                    <option value="BYBIT_REAL">BYBIT_REAL (Live V5)</option>
                    <option value="SYNTHETIC_DEMO">SYNTHETIC_DEMO</option>
                  </select>
                </label>
                <label className="flex flex-col gap-1 text-[11px] text-text-muted min-w-0">
                  <span>Start Equity ($)</span>
                  <input
                    type="number"
                    min="100"
                    step="100"
                    value={labInitialEquity}
                    onChange={(e) => handleFiniteNumberChange(e, setLabInitialEquity)}
                    className="w-full rounded-md border border-border-strong bg-surface px-2.5 py-1.5 font-mono text-xs tabular-nums text-text-primary min-h-[38px]"
                  />
                </label>
                <label className="flex flex-col gap-1 text-[11px] text-text-muted min-w-0">
                  <span>Horizon (Days)</span>
                  <input
                    type="number"
                    min="30"
                    max="730"
                    value={labDays}
                    onChange={(e) => handleFiniteNumberChange(e, setLabDays)}
                    className="w-full rounded-md border border-border-strong bg-surface px-2.5 py-1.5 font-mono text-xs tabular-nums text-text-primary min-h-[38px]"
                  />
                </label>
                <label className="flex flex-col gap-1 text-[11px] text-text-muted min-w-0">
                  <span>Sim Rebal (bps)</span>
                  <input
                    type="number"
                    min="0"
                    max="100"
                    step="1"
                    value={labRebalFeeBps}
                    onChange={(e) => handleFiniteNumberChange(e, setLabRebalFeeBps)}
                    className="w-full rounded-md border border-border-strong bg-surface px-2.5 py-1.5 font-mono text-xs tabular-nums text-text-primary min-h-[38px]"
                  />
                </label>
                <label className="flex flex-col gap-1 text-[11px] text-text-muted min-w-0">
                  <span>Sim Borrow (%)</span>
                  <input
                    type="number"
                    min="0"
                    max="100"
                    step="0.5"
                    value={labBorrowAprPct}
                    onChange={(e) => handleFiniteNumberChange(e, setLabBorrowAprPct)}
                    className="w-full rounded-md border border-border-strong bg-surface px-2.5 py-1.5 font-mono text-xs tabular-nums text-text-primary min-h-[38px]"
                  />
                </label>
                <button
                  type="submit"
                  disabled={labRunning}
                  data-testid="uta-run-backtest-btn"
                  className="col-span-2 sm:col-span-1 w-full inline-flex items-center justify-center gap-1.5 rounded-md bg-accent-primary px-4 py-2 text-xs font-semibold text-white hover:bg-accent-primary-hover disabled:opacity-50 whitespace-nowrap min-h-[38px]"
                >
                  <Play className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{labRunning ? 'Running...' : 'Run Backtest'}</span>
                </button>
              </form>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border-subtle text-[11px] text-text-muted">
              {labDataSourceMode === 'BYBIT_REAL' ? (
                <p data-testid="uta-bybit-real-scope-note" className="leading-relaxed">
                  <span className="font-semibold text-text-secondary">BYBIT_REAL scope:</span>{' '}
                  Up to 20 active Bybit perps (survivorship-biased; no delisted coins) for live-pipeline validation.
                </p>
              ) : (
                <span>Synthetic deterministic demo dataset (not real Bybit history).</span>
              )}
              {labDiffersFromLive && (
                <button
                  type="button"
                  onClick={() => {
                    setLabRebalFeeBps(spec.rebalanceFeeBps);
                    setLabBorrowAprPct(spec.usdtBorrowAprPct);
                  }}
                  className="text-accent-primary hover:underline font-medium shrink-0"
                >
                  Reset sim fees to live ({spec.rebalanceFeeBps} bps / {spec.usdtBorrowAprPct}%)
                </button>
              )}
            </div>
          </section>

          {selectedRun ? (
            <div className="space-y-5" data-testid="uta-lab-results">
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                <LabMetricCard
                  label="Final Equity"
                  value={formatUsd(selectedRun.metrics.finalEquityUsdt)}
                  subText={`${formatSignedPct(selectedRun.metrics.totalReturnPct)} (${selectedRun.days}d)`}
                  subClassName={
                    selectedRun.metrics.totalReturnPct >= 0
                      ? 'text-semantic-green'
                      : 'text-semantic-red'
                  }
                />
                <LabMetricCard
                  label="CAGR / Sharpe"
                  value={formatSignedPct(selectedRun.metrics.cagrPct)}
                  subText={`Sharpe ${selectedRun.metrics.sharpe.toFixed(2)} · Max DD ${selectedRun.metrics.maxDrawdownPct.toFixed(1)}%`}
                />
                <LabMetricCard
                  label="Trades & Win Rate"
                  value={`${selectedRun.metrics.totalTrades} trades`}
                  subText={`Win ${selectedRun.metrics.winRatePct.toFixed(1)}% · Avg Lev ${selectedRun.metrics.avgGrossLeverage.toFixed(2)}x`}
                />
                <LabMetricCard
                  label="Rebal Fees & Borrow APR"
                  value={formatUsd(
                    selectedRun.metrics.totalRebalanceFeesUsdt +
                      selectedRun.metrics.totalBorrowInterestUsdt
                  )}
                  subText={`Rebal ${formatUsd(selectedRun.metrics.totalRebalanceFeesUsdt)} · Borrow ${formatUsd(selectedRun.metrics.totalBorrowInterestUsdt)}`}
                  subClassName="text-text-muted"
                />
              </div>

              {equitySvg && (
                <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4 sm:p-5">
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h4 className="text-sm font-semibold text-text-primary">
                          Portfolio Equity Curve · {selectedRun.name}
                        </h4>
                        <span
                          data-testid="uta-run-datasource-badge"
                          className={`inline-flex items-center rounded border px-2 py-0.5 font-mono text-[10px] font-semibold ${
                            selectedRun.dataSourceMode === 'BYBIT_REAL'
                              ? 'border-semantic-green/50 bg-semantic-green-muted/35 text-semantic-green'
                              : 'border-semantic-amber/50 bg-semantic-amber-muted/40 text-semantic-amber'
                          }`}
                        >
                          {selectedRun.dataSourceMode === 'BYBIT_REAL'
                            ? (() => {
                                const symCount = deriveRunSymbolCount(selectedRun);
                                return symCount
                                  ? `BYBIT_REAL · ${symCount} ACTIVE PERPS`
                                  : 'BYBIT_REAL · ACTIVE PERPS';
                              })()
                            : 'SYNTHETIC_DEMO (NOT REAL BYBIT)'}
                        </span>
                      </div>
                      <p className="text-[11px] font-mono text-text-muted tabular-nums">
                        {equitySvg.startDate} to {equitySvg.endDate} · Low {formatUsd(equitySvg.minVal)} · Peak {formatUsd(equitySvg.maxVal)}
                        {selectedRun.dataSourceNote ? ` · ${selectedRun.dataSourceNote}` : ''}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleExportRunSpec(selectedRun)}
                        className="inline-flex items-center gap-1.5 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-medium text-text-primary hover:bg-surface-hover min-h-[34px]"
                      >
                        <Download className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Export Spec</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleExportRunTradesCsv(selectedRun)}
                        className="inline-flex items-center gap-1.5 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover min-h-[34px]"
                      >
                        <Download className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Trades CSV</span>
                      </button>
                      {state.recentRuns.length > 1 && (
                        <select
                          aria-label="Select saved UTA backtest run"
                          value={selectedRun.id}
                          onChange={(e) => void handleSelectSavedRun(e.target.value)}
                          className="rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs text-text-primary min-h-[34px]"
                        >
                          {state.recentRuns.map((r) => (
                            <option key={r.id} value={r.id}>
                              [{r.dataSourceMode}] {r.name} ({formatSignedPct(r.totalReturnPct)})
                            </option>
                          ))}
                        </select>
                      )}
                    </div>
                  </div>
                  <div className="w-full overflow-x-auto">
                    <svg
                      viewBox={`0 0 ${equitySvg.width} ${equitySvg.height}`}
                      className="w-full h-[210px]"
                      role="img"
                      aria-label="UTA 7-Engine Portfolio equity curve"
                    >
                      <defs>
                        <linearGradient id="utaEquityFill" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="0%" stopColor="#3b82f6" stopOpacity="0.28" />
                          <stop offset="100%" stopColor="#3b82f6" stopOpacity="0.02" />
                        </linearGradient>
                      </defs>
                      <path d={equitySvg.areaPath} fill="url(#utaEquityFill)" />
                      <polyline
                        fill="none"
                        stroke="#3b82f6"
                        strokeWidth="2"
                        points={equitySvg.polyline}
                      />
                    </svg>
                  </div>
                </section>
              )}

              <section className="rounded-lg border border-border-subtle bg-surface-elevated overflow-hidden">
                <div className="px-4 sm:px-5 py-3 border-b border-border-subtle">
                  <h4 className="text-sm font-semibold text-text-primary">Per-Sleeve Attribution</h4>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[680px] whitespace-nowrap text-xs">
                    <thead className="border-b border-border-subtle text-text-muted">
                      <tr>
                        <th className="px-4 py-2.5 text-left font-medium">Sleeve</th>
                        <th className="px-3 py-2.5 text-right font-medium">Weight</th>
                        <th className="px-3 py-2.5 text-right font-medium">Trades</th>
                        <th className="px-3 py-2.5 text-right font-medium">Win Rate</th>
                        <th className="px-3 py-2.5 text-right font-medium">Gross PnL</th>
                        <th className="px-3 py-2.5 text-right font-medium">Fees</th>
                        <th className="px-3 py-2.5 text-right font-medium">Funding</th>
                        <th className="px-4 py-2.5 text-right font-medium">Net PnL</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border-subtle font-mono tabular-nums">
                      {selectedRun.sleeveAttribution.map((row) => (
                        <tr key={row.sleeveId} className="hover:bg-surface-hover/50">
                          <td className="px-4 py-2.5 font-sans text-text-primary font-medium">
                            {row.sleeveId}{' '}
                            <span className="text-text-muted font-mono text-[11px]">({row.code})</span>
                          </td>
                          <td className="px-3 py-2.5 text-right text-text-secondary">
                            {row.enabled ? `${row.weight.toFixed(2)}x` : 'OFF'}
                          </td>
                          <td className="px-3 py-2.5 text-right text-text-secondary">{row.tradeCount}</td>
                          <td className="px-3 py-2.5 text-right text-text-secondary">{row.winRatePct.toFixed(1)}%</td>
                          <td className="px-3 py-2.5 text-right text-text-secondary">{formatUsd(row.grossPnlUsdt)}</td>
                          <td className="px-3 py-2.5 text-right text-text-muted">{formatFeeUsd(row.feesUsdt)}</td>
                          <td className="px-3 py-2.5 text-right text-text-secondary">{formatUsd(row.fundingUsdt)}</td>
                          <td
                            className={`px-4 py-2.5 text-right font-semibold ${
                              row.netPnlUsdt >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                            }`}
                          >
                            {formatUsd(row.netPnlUsdt)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            </div>
          ) : (
            <div className="rounded-lg border border-border-subtle bg-surface-elevated p-8 text-center space-y-2">
              <p className="text-sm font-medium text-text-primary">No UTA Portfolio Lab runs recorded yet</p>
              <p className="text-xs text-text-muted">
                Run an isolated 7-sleeve simulation above to inspect equity curve, rebalance fees, borrow APR, and per-sleeve attribution.
              </p>
            </div>
          )}
        </div>
      )}

      {/* Explicit Emergency Flatten Confirmation Modal */}
      {flattenConfirmOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="uta-flatten-confirm-title"
          data-testid="uta-flatten-confirm-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget && !flattening) {
              setFlattenConfirmOpen(false);
            }
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
        >
          <div className="w-full max-w-md max-h-[90dvh] overflow-y-auto rounded-lg border border-semantic-red/60 bg-surface-elevated p-5 shadow-xl space-y-4">
            <div className="flex items-start gap-3">
              <ShieldAlert className="h-5 w-5 text-semantic-red shrink-0 mt-0.5" aria-hidden="true" />
              <div className="space-y-1">
                <h3 id="uta-flatten-confirm-title" className="text-sm font-semibold text-text-primary">
                  Confirm Emergency Flatten (Dedicated UTA Subaccount)
                </h3>
                <p className="text-xs text-text-secondary leading-relaxed">
                  Cancels open orders, closes all open linear perpetual positions on the dedicated UTA subaccount, and disables the UTA scheduler.
                </p>
              </div>
            </div>
            <div className="rounded-md border border-border-subtle bg-surface p-3 space-y-1.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="text-text-muted">Dedicated Subaccount</span>
                <span className="font-mono font-semibold text-text-primary">
                  {spec.subaccount.dedicatedSubaccountId}
                  {spec.subaccount.subaccountLabel ? ` (${spec.subaccount.subaccountLabel})` : ''}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-text-muted">Spot BTC Collateral</span>
                <span
                  className={`font-mono font-semibold ${
                    flattenIncludeSpotBtc ? 'text-semantic-red' : 'text-semantic-amber'
                  }`}
                >
                  {flattenIncludeSpotBtc ? 'WILL BE SOLD TO USDT' : 'KEPT UNTOUCHED'}
                </span>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={flattening}
                onClick={() => setFlattenConfirmOpen(false)}
                className="rounded-md border border-border-strong bg-surface px-3.5 py-2 text-xs font-medium text-text-primary hover:bg-surface-hover disabled:opacity-50 min-h-[44px] sm:min-h-[38px]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={flattening}
                data-testid="uta-flatten-confirm-submit-btn"
                onClick={() => void handleEmergencyFlatten()}
                className="rounded-md bg-semantic-red px-3.5 py-2 text-xs font-semibold text-white hover:bg-semantic-red/90 disabled:opacity-50 min-h-[44px] sm:min-h-[38px]"
              >
                {flattening ? 'Flattening...' : 'Confirm Flatten'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
