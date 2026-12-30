import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  Download,
  FlaskConical,
  History,
  KeyRound,
  Layers,
  Play,
  RefreshCw,
  Save,
  ShieldAlert,
  ShieldCheck,
  Trash2,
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
import type { AuthStatus } from '../../shared/schemas/trading';
import type { MutationResult } from '../hooks/useTradingSocket';
import { UtaActionHistoryPanel } from './UtaActionHistoryPanel';

type UtaSubTab = 'sleeves' | 'history' | 'lab' | 'safety';
type UtaDraftSection = 'sleeves' | 'safety' | 'subaccount' | 'lab';

interface UtaPortfolioViewProps {
  onAuthorizedRequest: <T>(
    url: string,
    method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    body?: Record<string, unknown>
  ) => Promise<MutationResult<T>>;
  onAuthorizedGet?: <T>(url: string) => Promise<MutationResult<T>>;
  authStatus?: AuthStatus | null;
  onOpenAuth?: () => void;
  initialSubTab?: UtaSubTab;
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

const SUB_TABS: Array<{
  id: UtaSubTab;
  label: string;
  mobileLabel: string;
  Icon: React.ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
}> = [
  { id: 'sleeves', label: '7 Sleeves', mobileLabel: '7 Sleeves', Icon: Layers },
  { id: 'history', label: 'Action History', mobileLabel: 'History', Icon: History },
  { id: 'lab', label: 'Isolated Lab', mobileLabel: 'Lab', Icon: FlaskConical },
  { id: 'safety', label: 'Subaccount & Safety', mobileLabel: 'Safety', Icon: KeyRound },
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
  if (abs < 0.005) {
    return '$0.00';
  }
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

function escapeCsvCellClient(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function formatCompactUsd(value: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  const abs = Math.abs(safe);
  if (abs < 0.5) return '$0';
  const sign = safe < 0 ? '-' : '';
  if (abs >= 1_000_000) {
    return `${sign}$${(abs / 1_000_000).toFixed(1)}M`;
  }
  if (abs >= 1_000) {
    return `${sign}$${Math.round(abs / 1_000)}k`;
  }
  return `${sign}$${abs.toFixed(0)}`;
}

function formatSignedPct(value: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  const sign = safe > 0 ? '+' : '';
  return `${sign}${safe.toFixed(1)}%`;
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
  initialSubTab = 'sleeves',
}) => {
  const [subTab, setSubTab] = useState<UtaSubTab>(initialSubTab);
  const [historyRefreshSignal, setHistoryRefreshSignal] = useState(0);
  const [state, setState] = useState<UtaPortfolioStateResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [needsAuth, setNeedsAuth] = useState(false);
  const [statusNotice, setStatusNotice] = useState<{
    type: 'ok' | 'error';
    text: string;
  } | null>(null);

  // Local editable drafts for sleeve weights & toggles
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
  const [savingSleeves, setSavingSleeves] = useState(false);
  const [copiedSpec, setCopiedSpec] = useState(false);

  // Subaccount & safety form state
  const [subaccountId, setSubaccountId] = useState('');
  const [subaccountLabel, setSubaccountLabel] = useState('');
  const [bybitUid, setBybitUid] = useState('');
  const [linkedAccountId, setLinkedAccountId] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [apiSecret, setApiSecret] = useState('');
  const [bindingSubaccount, setBindingSubaccount] = useState(false);

  const [targetMode, setTargetMode] = useState<UtaPortfolioMode>('BACKTEST_ONLY');
  const [targetEnabled, setTargetEnabled] = useState(false);
  const [liveConfirmInput, setLiveConfirmInput] = useState('');
  const [probeMmrBuffer, setProbeMmrBuffer] = useState(1.2);
  const [shortCapEnabled, setShortCapEnabled] = useState(true);
  const [shortCapEquityThreshold, setShortCapEquityThreshold] = useState(5_000_000);
  const [shortCapMaxPerSlot, setShortCapMaxPerSlot] = useState(350_000);
  const [savingSafety, setSavingSafety] = useState(false);
  const [evaluatingPaper, setEvaluatingPaper] = useState(false);
  const [fetchingPrem, setFetchingPrem] = useState(false);
  const [flattening, setFlattening] = useState(false);
  const [flattenIncludeSpotBtc, setFlattenIncludeSpotBtc] = useState(false);
  const [flattenConfirmOpen, setFlattenConfirmOpen] = useState(false);

  // Lab runner state
  const [labDataSourceMode, setLabDataSourceMode] = useState<UtaLabDataSourceMode>('BYBIT_REAL');
  const [labInitialEquity, setLabInitialEquity] = useState(2000);
  const [labDays, setLabDays] = useState(180);
  const [labRebalFeeBps, setLabRebalFeeBps] = useState(10);
  const [labBorrowAprPct, setLabBorrowAprPct] = useState(12);
  const [labRunning, setLabRunning] = useState(false);
  const [selectedRun, setSelectedRun] = useState<UtaLabRunDetail | null>(null);

  const hasLoadedInitialRunRef = useRef(false);
  const stateSeqRef = useRef(0);
  const stateAbortRef = useRef<AbortController | null>(null);
  const runSeqRef = useRef(0);
  const runAbortRef = useRef<AbortController | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const dirtySectionsRef = useRef<Record<UtaDraftSection, boolean>>({
    sleeves: false,
    safety: false,
    subaccount: false,
    lab: false,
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
        if (signal.aborted) {
          return { ok: false, aborted: true };
        }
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

      if (shouldSync('safety')) {
        setTargetMode(data.spec.mode);
        setTargetEnabled(data.spec.enabled);
        setProbeMmrBuffer(data.spec.sleeves.TREND_L.probeMmrBufferMult);
        setShortCapEnabled(data.spec.altcoinShortCapacityCap.enabled);
        setShortCapEquityThreshold(data.spec.altcoinShortCapacityCap.activateAboveEquityUsdt);
        setShortCapMaxPerSlot(data.spec.altcoinShortCapacityCap.maxNotionalPerSlotUsdt);
        dirtySectionsRef.current.safety = false;
      }

      if (shouldSync('lab')) {
        setLabRebalFeeBps(data.spec.rebalanceFeeBps);
        setLabBorrowAprPct(data.spec.usdtBorrowAprPct);
        dirtySectionsRef.current.lab = false;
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
    },
    []
  );

  const fetchUtaState = useCallback(async () => {
    if (authStatus?.configured && !authStatus.authenticated) {
      stateSeqRef.current += 1;
      stateAbortRef.current?.abort();
      runSeqRef.current += 1;
      runAbortRef.current?.abort();
      hasLoadedInitialRunRef.current = false;
      setState(null);
      setSelectedRun(null);
      setNeedsAuth(true);
      setLoading(false);
      return;
    }
    const seq = ++stateSeqRef.current;
    stateAbortRef.current?.abort();
    const controller = new AbortController();
    stateAbortRef.current = controller;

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
      }
    }
  }, [authorizedGetJson, syncDraftsFromState, authStatus?.configured, authStatus?.authenticated]);

  useEffect(() => {
    void fetchUtaState();
  }, [fetchUtaState]);

  const draftGrossTarget = useMemo(() => {
    return SLEEVE_ORDER.reduce((sum, id) => {
      if (!draftToggles[id]) return sum;
      const raw = draftWeightInputs[id];
      const parsed = raw.trim() === '' ? 0 : parseFloat(raw);
      return sum + (Number.isFinite(parsed) ? parsed : 0);
    }, 0);
  }, [draftToggles, draftWeightInputs]);

  const sleevesDirty = useMemo(() => {
    if (!state) return false;
    return SLEEVE_ORDER.some((id) => {
      const raw = draftWeightInputs[id];
      if (raw.trim() === '') return true;
      const parsed = parseFloat(raw);
      return (
        draftToggles[id] !== state.spec.sleeves[id].enabled ||
        !Number.isFinite(parsed) ||
        Math.abs(parsed - state.spec.sleeves[id].weight) > 1e-6
      );
    });
  }, [draftToggles, draftWeightInputs, state]);

  const handleSaveSleeves = async () => {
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

    setSavingSleeves(true);
    setStatusNotice(null);
    const res = await onAuthorizedRequest<UtaPortfolioStateResponse>(
      '/api/uta-portfolio/config',
      'PATCH',
      {
        sleeveToggles: draftToggles,
        sleeveWeights: parsedWeights,
      }
    );
    setSavingSleeves(false);
    if (res.ok && res.data) {
      setState(res.data);
      syncDraftsFromState(res.data, ['sleeves']);
      setStatusNotice({
        type: 'ok',
        text: `Saved 7-sleeve configuration (Gross Target: ${res.data.computedGrossTarget.toFixed(2)}x).`,
      });
    } else if (!res.needsAuth) {
      setStatusNotice({
        type: 'error',
        text: res.error ?? 'Failed to save sleeve configuration',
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
        text: `Exported ${filename} (Gross Target ${portable.grossTargetLeverage.toFixed(2)}x — subaccount credentials omitted).`,
      });
    } catch (err) {
      setStatusNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to export portfolio strategy JSON',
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
          : `Exported ${run.id}.portfolio.json (legacy run without stored snapshot — non-weight parameters reflect current spec).`,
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
        text: `Copied portable ${portable.schemaVersion} JSON to clipboard (subaccount credentials omitted).`,
      });
    } catch (err) {
      setStatusNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Clipboard copy unavailable — use Export JSON instead',
      });
    }
  };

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
      setStatusNotice({
        type: 'error',
        text: res.error ?? 'Subaccount binding refused',
      });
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
      syncDraftsFromState(res.data, ['subaccount', 'safety']);
      setApiKey('');
      setApiSecret('');
      setStatusNotice({
        type: 'ok',
        text: 'Unbound dedicated subaccount and reverted mode out of LIVE.',
      });
    } else if (!res.needsAuth) {
      setStatusNotice({ type: 'error', text: res.error ?? 'Failed to unbind subaccount' });
    }
  };

  const handleSaveSafetyConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSafety(true);
    setStatusNotice(null);
    const payload: Record<string, unknown> = {
      mode: targetMode,
      enabled: targetMode === 'BACKTEST_ONLY' ? false : targetEnabled,
      probeMmrBufferMult: probeMmrBuffer,
      altcoinShortCapacityCap: {
        enabled: shortCapEnabled,
        activateAboveEquityUsdt: shortCapEquityThreshold,
        maxNotionalPerSlotUsdt: shortCapMaxPerSlot,
      },
    };
    if (targetMode === 'LIVE') {
      payload.confirmationText = liveConfirmInput.trim();
    }
    const res = await onAuthorizedRequest<UtaPortfolioStateResponse>(
      '/api/uta-portfolio/config',
      'PATCH',
      payload
    );
    setSavingSafety(false);
    if (res.ok && res.data) {
      setState(res.data);
      syncDraftsFromState(res.data, ['safety']);
      setLiveConfirmInput('');
      setStatusNotice({
        type: 'ok',
        text: `Updated runtime safety controls (Mode: ${res.data.spec.mode}, Enabled: ${res.data.spec.enabled ? 'Yes' : 'No'}).`,
      });
    } else if (!res.needsAuth) {
      setStatusNotice({
        type: 'error',
        text: res.error ?? 'Safety gate rejected configuration change',
      });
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
        text: `Evaluated isolated paper rebalance snapshot ($${res.data.runtime.paperEquityUsdt.toLocaleString()}).`,
      });
    } else if (!res.needsAuth) {
      setStatusNotice({ type: 'error', text: res.error ?? 'Paper evaluation failed' });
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
        setStatusNotice({
          type: 'error',
          text: res.error ?? 'Emergency flatten failed',
        });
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
            Sign in to view and manage the isolated UTA 7-Engine Portfolio, backtest runs, and
            subaccount settings.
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

  if (!state) return null;

  const { spec, runtime } = state;

  return (
    <div className="space-y-5" data-testid="uta-portfolio-view">
      {/* Header & Isolation Summary */}
      <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4 sm:p-5 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-start lg:justify-between gap-4">
          <div className="space-y-1 min-w-0">
            <div className="text-xs text-text-muted font-mono flex flex-wrap items-center gap-x-2 gap-y-1">
              <span>{spec.schemaVersion}</span>
              <span aria-hidden="true">·</span>
              <span>{spec.strategySlug}</span>
              <span aria-hidden="true">·</span>
              <span>{spec.runId}</span>
            </div>
            <h2 className="text-lg font-semibold text-text-primary tracking-tight">
              {spec.strategyName}
            </h2>
            <p className="text-xs text-text-secondary max-w-3xl">
              Separate 7-sleeve portfolio engine with daily 00:00 UTC rebalance, isolated{' '}
              <span className="font-mono text-text-primary">uta_portfolio_*</span> tables, and zero
              impact on live strategy{' '}
              <span className="font-mono text-text-primary">{PROTECTED_LIVE_RUN_ID}</span>.
            </p>
          </div>

          <div className="w-full lg:w-auto shrink-0">
            <div
              role="tablist"
              aria-label="UTA Portfolio sections"
              className="grid grid-cols-2 sm:inline-flex w-full sm:w-auto items-center gap-1 rounded-lg bg-surface p-1 border border-border-subtle"
            >
              {SUB_TABS.map(({ id, label, mobileLabel, Icon }) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={subTab === id}
                  onClick={() => setSubTab(id)}
                  className={`inline-flex items-center justify-center gap-1.5 rounded-md px-2 sm:px-3 py-1.5 text-[11px] sm:text-xs font-medium transition-colors whitespace-nowrap min-h-[36px] ${
                    subTab === id
                      ? 'bg-accent-primary text-white'
                      : 'text-text-secondary hover:text-text-primary hover:bg-surface-hover'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden={true} />
                  {mobileLabel === label ? (
                    <span>{label}</span>
                  ) : (
                    <>
                      <span className="sm:hidden">{mobileLabel}</span>
                      <span className="hidden sm:inline">{label}</span>
                    </>
                  )}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Mandatory Cross-Margin & Uncapped SL Risk Notice */}
        <div
          role="alert"
          data-testid="uta-risk-banner"
          className="rounded-md border border-semantic-amber/40 bg-semantic-amber-muted/35 px-3.5 py-2.5 text-xs text-text-primary flex items-start gap-2.5"
        >
          <ShieldAlert className="h-4 w-4 text-semantic-amber shrink-0 mt-0.5" aria-hidden="true" />
          <div className="space-y-0.5">
            <p className="font-semibold text-semantic-amber">
              Risk Notice: CROSS Margin Sleeves &amp; Uncapped Stop-Loss Exposure
            </p>
            <p className="text-text-secondary leading-relaxed">
              <strong className="text-text-primary">IDLS-v3</strong>,{' '}
              <strong className="text-text-primary">PFADE</strong>,{' '}
              <strong className="text-text-primary">FLSH_R2</strong>, and{' '}
              <strong className="text-text-primary">FLSH_Z25</strong> execute on{' '}
              <strong className="text-semantic-amber">CROSS margin</strong>.{' '}
              <strong className="text-text-primary">XS_14d</strong> and{' '}
              <strong className="text-text-primary">Spot BTC</strong> carry{' '}
              <strong className="text-semantic-amber">no per-coin stop-loss</strong>. Dedicated
              Bybit subaccount isolation is mandatory before enabling LIVE mode.
            </p>
          </div>
        </div>

        {/* 4-Column KPI Strip */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 pt-1">
          <div className="rounded-md border border-border-subtle bg-surface px-3.5 py-3">
            <div className="text-[11px] text-text-muted">Active Gross Target</div>
            <div className="mt-1 flex items-baseline justify-between gap-2">
              <span
                className="font-mono text-lg font-semibold tabular-nums text-text-primary"
                data-testid="uta-gross-target"
              >
                {draftGrossTarget.toFixed(2)}x
              </span>
              <span className="font-mono text-[11px] text-text-muted">
                {SLEEVE_ORDER.filter((id) => draftToggles[id]).length}/7 sleeves on
              </span>
            </div>
          </div>

          <div className="rounded-md border border-border-subtle bg-surface px-3.5 py-3">
            <div className="text-[11px] text-text-muted">Runtime Mode &amp; Subaccount</div>
            <div className="mt-1 flex items-baseline justify-between gap-2">
              <span
                className={`font-mono text-sm font-semibold ${
                  spec.mode === 'LIVE'
                    ? 'text-semantic-red'
                    : spec.mode === 'PAPER'
                      ? 'text-semantic-amber'
                      : 'text-text-primary'
                }`}
                data-testid="uta-runtime-mode"
              >
                {spec.mode} · {spec.enabled ? 'ENABLED' : 'DISABLED'}
              </span>
              <span
                data-testid="uta-scheduler-badge"
                className={`font-mono text-[10px] font-semibold px-1.5 py-0.5 rounded border ${
                  runtime.schedulerRunning
                    ? 'border-semantic-green/40 bg-semantic-green-muted/30 text-semantic-green'
                    : 'border-border-strong bg-surface-elevated text-text-muted'
                }`}
              >
                {runtime.schedulerRunning ? 'SCHED ON' : 'SCHED IDLE'}
              </span>
            </div>
            <div className="mt-0.5 text-[11px] text-text-muted truncate">
              {spec.subaccount.dedicatedSubaccountId
                ? `Subaccount: ${spec.subaccount.subaccountLabel}`
                : 'No dedicated subaccount bound'}
            </div>
          </div>

          <div className="rounded-md border border-border-subtle bg-surface px-3.5 py-3">
            <div className="text-[11px] text-text-muted">Daily 00:00 UTC Costs &amp; Caps</div>
            <div className="mt-1 font-mono text-sm font-semibold tabular-nums text-text-primary">
              {spec.rebalanceFeeBps} bps rebal · {spec.usdtBorrowAprPct}% borrow APR
            </div>
            <div className="mt-0.5 text-[11px] text-text-muted font-mono tabular-nums">
              Short cap:{' '}
              {spec.altcoinShortCapacityCap.enabled
                ? `${formatCompactUsd(spec.altcoinShortCapacityCap.maxNotionalPerSlotUsdt)}/slot > ${formatCompactUsd(spec.altcoinShortCapacityCap.activateAboveEquityUsdt)}`
                : 'Off'}
            </div>
          </div>

          <div className="rounded-md border border-border-subtle bg-surface px-3.5 py-3">
            <div className="text-[11px] text-text-muted">
              Reference ({spec.benchmark.dataSource}, $2k start)
            </div>
            <div className="mt-1 font-mono text-sm font-semibold tabular-nums text-semantic-green">
              {formatUsd(spec.benchmark.finalEquityUsdt)} · +{spec.benchmark.cagrPct.toFixed(1)}% CAGR
            </div>
            <div className="mt-0.5 text-[11px] text-text-muted font-mono tabular-nums">
              Sharpe {spec.benchmark.sharpe.toFixed(2)} · Max DD {spec.benchmark.maxDrawdownPct.toFixed(1)}% ·{' '}
              {spec.benchmark.positiveYearsLabel}
            </div>
          </div>
        </div>
      </section>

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
            className="text-text-secondary hover:text-text-primary text-xs underline"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* TAB 1: 7-SLEEVE MATRIX */}
      {subTab === 'sleeves' && (
        <section className="rounded-lg border border-border-subtle bg-surface-elevated">
          <div className="px-4 sm:px-5 py-3.5 border-b border-border-subtle flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-text-primary">
                7-Sleeve Portfolio Configuration (BY_FULL_INV_D)
              </h3>
              <p className="text-xs text-text-muted mt-0.5">
                Toggle any sleeve independently or adjust target weight. Trend_L local leverage
                (28x/22x) stays strictly inside this engine.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={handleExportStrategyJson}
                data-testid="uta-export-strategy-btn"
                className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-primary hover:bg-surface-hover transition-colors whitespace-nowrap min-h-[38px]"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Export JSON</span>
              </button>
              <button
                type="button"
                onClick={() => void handleCopyStrategyJson()}
                data-testid="uta-copy-strategy-btn"
                className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover transition-colors whitespace-nowrap min-h-[38px]"
              >
                {copiedSpec ? (
                  <Check className="h-3.5 w-3.5 text-semantic-green" aria-hidden="true" />
                ) : (
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>{copiedSpec ? 'Copied' : 'Copy JSON'}</span>
              </button>
              <button
                type="button"
                disabled={!sleevesDirty || savingSleeves}
                onClick={() => void handleSaveSleeves()}
                data-testid="uta-save-sleeves-btn"
                className="inline-flex items-center justify-center gap-1.5 rounded-md bg-accent-primary px-4 py-2 text-xs font-semibold text-white hover:bg-accent-primary-hover disabled:opacity-45 transition-colors whitespace-nowrap min-h-[38px]"
              >
                <Save className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{savingSleeves ? 'Saving...' : 'Save Sleeve Changes'}</span>
              </button>
            </div>
          </div>

          <div className="divide-y divide-border-subtle">
            {SLEEVE_ORDER.map((id) => {
              const sleeve = spec.sleeves[id];
              const enabled = draftToggles[id];
              const hasCriticalWarning = sleeve.warnings.some((w) => w.severity === 'CRITICAL');

              return (
                <div
                  key={id}
                  data-testid={`uta-sleeve-row-${id}`}
                  className={`px-4 sm:px-5 py-4 transition-colors ${
                    enabled ? 'bg-transparent' : 'bg-surface/60 opacity-75'
                  }`}
                >
                  <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4">
                    <div className="space-y-1.5 min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                        <span className="text-sm font-semibold text-text-primary">
                          {sleeve.displayName}
                        </span>
                        <span className="text-xs font-mono text-text-muted">
                          {sleeve.timeframe} · {sleeve.direction} ·{' '}
                          <span
                            className={
                              sleeve.marginMode === 'CROSS'
                                ? 'text-semantic-amber font-medium'
                                : 'text-text-secondary'
                            }
                          >
                            {sleeve.marginMode}
                            {id === 'TREND_L' ? ' (12% cap)' : ''}
                          </span>{' '}
                          ·{' '}
                          <span
                            className={
                              !sleeve.hasPerCoinSl
                                ? 'text-semantic-amber font-medium'
                                : 'text-text-secondary'
                            }
                          >
                            {sleeve.hasPerCoinSl ? 'Per-coin SL' : 'No per-coin SL'}
                          </span>
                        </span>
                      </div>

                      <p className="text-xs text-text-secondary leading-relaxed">
                        {getSleeveSummaryText(id)}
                      </p>

                      {/* Explicit Sleeve Warning Badges */}
                      {sleeve.warnings.length > 0 && (
                        <div className="pt-1 flex flex-wrap gap-2">
                          {sleeve.warnings.map((w) => (
                            <div
                              key={w.code}
                              data-testid={`uta-warning-${id}-${w.code}`}
                              className={`inline-flex items-center gap-1.5 rounded border px-2.5 py-1 text-[11px] font-medium ${
                                w.severity === 'CRITICAL'
                                  ? 'border-semantic-red/50 bg-semantic-red-muted/40 text-semantic-red'
                                  : 'border-semantic-amber/40 bg-semantic-amber-muted/30 text-semantic-amber'
                              }`}
                              title={w.detail}
                            >
                              <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                              <span>{w.label}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="flex items-center gap-3 shrink-0">
                      <label className="flex flex-col gap-1 text-[11px] text-text-muted">
                        <span>Weight (x)</span>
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
                            setDraftWeightInputs((prev) => ({
                              ...prev,
                              [id]: raw,
                            }));
                          }}
                          className="w-24 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 font-mono text-xs tabular-nums text-text-primary focus:border-accent-primary focus:outline-none min-h-[36px]"
                        />
                      </label>

                      <div className="flex flex-col gap-1 text-[11px] text-text-muted">
                        <span>State</span>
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
                          className={`rounded-md border px-3 py-1.5 text-xs font-mono font-semibold transition-colors min-h-[36px] min-w-[78px] ${
                            enabled
                              ? hasCriticalWarning
                                ? 'border-semantic-amber/50 bg-semantic-amber-muted/40 text-semantic-amber hover:bg-semantic-amber-muted/60'
                                : 'border-semantic-green/50 bg-semantic-green-muted/40 text-semantic-green hover:bg-semantic-green-muted/60'
                              : 'border-border-strong bg-surface text-text-muted hover:text-text-primary'
                          }`}
                        >
                          {enabled ? 'ON' : 'OFF'}
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* TAB 2: ISOLATED LAB BACKTEST RUNNER */}
      {subTab === 'lab' && (
        <div className="space-y-5">
          <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4 sm:p-5">
            <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
              <div>
                <h3 className="text-sm font-semibold text-text-primary">
                  Isolated 7-Sleeve UTA Portfolio Lab Backtest
                </h3>
                <p className="text-xs text-text-muted mt-0.5">
                  Strict causal execution (close[t-1] to open[t]), stop-first intrabar fills,
                  daily 00:00 UTC rebalance fee, and USDT borrow APR. Writes strictly to{' '}
                  <span className="font-mono">uta_portfolio_runs</span>.
                </p>
              </div>
              <form
                onSubmit={(e) => void handleRunLabBacktest(e)}
                className="grid grid-cols-2 sm:grid-cols-6 gap-2.5 items-end w-full lg:w-auto"
              >
                <label className="col-span-2 sm:col-span-1 flex flex-col gap-1 text-[11px] text-text-muted">
                  <span>Data Source</span>
                  <select
                    aria-label="UTA Lab Data Source Mode"
                    data-testid="uta-lab-datasource-select"
                    value={labDataSourceMode}
                    onChange={(e) => setLabDataSourceMode(e.target.value as UtaLabDataSourceMode)}
                    className="rounded-md border border-border-strong bg-surface px-2.5 py-1.5 font-mono text-xs text-text-primary min-h-[38px]"
                  >
                    <option value="BYBIT_REAL">BYBIT_REAL (Live V5)</option>
                    <option value="SYNTHETIC_DEMO">SYNTHETIC_DEMO</option>
                  </select>
                </label>
                <label className="flex flex-col gap-1 text-[11px] text-text-muted">
                  <span>Start Equity ($)</span>
                  <input
                    type="number"
                    min="100"
                    step="100"
                    value={labInitialEquity}
                    onChange={(e) => handleFiniteNumberChange(e, setLabInitialEquity)}
                    className="rounded-md border border-border-strong bg-surface px-2.5 py-1.5 font-mono text-xs tabular-nums text-text-primary min-h-[38px]"
                  />
                </label>
                <label className="flex flex-col gap-1 text-[11px] text-text-muted">
                  <span>Horizon (Days)</span>
                  <input
                    type="number"
                    min="30"
                    max="730"
                    value={labDays}
                    onChange={(e) => handleFiniteNumberChange(e, setLabDays)}
                    className="rounded-md border border-border-strong bg-surface px-2.5 py-1.5 font-mono text-xs tabular-nums text-text-primary min-h-[38px]"
                  />
                </label>
                <label className="flex flex-col gap-1 text-[11px] text-text-muted">
                  <span>Rebal Fee (bps)</span>
                  <input
                    type="number"
                    min="0"
                    max="100"
                    step="1"
                    value={labRebalFeeBps}
                    onChange={(e) => {
                      dirtySectionsRef.current.lab = true;
                      handleFiniteNumberChange(e, setLabRebalFeeBps);
                    }}
                    className="rounded-md border border-border-strong bg-surface px-2.5 py-1.5 font-mono text-xs tabular-nums text-text-primary min-h-[38px]"
                  />
                </label>
                <label className="flex flex-col gap-1 text-[11px] text-text-muted">
                  <span>Borrow APR (%)</span>
                  <input
                    type="number"
                    min="0"
                    max="100"
                    step="0.5"
                    value={labBorrowAprPct}
                    onChange={(e) => {
                      dirtySectionsRef.current.lab = true;
                      handleFiniteNumberChange(e, setLabBorrowAprPct);
                    }}
                    className="rounded-md border border-border-strong bg-surface px-2.5 py-1.5 font-mono text-xs tabular-nums text-text-primary min-h-[38px]"
                  />
                </label>
                <button
                  type="submit"
                  disabled={labRunning}
                  data-testid="uta-run-backtest-btn"
                  className="col-span-2 sm:col-span-1 inline-flex items-center justify-center gap-1.5 rounded-md bg-accent-primary px-4 py-2 text-xs font-semibold text-white hover:bg-accent-primary-hover disabled:opacity-50 transition-colors whitespace-nowrap min-h-[38px]"
                >
                  <Play className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{labRunning ? 'Running...' : 'Run Backtest'}</span>
                </button>
              </form>
            </div>
            {labDataSourceMode === 'BYBIT_REAL' && (
              <p
                data-testid="uta-bybit-real-scope-note"
                className="mt-3 pt-2.5 border-t border-border-subtle text-[11px] text-text-muted leading-relaxed"
              >
                <span className="font-semibold text-text-secondary">BYBIT_REAL scope:</span>{' '}
                Runs on up to 20 active Bybit perps (survivorship-biased; no delisted coins) for
                live-pipeline validation rather than reproducing the full multi-year Colab{' '}
                <span className="font-mono">BY_FULL_INV_D</span> benchmark.
              </p>
            )}
          </section>

          {selectedRun ? (
            <div className="space-y-5" data-testid="uta-lab-results">
              {/* Run Metrics Grid */}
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

              {/* Equity Curve SVG */}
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
                          title={
                            selectedRun.dataSourceMode === 'BYBIT_REAL'
                              ? 'Runs on up to 20 active Bybit perps (survivorship-biased; no delisted coins) for live-pipeline validation rather than reproducing the full multi-year Colab BY_FULL_INV_D benchmark.'
                              : 'Deterministic synthetic demo dataset (NOT real Bybit history).'
                          }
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
                        {equitySvg.startDate} to {equitySvg.endDate} · Low{' '}
                        {formatUsd(equitySvg.minVal)} · Peak {formatUsd(equitySvg.maxVal)}
                        {selectedRun.dataSourceNote ? ` · ${selectedRun.dataSourceNote}` : ''}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleExportRunSpec(selectedRun)}
                        className="inline-flex items-center gap-1.5 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-medium text-text-primary hover:bg-surface-hover transition-colors whitespace-nowrap min-h-[34px]"
                      >
                        <Download className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Export Spec</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleExportRunTradesCsv(selectedRun)}
                        className="inline-flex items-center gap-1.5 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover transition-colors whitespace-nowrap min-h-[34px]"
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

              {/* Per-Sleeve Attribution Table */}
              <section className="rounded-lg border border-border-subtle bg-surface-elevated overflow-hidden">
                <div className="px-4 sm:px-5 py-3 border-b border-border-subtle">
                  <h4 className="text-sm font-semibold text-text-primary">
                    Per-Sleeve Attribution
                  </h4>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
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
                            <span className="text-text-muted font-mono text-[11px]">
                              ({row.code})
                            </span>
                          </td>
                          <td className="px-3 py-2.5 text-right text-text-secondary">
                            {row.enabled ? `${row.weight.toFixed(2)}x` : 'OFF'}
                          </td>
                          <td className="px-3 py-2.5 text-right text-text-secondary">
                            {row.tradeCount}
                          </td>
                          <td className="px-3 py-2.5 text-right text-text-secondary">
                            {row.winRatePct.toFixed(1)}%
                          </td>
                          <td className="px-3 py-2.5 text-right text-text-secondary">
                            {formatUsd(row.grossPnlUsdt)}
                          </td>
                          <td className="px-3 py-2.5 text-right text-text-muted">
                            {formatFeeUsd(row.feesUsdt)}
                          </td>
                          <td className="px-3 py-2.5 text-right text-text-secondary">
                            {formatUsd(row.fundingUsdt)}
                          </td>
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
              <p className="text-sm font-medium text-text-primary">
                No UTA Portfolio Lab runs recorded yet
              </p>
              <p className="text-xs text-text-muted">
                Run an isolated 7-sleeve simulation above to inspect equity curve, rebalance fees,
                borrow APR, and per-sleeve attribution.
              </p>
            </div>
          )}
        </div>
      )}

      {/* TAB 3: DEDICATED SUBACCOUNT & LIVE SAFETY */}
      {subTab === 'safety' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {/* Dedicated Subaccount Isolation Panel */}
          <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4 sm:p-5 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-text-primary">
                  Dedicated Bybit Subaccount Binding
                </h3>
                <p className="text-xs text-text-muted mt-0.5">
                  Required before LIVE mode. Accounts running{' '}
                  <span className="font-mono text-text-secondary">{PROTECTED_LIVE_RUN_ID}</span>{' '}
                  are strictly blocked.
                </p>
              </div>
              {spec.subaccount.dedicatedSubaccountId && (
                <button
                  type="button"
                  disabled={bindingSubaccount}
                  onClick={() => void handleUnbindSubaccount()}
                  className="inline-flex items-center gap-1 rounded-md border border-semantic-red/40 px-2.5 py-1.5 text-xs text-semantic-red hover:bg-semantic-red-muted/30"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Unbind</span>
                </button>
              )}
            </div>

            {!runtime.encryptionKeyConfigured && (
              <div
                data-testid="uta-encryption-warning"
                className="rounded-md border border-semantic-red/50 bg-semantic-red-muted/30 px-3.5 py-2.5 text-xs text-semantic-red flex items-start gap-2"
              >
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                <div>
                  <span className="font-semibold">Fail-Closed Encryption Active:</span> Neither{' '}
                  <span className="font-mono">ACCOUNT_ENCRYPTION_KEY</span> nor{' '}
                  <span className="font-mono">APP_AUTH_SECRET</span> is set. Configure one before
                  binding API keys or enabling LIVE mode.
                </div>
              </div>
            )}

            {spec.subaccount.dedicatedSubaccountId && (
              <div className="rounded-md border border-semantic-green/40 bg-semantic-green-muted/25 px-3.5 py-2.5 text-xs space-y-1">
                <div className="flex items-center gap-1.5 font-semibold text-semantic-green">
                  <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                  <span>Dedicated Subaccount Bound</span>
                </div>
                <div className="font-mono text-text-secondary">
                  {spec.subaccount.subaccountLabel} ({spec.subaccount.dedicatedSubaccountId})
                  {spec.subaccount.apiKeyMasked ? ` · Key ${spec.subaccount.apiKeyMasked}` : ''}
                </div>
              </div>
            )}

            {/* Existing ApexSleeve Account Protection Status */}
            {state.availableSubaccounts.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[11px] font-medium text-text-muted">
                  Existing ApexSleeve Accounts (Protection Check)
                </div>
                <div className="divide-y divide-border-subtle rounded-md border border-border-subtle bg-surface">
                  {state.availableSubaccounts.map((acct) => (
                    <div
                      key={acct.id}
                      className="px-3 py-2 flex items-center justify-between gap-2 text-xs"
                    >
                      <div className="min-w-0">
                        <span className="font-medium text-text-primary">{acct.name}</span>
                        <span className="ml-2 font-mono text-[11px] text-text-muted">
                          {acct.id} · {acct.mode}
                        </span>
                      </div>
                      {acct.blockedReason ? (
                        <span
                          className="text-[11px] font-medium text-semantic-red shrink-0"
                          title={acct.blockedReason}
                        >
                          Protected (Blocked)
                        </span>
                      ) : (
                        <span className="text-[11px] font-medium text-semantic-green shrink-0">
                          Eligible
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            <form onSubmit={(e) => void handleBindSubaccount(e)} className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="flex flex-col gap-1 text-xs text-text-secondary">
                  <span>Dedicated Subaccount ID</span>
                  <input
                    type="text"
                    required
                    placeholder="e.g. bybit-sub-uta-full7"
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
                    placeholder="e.g. UTA Full7 Isolated Sub"
                    value={subaccountLabel}
                    onChange={(e) => {
                      dirtySectionsRef.current.subaccount = true;
                      setSubaccountLabel(e.target.value);
                    }}
                    className="rounded-md border border-border-strong bg-surface px-3 py-2 text-xs text-text-primary min-h-[38px]"
                  />
                </label>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="flex flex-col gap-1 text-xs text-text-secondary">
                  <span>Bybit Subaccount UID (optional)</span>
                  <input
                    type="text"
                    placeholder="Numeric subaccount UID"
                    value={bybitUid}
                    onChange={(e) => {
                      dirtySectionsRef.current.subaccount = true;
                      setBybitUid(e.target.value);
                    }}
                    className="rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono text-text-primary min-h-[38px]"
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs text-text-secondary">
                  <span>Link Existing Account (optional)</span>
                  <select
                    value={linkedAccountId}
                    onChange={(e) => {
                      dirtySectionsRef.current.subaccount = true;
                      setLinkedAccountId(e.target.value);
                    }}
                    className="rounded-md border border-border-strong bg-surface px-3 py-2 text-xs text-text-primary min-h-[38px]"
                  >
                    <option value="">Standalone API key (recommended)</option>
                    {state.availableSubaccounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name} ({a.blockedReason ? 'Protected' : a.mode})
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="flex flex-col gap-1 text-xs text-text-secondary">
                  <span>Dedicated API Key</span>
                  <input
                    type="password"
                    autoComplete="off"
                    placeholder="Encrypted at rest on server"
                    value={apiKey}
                    onChange={(e) => {
                      dirtySectionsRef.current.subaccount = true;
                      setApiKey(e.target.value);
                    }}
                    className="rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono text-text-primary min-h-[38px]"
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs text-text-secondary">
                  <span>Dedicated API Secret</span>
                  <input
                    type="password"
                    autoComplete="off"
                    placeholder="Encrypted at rest on server"
                    value={apiSecret}
                    onChange={(e) => {
                      dirtySectionsRef.current.subaccount = true;
                      setApiSecret(e.target.value);
                    }}
                    className="rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono text-text-primary min-h-[38px]"
                  />
                </label>
              </div>

              <button
                type="submit"
                disabled={bindingSubaccount}
                data-testid="uta-bind-subaccount-btn"
                className="inline-flex items-center justify-center gap-1.5 rounded-md bg-accent-primary px-4 py-2 text-xs font-semibold text-white hover:bg-accent-primary-hover disabled:opacity-50 min-h-[38px]"
              >
                <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{bindingSubaccount ? 'Binding...' : 'Bind Dedicated Subaccount'}</span>
              </button>
            </form>
          </section>

          {/* Runtime Mode, Probe MMR Buffer & Altcoin Short Capacity Cap */}
          <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4 sm:p-5 space-y-4">
            <div>
              <h3 className="text-sm font-semibold text-text-primary">
                Runtime Mode &amp; Live Safety Guards
              </h3>
              <p className="text-xs text-text-muted mt-0.5">
                Defaults to BACKTEST_ONLY (disabled at startup). Configure Trend_L probe MMR buffer
                and altcoin short slot capacity cap.
              </p>
            </div>

            <form onSubmit={(e) => void handleSaveSafetyConfig(e)} className="space-y-3.5">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="flex flex-col gap-1 text-xs text-text-secondary">
                  <span>Engine Mode</span>
                  <select
                    aria-label="UTA Engine Mode"
                    value={targetMode}
                    onChange={(e) => {
                      dirtySectionsRef.current.safety = true;
                      setTargetMode(e.target.value as UtaPortfolioMode);
                    }}
                    className="rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono text-text-primary min-h-[38px]"
                  >
                    <option value="BACKTEST_ONLY">BACKTEST_ONLY (Disabled)</option>
                    <option value="PAPER">PAPER (Isolated Simulation)</option>
                    <option value="LIVE">LIVE (Dedicated Subaccount Required)</option>
                  </select>
                </label>

                <label className="flex flex-col gap-1 text-xs text-text-secondary">
                  <span>Runtime Enabled</span>
                  <button
                    type="button"
                    disabled={targetMode === 'BACKTEST_ONLY'}
                    onClick={() => {
                      dirtySectionsRef.current.safety = true;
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

              <div className="pt-2 border-t border-border-subtle space-y-3">
                <label className="flex flex-col gap-1 text-xs text-text-secondary">
                  <span>Trend_L Probe MMR Buffer (u1..u3 min SL distance multiplier)</span>
                  <input
                    type="number"
                    min="1.0"
                    max="5.0"
                    step="0.1"
                    value={probeMmrBuffer}
                    onChange={(e) => {
                      dirtySectionsRef.current.safety = true;
                      handleFiniteNumberChange(e, setProbeMmrBuffer);
                    }}
                    className="rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono tabular-nums text-text-primary min-h-[38px]"
                  />
                </label>

                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-text-primary">
                    Optional Altcoin Short Capacity Cap
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      dirtySectionsRef.current.safety = true;
                      setShortCapEnabled((v) => !v);
                    }}
                    className={`rounded border px-2.5 py-1 text-[11px] font-mono font-semibold ${
                      shortCapEnabled
                        ? 'border-semantic-green/50 bg-semantic-green-muted/35 text-semantic-green'
                        : 'border-border-strong bg-surface text-text-muted'
                    }`}
                  >
                    {shortCapEnabled ? 'CAP ON' : 'CAP OFF'}
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="flex flex-col gap-1 text-xs text-text-secondary">
                    <span>Activate Above Equity ($)</span>
                    <input
                      type="number"
                      min="0"
                      step="500000"
                      value={shortCapEquityThreshold}
                      onChange={(e) => {
                        dirtySectionsRef.current.safety = true;
                        handleFiniteNumberChange(e, setShortCapEquityThreshold);
                      }}
                      className="rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono tabular-nums text-text-primary min-h-[38px]"
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-xs text-text-secondary">
                    <span>Max Altcoin Short / Slot ($)</span>
                    <input
                      type="number"
                      min="1000"
                      step="25000"
                      value={shortCapMaxPerSlot}
                      onChange={(e) => {
                        dirtySectionsRef.current.safety = true;
                        handleFiniteNumberChange(e, setShortCapMaxPerSlot);
                      }}
                      className="rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono tabular-nums text-text-primary min-h-[38px]"
                    />
                  </label>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="submit"
                  disabled={savingSafety}
                  data-testid="uta-save-safety-btn"
                  className="inline-flex items-center justify-center gap-1.5 rounded-md bg-accent-primary px-4 py-2 text-xs font-semibold text-white hover:bg-accent-primary-hover disabled:opacity-50 min-h-[38px]"
                >
                  <Save className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{savingSafety ? 'Applying...' : 'Apply Runtime Controls'}</span>
                </button>

                <button
                  type="button"
                  disabled={evaluatingPaper}
                  onClick={() => void handleRunPaperEval()}
                  className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-primary hover:bg-surface-hover disabled:opacity-50 min-h-[38px]"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${evaluatingPaper ? 'animate-spin' : ''}`}
                    aria-hidden="true"
                  />
                  <span>Run Paper Eval</span>
                </button>

                <button
                  type="button"
                  disabled={fetchingPrem}
                  onClick={() => void handleRefreshPrem4h()}
                  className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover disabled:opacity-50 min-h-[38px]"
                >
                  <span>
                    {fetchingPrem
                      ? 'Fetching prem_4h...'
                      : `Fetch prem_4h (${runtime.premCacheBars} bars)`}
                  </span>
                </button>

                <div className="flex flex-wrap items-center gap-2.5">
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
                </div>
              </div>
            </form>

            {/* UTA Activity Logs */}
            {state.recentLogs.length > 0 && (
              <div className="pt-3 border-t border-border-subtle space-y-2">
                <div className="text-xs font-semibold text-text-primary">
                  Isolated UTA Engine Audit Log
                </div>
                <div className="max-h-40 overflow-y-auto rounded-md border border-border-subtle bg-surface divide-y divide-border-subtle">
                  {state.recentLogs.slice(0, 10).map((entry) => (
                    <div
                      key={entry.id}
                      className="px-3 py-1.5 text-[11px] font-mono flex items-start gap-2"
                    >
                      <span className="text-text-muted shrink-0">
                        {new Date(entry.timestamp).toISOString().slice(11, 19)}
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
                      <span className="text-text-secondary break-words">{entry.message}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>
        </div>
      )}
      {subTab === 'history' && (
        <UtaActionHistoryPanel
          onRunPaperEval={handleRunPaperEval}
          evaluatingPaper={evaluatingPaper}
          refreshSignal={historyRefreshSignal}
          onAuthorizedGet={onAuthorizedGet}
        />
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
          <div className="w-full max-w-md rounded-lg border border-semantic-red/60 bg-surface-elevated p-5 shadow-xl space-y-4">
            <div className="flex items-start gap-3">
              <ShieldAlert className="h-5 w-5 text-semantic-red shrink-0 mt-0.5" aria-hidden="true" />
              <div className="space-y-1">
                <h3
                  id="uta-flatten-confirm-title"
                  className="text-sm font-semibold text-text-primary"
                >
                  Confirm Emergency Flatten (Dedicated UTA Subaccount)
                </h3>
                <p className="text-xs text-text-secondary leading-relaxed">
                  This will cancel open orders, close all open linear perpetual positions on the
                  dedicated UTA subaccount, and disable the UTA scheduler.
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
                  {flattenIncludeSpotBtc
                    ? 'WILL BE SOLD TO USDT'
                    : 'KEPT UNTOUCHED'}
                </span>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={flattening}
                onClick={() => setFlattenConfirmOpen(false)}
                className="rounded-md border border-border-strong bg-surface px-3.5 py-2 text-xs font-medium text-text-primary hover:bg-surface-hover disabled:opacity-50 min-h-[36px]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={flattening}
                data-testid="uta-flatten-confirm-submit-btn"
                onClick={() => void handleEmergencyFlatten()}
                className="rounded-md bg-semantic-red px-3.5 py-2 text-xs font-semibold text-white hover:bg-semantic-red/90 disabled:opacity-50 min-h-[36px]"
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
