import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Copy, RefreshCw, Save } from 'lucide-react';
import {
  parseAndValidateStrategySpec,
  type StrategySpec,
} from '../../shared/schemas/strategySpec';
import {
  type AccountProvisionResult,
  type DashboardState,
  type PresetName,
  type StrategyActionRecord,
  type TradingMode,
  type UpdateBotConfigInput,
} from '../../shared/schemas/trading';
import { formatPrice, formatUsdt } from '../utils/format';
import { getModeTextClass } from '../utils/modeStyles';
import {
  applyDraftToStrategySpec,
  applySpecToSetupDraft,
  collectStrategyDrivenSymbols,
  createDefaultSetupDraft,
  draftToLiveConfigPatch,
  type StrategySetupDraft,
} from '../utils/strategySetup';
import { BacktestPanel, type AppliedOptimizationParams } from './BacktestPanel';
import { ProvisioningChecklistCard } from './ProvisioningChecklistCard';
import { StrategyActionHistoryPanel } from './StrategyActionHistoryPanel';
import { StrategyLabPanel, type LabWriteRequestFn } from './StrategyLabPanel';
import { StrategySetupForm } from './StrategySetupForm';
import {
  StrategyUploadPanel,
  type StrategyValidationResponse,
} from './StrategyUploadPanel';

type StrategyWorkspaceTab =
  | 'live-sleeves'
  | 'action-history'
  | 'library'
  | 'quick-backtest'
  | 'strategy-lab';

function formatEngineLabel(engine: string, short = false): string {
  switch (engine) {
    case 'KELTNER_BREAKOUT':
      return short ? 'Engine A · Keltner' : 'Engine A · Keltner L/S';
    case 'SUPERTREND_EMA200':
      return short ? 'Engine B · Supertrend' : 'Engine B · Supertrend + EMA200';
    case 'DONCHIAN_SUPERTREND':
      return short ? 'Engine C · D34/ST3.4' : 'Engine C · D34/ST3.4 ISO 1%';
    case 'CUSTOM_SPEC':
      return 'Custom Spec Engine';
    case 'EXCHANGE_SYNC':
      return 'Bybit Sync';
    default:
      return engine;
  }
}

interface SleevesStrategyViewProps {
  state: DashboardState;
  onSelectAccount: (accountId: string) => void;
  onUpdateConfig: (
    patch: UpdateBotConfigInput,
    accountId?: string
  ) => Promise<{ ok: boolean; error?: string }>;
  onToggleSleeve: (
    sleeveId: string,
    enabled: boolean,
    accountId?: string
  ) => Promise<{ ok: boolean; error?: string }>;
  onCopyStrategyFrom: (
    targetAccountId: string,
    sourceAccountId: string
  ) => Promise<{ ok: boolean; error?: string }>;
  onValidateStrategySpec: (specJson: string) => Promise<{
    ok: boolean;
    error?: string;
    data?: StrategyValidationResponse;
  }>;
  onUploadStrategySpec: (specJson: string) => Promise<{ ok: boolean; error?: string }>;
  onUpdateStrategySpec: (id: string, specJson: string) => Promise<{ ok: boolean; error?: string }>;
  onActivateStrategySpec: (
    id: string,
    accountId?: string,
    options?: { executeInitialSpotRebalance?: boolean }
  ) => Promise<{
    ok: boolean;
    error?: string;
    data?: { notices?: string[]; provisioning?: AccountProvisionResult };
  }>;
  onDeactivateStrategySpec: (
    id: string,
    accountId?: string
  ) => Promise<{ ok: boolean; error?: string }>;
  onDeleteStrategySpec: (id: string) => Promise<{ ok: boolean; error?: string }>;
  onSyncAccountToStrategy: (
    accountId: string,
    options?: { executeInitialSpotRebalance?: boolean }
  ) => Promise<{
    ok: boolean;
    error?: string;
    data?: { accountId: string; provisioning: AccountProvisionResult };
  }>;
  onLabWriteRequest: LabWriteRequestFn;
  latestStrategyAction: StrategyActionRecord | null;
  onTriggerScanSnapshot: (
    accountId?: string
  ) => Promise<{
    ok: boolean;
    error?: string;
    data?: { ok: boolean; action: StrategyActionRecord };
  }>;
  initialWorkspaceTab?: StrategyWorkspaceTab;
}

export const SleevesStrategyView: React.FC<SleevesStrategyViewProps> = ({
  state,
  onSelectAccount,
  onUpdateConfig,
  onToggleSleeve,
  onCopyStrategyFrom,
  onValidateStrategySpec,
  onUploadStrategySpec,
  onUpdateStrategySpec,
  onActivateStrategySpec,
  onDeactivateStrategySpec,
  onDeleteStrategySpec,
  onSyncAccountToStrategy,
  onLabWriteRequest,
  latestStrategyAction,
  onTriggerScanSnapshot,
  initialWorkspaceTab = 'live-sleeves',
}) => {
  const { config, sleeves, accounts, isConsolidated, selectedAccountId, selectedAccountName, kpis } =
    state;
  const customStrategies = state.customStrategies ?? [];
  const [workspaceTab, setWorkspaceTab] = useState<StrategyWorkspaceTab>(initialWorkspaceTab);

  // Unified Setup Draft (1:1 parity with Strategy Lab)
  const [liveDraft, setLiveDraft] = useState<StrategySetupDraft>(() =>
    createDefaultSetupDraft(config)
  );
  const [activeCustomSpec, setActiveCustomSpec] = useState<StrategySpec | null>(null);
  const [specParseError, setSpecParseError] = useState<string | null>(null);
  const [loadingSpec, setLoadingSpec] = useState(false);

  const [saving, setSaving] = useState(false);
  const [syncingAccount, setSyncingAccount] = useState(false);
  const [copying, setCopying] = useState(false);
  const [copySourceId, setCopySourceId] = useState('');
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [provisioningResult, setProvisioningResult] = useState<AccountProvisionResult | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);

  const targetAccountId = isConsolidated ? (accounts[0]?.id ?? 'default') : selectedAccountId;
  const targetAccountMode: TradingMode =
    accounts.find((a) => a.id === targetAccountId)?.mode ?? config.mode;
  const [executeInitialSpotRebalance, setExecuteInitialSpotRebalance] = useState<boolean>(
    targetAccountMode === 'TESTNET' || targetAccountMode === 'DEMO'
  );

  useEffect(() => {
    setExecuteInitialSpotRebalance(targetAccountMode === 'TESTNET' || targetAccountMode === 'DEMO');
  }, [targetAccountMode, targetAccountId]);

  const liveAvailableSymbols = useMemo(
    () =>
      collectStrategyDrivenSymbols(
        config.tradingSymbols,
        sleeves.map((s) => s.symbol),
        state.positions.map((p) => p.symbol),
        state.recentTrades.map((t) => t.symbol),
        Object.keys(state.tickers)
      ),
    [config.tradingSymbols, sleeves, state.positions, state.recentTrades, state.tickers]
  );

  // Hydrate Live Sleeves draft from account config + active custom strategy spec (1:1 after Lab deploy or activation)
  useEffect(() => {
    let cancelled = false;
    const baseDraft = createDefaultSetupDraft(config);

    if (config.preset === 'CUSTOM_STRATEGY' && config.activeCustomStrategyId) {
      const strategyId = config.activeCustomStrategyId;
      setLoadingSpec(true);
      setSpecParseError(null);
      void fetch(`/api/strategies/${encodeURIComponent(strategyId)}`)
        .then(async (res) => {
          if (!res.ok) return null;
          return (await res.json()) as { spec?: StrategySpec; rawSpecJson?: string };
        })
        .then((data) => {
          if (cancelled) return;
          if (data?.spec) {
            setActiveCustomSpec(data.spec);
            setLiveDraft(
              applySpecToSetupDraft(baseDraft, data.spec, {
                sourceMode: 'SAVED_SPEC',
                rawJson: data.rawSpecJson ?? JSON.stringify(data.spec, null, 2),
              })
            );
          } else {
            setActiveCustomSpec(null);
            setLiveDraft(baseDraft);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setLiveDraft(baseDraft);
          }
        })
        .finally(() => {
          if (!cancelled) setLoadingSpec(false);
        });
    } else {
      setActiveCustomSpec(null);
      setSpecParseError(null);
      setLoadingSpec(false);
      setLiveDraft(baseDraft);
    }

    return () => {
      cancelled = true;
    };
  }, [config]);

  const handleSelectPreset = useCallback((nextPreset: PresetName) => {
    setActiveCustomSpec(null);
    setSpecParseError(null);
    setLiveDraft((prev) => {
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
      };
    });
  }, []);

  const handleSelectSavedStrategy = useCallback(async (strategyId: string) => {
    if (!strategyId) {
      setLiveDraft((prev) => ({ ...prev, strategyId: '' }));
      setActiveCustomSpec(null);
      return;
    }
    setLiveDraft((prev) => ({ ...prev, sourceMode: 'SAVED_SPEC', strategyId }));
    setSpecParseError(null);
    setLoadingSpec(true);
    try {
      const res = await fetch(`/api/strategies/${encodeURIComponent(strategyId)}`);
      if (!res.ok) return;
      const data = (await res.json()) as { spec?: StrategySpec; rawSpecJson?: string };
      if (data.spec) {
        setActiveCustomSpec(data.spec);
        setLiveDraft((prev) =>
          applySpecToSetupDraft(prev, data.spec!, {
            sourceMode: 'SAVED_SPEC',
            rawJson: data.rawSpecJson ?? JSON.stringify(data.spec, null, 2),
          })
        );
      }
    } catch {
      // Ignore transient fetch errors
    } finally {
      setLoadingSpec(false);
    }
  }, []);

  const handleCustomJsonLoaded = useCallback((rawJson: string, filename?: string) => {
    setLiveDraft((prev) => ({ ...prev, sourceMode: 'CUSTOM_JSON', inlineSpecJson: rawJson }));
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
      setLiveDraft((prev) =>
        applySpecToSetupDraft(prev, spec, {
          sourceMode: 'CUSTOM_JSON',
          rawJson: trimmed,
        })
      );
      setFeedback({
        type: 'ok',
        text: `Loaded ${filename ? `"${filename}"` : 'spec'} -> ${spec.name} (${spec.universe.timeframe}, ${spec.universe.symbolMode}). Click Save & Activate Setup to apply.`,
      });
    } catch (err) {
      setActiveCustomSpec(null);
      setSpecParseError(err instanceof Error ? err.message : 'Invalid JSON syntax');
    }
  }, []);

  const handleLoadExampleSpec = useCallback(
    async (template: 'idls-v2' | 'idls-v2-q' | 'd34') => {
      try {
        const res = await fetch(
          template === 'idls-v2-q'
            ? '/api/strategies/example?template=idls-v2-q'
            : template === 'idls-v2'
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

  const handleApplyOptimized = (params: AppliedOptimizationParams) => {
    setLiveDraft((prev) => ({
      ...prev,
      slAtrMultiplier: params.slAtrMultiplier,
      tpRMultiple: params.tpRMultiple,
      useTrailingAtrStop: params.useTrailingAtrStop,
      trailingAtrMultiplier: params.trailingAtrMultiplier,
    }));
    setFeedback({
      type: 'ok',
      text: `Applied optimized parameters (SL ${params.slAtrMultiplier}x ATR, ${
        params.useTrailingAtrStop
          ? `Trailing ${params.trailingAtrMultiplier}x ATR`
          : `Fixed ${params.tpRMultiple}R TP`
      }) to draft — switch to Live Sleeves and click Save Strategy Config to activate.`,
    });
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setFeedback(null);

    try {
      if (liveDraft.sourceMode === 'PRESET') {
        if (config.preset === 'CUSTOM_STRATEGY' && config.activeCustomStrategyId) {
          await onDeactivateStrategySpec(config.activeCustomStrategyId, targetAccountId);
        }
        const patch = draftToLiveConfigPatch(liveDraft);
        const res = await onUpdateConfig(patch, targetAccountId);
        if (res.ok) {
          setFeedback({ type: 'ok', text: 'Strategy and execution parameters saved.' });
        } else if (res.error) {
          setFeedback({ type: 'err', text: res.error });
        }
        return;
      }

      // SAVED_SPEC or CUSTOM_JSON mode — persist updated StrategySpec and activate it 1:1
      if (!activeCustomSpec) {
        setFeedback({
          type: 'err',
          text: 'Select a saved strategy or load a valid apexsleeve.strategy.v1 JSON spec first.',
        });
        return;
      }

      const updatedSpec = applyDraftToStrategySpec(activeCustomSpec, liveDraft);
      const specJson = JSON.stringify(updatedSpec, null, 2);
      const existsInLibrary = customStrategies.some((s) => s.id === updatedSpec.id);

      const upsertRes = existsInLibrary
        ? await onUpdateStrategySpec(updatedSpec.id, specJson)
        : await onUploadStrategySpec(specJson);
      if (!upsertRes.ok) {
        setFeedback({ type: 'err', text: upsertRes.error ?? 'Failed to save strategy spec.' });
        return;
      }

      const activateRes = await onActivateStrategySpec(updatedSpec.id, targetAccountId, {
        executeInitialSpotRebalance:
          targetAccountMode !== 'PAPER' ? executeInitialSpotRebalance : undefined,
      });
      if (!activateRes.ok) {
        setFeedback({ type: 'err', text: activateRes.error ?? 'Failed to activate strategy spec.' });
        return;
      }
      if (activateRes.data?.provisioning) {
        setProvisioningResult(activateRes.data.provisioning);
      }

      // Persist execution algo sub-settings (timeout, fallback, chase, TWAP) onto account config
      await onUpdateConfig(
        {
          orderMode: liveDraft.orderMode,
          postOnlyTimeoutSec: liveDraft.postOnlyTimeoutSec,
          postOnlyFallback: liveDraft.postOnlyFallback,
          chaseMaxAttempts: liveDraft.chaseMaxAttempts,
          chaseIntervalSec: liveDraft.chaseIntervalSec,
          chaseMaxDriftBps: liveDraft.chaseMaxDriftBps,
          twapSlices: liveDraft.twapSlices,
          twapIntervalSec: liveDraft.twapIntervalSec,
          useTrailingAtrStop: liveDraft.useTrailingAtrStop,
          trailingAtrMultiplier: liveDraft.trailingAtrMultiplier,
        },
        targetAccountId
      );

      setActiveCustomSpec(updatedSpec);
      setFeedback({
        type: 'ok',
        text: `Saved and activated ${updatedSpec.name} (${updatedSpec.universe.timeframe}, ${updatedSpec.universe.symbolMode}) on ${targetAccountLabel}.`,
      });
    } finally {
      setSaving(false);
    }
  };

  const handleSyncAccountToStrategy = async () => {
    setSyncingAccount(true);
    setFeedback(null);
    try {
      const res = await onSyncAccountToStrategy(targetAccountId, {
        executeInitialSpotRebalance:
          targetAccountMode !== 'PAPER' ? executeInitialSpotRebalance : undefined,
      });
      if (res.ok && res.data?.provisioning) {
        setProvisioningResult(res.data.provisioning);
        setFeedback({
          type: 'ok',
          text: `Synced ${targetAccountLabel} to active strategy (${res.data.provisioning.strategyName}).`,
        });
      } else if (res.error) {
        setFeedback({ type: 'err', text: res.error });
      }
    } finally {
      setSyncingAccount(false);
    }
  };

  const handleSleeveSwitch = async (id: string, nextEnabled: boolean, accountId?: string) => {
    const key = `${accountId ?? ''}:${id}`;
    setTogglingId(key);
    await onToggleSleeve(id, nextEnabled, accountId);
    setTogglingId(null);
  };

  const copyCandidates = accounts.filter((a) => a.id !== targetAccountId);

  const handleCopyStrategy = async () => {
    const srcId = copySourceId || copyCandidates[0]?.id;
    if (!srcId) return;
    setCopying(true);
    setFeedback(null);
    const res = await onCopyStrategyFrom(targetAccountId, srcId);
    setCopying(false);
    if (res.ok) {
      const srcName = accounts.find((a) => a.id === srcId)?.name ?? srcId;
      setFeedback({ type: 'ok', text: `Copied strategy parameters from ${srcName}.` });
    } else if (res.error) {
      setFeedback({ type: 'err', text: res.error });
    }
  };

  const targetAccountLabel = isConsolidated
    ? `${accounts[0]?.name ?? 'Primary Desk'} (Primary)`
    : `${selectedAccountName} (${config.mode})`;

  return (
    <div className="space-y-5">
      {/* Workspace Sub-Navigation Tabs */}
      <div
        role="tablist"
        aria-label="Strategy workspace sections"
        className="flex flex-nowrap items-center gap-1.5 overflow-x-auto no-scrollbar rounded-lg border border-border-subtle bg-surface-elevated p-1.5"
      >
        {(
          [
            { id: 'live-sleeves', label: 'Live Sleeves' },
            { id: 'action-history', label: 'Action History' },
            { id: 'library', label: `Strategy Library (${customStrategies.length})` },
            { id: 'quick-backtest', label: 'Quick Backtest (Presets)' },
            { id: 'strategy-lab', label: 'Strategy Lab' },
          ] as const
        ).map((tab) => {
          const active = workspaceTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`strategy-tab-${tab.id}`}
              onClick={() => setWorkspaceTab(tab.id)}
              className={`rounded-md px-3.5 py-2 text-xs font-semibold transition-colors min-h-[44px] sm:min-h-[38px] whitespace-nowrap shrink-0 ${
                active
                  ? 'bg-accent-primary text-text-primary'
                  : 'text-text-secondary hover:text-text-primary hover:bg-surface-hover'
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {isConsolidated &&
        accounts.length > 1 &&
        workspaceTab !== 'strategy-lab' &&
        workspaceTab !== 'action-history' && (
        <section className="rounded-lg border border-border-subtle bg-surface-elevated px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <div className="text-xs text-text-secondary min-w-0">
            Viewing{' '}
            <span className="font-semibold text-text-primary">
              All Accounts ({accounts.length})
            </span>
            . Strategy edits below apply to{' '}
            <span className="font-semibold text-text-primary">
              {accounts[0]?.name ?? 'Primary Desk'}
            </span>{' '}
            — switch account to configure another strategy independently.
          </div>
          <div className="flex flex-col sm:flex-row sm:items-center gap-1.5 sm:gap-2 w-full sm:w-auto sm:shrink-0 min-w-0">
            <label
              htmlFor="strategy-account-picker"
              className="text-xs text-text-muted whitespace-nowrap"
            >
              Configure Account
            </label>
            <select
              id="strategy-account-picker"
              value={accounts[0]?.id ?? ''}
              onChange={(e) => onSelectAccount(e.target.value)}
              className="w-full sm:w-auto sm:max-w-[260px] min-w-0 rounded-md border border-border-strong bg-surface px-2.5 py-2 text-xs font-medium text-text-primary min-h-[44px] sm:min-h-[38px]"
            >
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} ({a.preset} · {a.mode})
                </option>
              ))}
            </select>
          </div>
        </section>
      )}

      {/* ACTION & COIN SCAN HISTORY */}
      {workspaceTab === 'action-history' && (
        <StrategyActionHistoryPanel
          selectedAccountId={selectedAccountId}
          targetAccountId={targetAccountId}
          isConsolidated={isConsolidated}
          latestAction={latestStrategyAction}
          onTriggerScanSnapshot={onTriggerScanSnapshot}
        />
      )}

      {/* LIVE SLEEVES — Unified 5-Section StrategySetupForm (1:1 Parity with Strategy Lab) */}
      {workspaceTab === 'live-sleeves' && (
        <form onSubmit={handleSave} className="space-y-4" data-testid="live-sleeves-setup-form">
          <div className="rounded-lg border border-border-subtle bg-surface-elevated px-4 py-3 space-y-3">
            <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-sm font-semibold text-text-primary">
                    Live Strategy Setup &amp; Execution Rules
                  </h2>
                  <span className={`font-mono text-[11px] font-semibold ${getModeTextClass(targetAccountMode)}`}>
                    {targetAccountLabel}
                  </span>
                  {config.preset === 'CUSTOM_STRATEGY' && config.activeCustomStrategyId && (
                    <span
                      data-testid="live-active-custom-badge"
                      className="rounded bg-accent-primary/20 px-1.5 py-0.5 font-mono text-[10px] text-accent-primary"
                    >
                      Active Spec: {config.activeCustomStrategyId}
                    </span>
                  )}
                </div>
                <p className="text-xs text-text-muted mt-0.5">
                  Identical 5-section layout to Strategy Lab. Deploying a validated Lab run transfers every live setting 1:1 without manual re-entry.
                </p>
              </div>
              <div className="flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center gap-2 w-full xl:w-auto min-w-0">
                {copyCandidates.length > 0 && (
                  <div className="flex items-center gap-1.5 w-full sm:w-auto min-w-0">
                    <select
                      aria-label="Source account to copy strategy from"
                      value={copySourceId || copyCandidates[0]?.id || ''}
                      onChange={(e) => setCopySourceId(e.target.value)}
                      className="flex-1 min-w-0 max-w-full sm:flex-initial sm:max-w-[240px] rounded-md border border-border-strong bg-surface px-2.5 py-2 text-xs text-text-primary min-h-[44px] sm:min-h-[40px]"
                    >
                      {copyCandidates.map((a) => (
                        <option key={a.id} value={a.id}>
                          From {a.name} ({a.preset})
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={copying}
                      onClick={() => void handleCopyStrategy()}
                      className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 min-h-[44px] sm:min-h-[40px]"
                    >
                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{copying ? 'Copying...' : 'Copy'}</span>
                    </button>
                  </div>
                )}
                <button
                  type="button"
                  disabled={syncingAccount || saving || loadingSpec}
                  onClick={() => void handleSyncAccountToStrategy()}
                  data-testid="sync-account-to-strategy-btn"
                  className="w-full sm:w-auto inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-primary hover:bg-surface-hover disabled:opacity-50 transition-colors whitespace-nowrap min-h-[44px] sm:min-h-[40px]"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 text-accent-primary ${syncingAccount ? 'animate-spin' : ''}`}
                    aria-hidden="true"
                  />
                  <span>{syncingAccount ? 'Syncing Account...' : 'Sync Account to Strategy'}</span>
                </button>
                <button
                  type="submit"
                  disabled={saving || loadingSpec}
                  data-testid="live-save-strategy-btn"
                  className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-md bg-accent-primary px-4 py-2 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover disabled:opacity-50 transition-colors whitespace-nowrap min-h-[44px] sm:min-h-[40px]"
                >
                  <Save className="h-3.5 w-3.5" aria-hidden="true" />
                  {saving
                    ? 'Saving...'
                    : liveDraft.sourceMode === 'PRESET'
                      ? 'Save Strategy Config'
                      : 'Save & Activate Spec'}
                </button>
              </div>
            </div>

            {targetAccountMode !== 'PAPER' && (
              <div className="pt-2.5 border-t border-border-subtle flex flex-wrap items-center justify-between gap-2">
                <label className="inline-flex items-center gap-2 text-xs text-text-secondary cursor-pointer select-none">
                  <input
                    type="checkbox"
                    data-testid="live-execute-spot-rebalance-checkbox"
                    checked={executeInitialSpotRebalance}
                    onChange={(e) => setExecuteInitialSpotRebalance(e.target.checked)}
                    className="h-3.5 w-3.5 accent-accent-primary rounded"
                  />
                  <span className="font-medium text-text-primary">
                    Execute initial Spot BTC rebalance now
                  </span>
                  <span className="text-[11px] text-text-muted">
                    (applies when strategy enables Spot Collateral Overlay on {targetAccountMode})
                  </span>
                </label>
              </div>
            )}
          </div>

          {feedback && (
            <p
              role="status"
              className={`rounded-md border px-3.5 py-2.5 text-xs ${
                feedback.type === 'ok'
                  ? 'border-semantic-green/40 bg-semantic-green-muted/30 text-semantic-green'
                  : 'border-semantic-red/40 bg-semantic-red-muted/30 text-semantic-red'
              }`}
            >
              {feedback.text}
            </p>
          )}

          {provisioningResult && (
            <ProvisioningChecklistCard
              result={provisioningResult}
              onDismiss={() => setProvisioningResult(null)}
            />
          )}

          <StrategySetupForm
            mode="live"
            idPrefix="live"
            draft={liveDraft}
            onChange={setLiveDraft}
            customStrategies={customStrategies}
            activeCustomSpec={activeCustomSpec}
            onSelectPreset={handleSelectPreset}
            onSelectSavedStrategy={(id) => void handleSelectSavedStrategy(id)}
            onCustomJsonLoaded={handleCustomJsonLoaded}
            onLoadExampleSpec={(tpl) => void handleLoadExampleSpec(tpl)}
            liveAvailableSymbols={liveAvailableSymbols}
            specParseError={specParseError}
            disabled={saving || loadingSpec}
          />
        </form>
      )}

      {/* Pluggable Zero-Rebuild Uploadable Strategy Engine */}
      {workspaceTab === 'library' && (
        <StrategyUploadPanel
          strategies={customStrategies}
          targetAccountId={targetAccountId}
          targetAccountLabel={targetAccountLabel}
          targetAccountMode={targetAccountMode}
          onValidateSpec={onValidateStrategySpec}
          onUploadSpec={onUploadStrategySpec}
          onUpdateSpec={onUpdateStrategySpec}
          onActivateSpec={onActivateStrategySpec}
          onDeactivateSpec={onDeactivateStrategySpec}
          onDeleteSpec={onDeleteStrategySpec}
          onSyncAccountToStrategy={onSyncAccountToStrategy}
        />
      )}

      {/* Quick Backtest & Parameter Optimizer (Built-In Presets Only) */}
      {workspaceTab === 'quick-backtest' && (
        <BacktestPanel
          draftParams={{
            preset: liveDraft.preset,
            riskPerTradePct: liveDraft.riskPerTradePct,
            maxLeverage: liveDraft.maxLeverage,
            slAtrMultiplier: liveDraft.slAtrMultiplier,
            slMinDistancePct: liveDraft.slMinDistancePct,
            slMaxDistancePct: liveDraft.slMaxDistancePct,
            tpRMultiple: liveDraft.tpRMultiple ?? 3.0,
            useTrailingAtrStop: liveDraft.useTrailingAtrStop,
            trailingAtrMultiplier: liveDraft.trailingAtrMultiplier,
            orderMode: liveDraft.orderMode,
            btcTimeframeOverride: liveDraft.timeframe,
            maxGrossLeverageCap: liveDraft.maxGrossLeverageCap,
            symbols: liveDraft.symbols,
          }}
          defaultEquity={kpis.totalEquity > 0 ? kpis.totalEquity : 25000}
          accountLabel={targetAccountLabel}
          isCustomStrategy={
            config.preset === 'CUSTOM_STRATEGY' || liveDraft.sourceMode !== 'PRESET'
          }
          onOpenStrategyLab={() => setWorkspaceTab('strategy-lab')}
          onApplyOptimized={handleApplyOptimized}
        />
      )}

      {/* Isolated Multi-Year Strategy Lab */}
      {workspaceTab === 'strategy-lab' && (
        <StrategyLabPanel
          accounts={accounts}
          targetAccountId={targetAccountId}
          currentConfig={config}
          customStrategies={customStrategies}
          defaultEquity={kpis.totalEquity > 0 ? kpis.totalEquity : 25000}
          onLabWriteRequest={onLabWriteRequest}
          onDeployedToAccount={(deployedAccountId, provisioning) => {
            if (deployedAccountId !== selectedAccountId) {
              onSelectAccount(deployedAccountId);
            }
            if (provisioning) {
              setProvisioningResult(provisioning);
            }
            setWorkspaceTab('live-sleeves');
            setFeedback({
              type: 'ok',
              text: 'Strategy Lab run deployed 1:1 into Live Sleeves.',
            });
          }}
        />
      )}

      {/* Per-Sleeve Live Indicator Readouts & Toggles */}
      {workspaceTab === 'live-sleeves' && (
        <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4">
          <div className="flex items-center justify-between gap-2 mb-3">
            <div>
              <h2 className="text-sm font-semibold text-text-primary">
                Isolated Sleeves &amp; Live Closed-Candle Indicators
              </h2>
              <p className="text-xs text-text-muted">
                Each sleeve maintains its own virtual capital, directional lockout, and engine signal
              </p>
            </div>
            <span className="text-xs font-mono text-text-muted">{sleeves.length} sleeves</span>
          </div>

          {/* Desktop Table */}
          <div className="hidden md:block">
            <table className="w-full table-fixed text-left border-collapse">
              <thead>
                <tr className="border-b border-border-subtle text-[11px] font-medium text-text-muted">
                  <th className="py-2 pr-2 w-[17%]">Sleeve</th>
                  <th className="py-2 px-2 w-[11%] text-right">EMA(20)</th>
                  <th className="py-2 px-2 w-[10%] text-right">ATR(14)</th>
                  <th className="py-2 px-2 w-[13%] text-right">Supertrend</th>
                  <th className="py-2 px-2 w-[11%] text-right">EMA(200)</th>
                  <th className="py-2 px-2 w-[10%] text-center">Signal</th>
                  <th className="py-2 px-2 w-[11%] text-center">Lockout</th>
                  <th className="py-2 px-2 w-[10%] text-right">Equity</th>
                  <th className="py-2 pl-2 w-[7%] text-right">Active</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle/70 text-xs">
                {sleeves.map((s) => {
                  const toggleKey = `${s.accountId ?? ''}:${s.id}`;
                  return (
                    <tr
                      key={`${s.accountId ?? 'def'}:${s.id}`}
                      className="hover:bg-surface-hover/50 transition-colors"
                    >
                      <td className="py-2.5 pr-2 truncate">
                        <div className="font-semibold text-text-primary truncate">
                          {s.symbol}{' '}
                          <span className="font-mono font-normal text-text-muted">
                            {s.timeframe}
                          </span>
                        </div>
                        <div className="text-[11px] text-text-muted truncate">
                          {formatEngineLabel(s.engine, true)}
                          {isConsolidated && s.accountName ? ` · ${s.accountName}` : ''}
                        </div>
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums text-text-secondary truncate">
                        {formatPrice(s.symbol, s.ema20)}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums text-text-secondary truncate">
                        {formatPrice(s.symbol, s.atr14)}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums truncate">
                        <span
                          className={
                            s.supertrendDir === 1
                              ? 'text-semantic-green'
                              : s.supertrendDir === -1
                                ? 'text-semantic-red'
                                : 'text-text-muted'
                          }
                        >
                          {s.supertrendDir === 1 ? '▲ ' : s.supertrendDir === -1 ? '▼ ' : ''}
                          {formatPrice(s.symbol, s.supertrendValue)}
                        </span>
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums text-text-secondary truncate">
                        {formatPrice(s.symbol, s.ema200)}
                      </td>
                      <td className="py-2.5 px-2 text-center font-mono">
                        <span
                          className={`inline-block rounded px-1.5 py-0.5 text-[11px] font-semibold ${
                            s.rawSignal === 1
                              ? 'bg-semantic-green-muted text-semantic-green'
                              : s.rawSignal === -1
                                ? 'bg-semantic-red-muted text-semantic-red'
                                : 'text-text-muted'
                          }`}
                        >
                          {s.rawSignal === 1 ? 'LONG' : s.rawSignal === -1 ? 'SHORT' : 'FLAT'}
                        </span>
                      </td>
                      <td className="py-2.5 px-2 text-center text-[11px] font-mono truncate">
                        {s.lockoutDirection ? (
                          <span className="text-semantic-amber">LOCK {s.lockoutDirection}</span>
                        ) : (
                          <span className="text-text-muted">Clear</span>
                        )}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums text-text-primary truncate">
                        {formatUsdt(s.allocatedEquity)}
                      </td>
                      <td className="py-2.5 pl-2 text-right">
                        <button
                          type="button"
                          role="switch"
                          aria-checked={s.enabled}
                          aria-label={`Toggle ${s.symbol} ${s.engine} sleeve${s.accountName ? ` for ${s.accountName}` : ''}`}
                          disabled={togglingId === toggleKey}
                          onClick={() => handleSleeveSwitch(s.id, !s.enabled, s.accountId)}
                          className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
                            s.enabled ? 'bg-accent-primary' : 'bg-border-strong'
                          }`}
                        >
                          <span
                            className={`inline-block h-4 w-4 transform rounded-full bg-text-primary transition-transform ${
                              s.enabled ? 'translate-x-6' : 'translate-x-1'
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

          {/* Mobile Stacked Cards */}
          <div className="md:hidden space-y-3">
            {sleeves.map((s) => {
              const toggleKey = `${s.accountId ?? ''}:${s.id}`;
              return (
                <div
                  key={`${s.accountId ?? 'def'}:${s.id}`}
                  className="rounded-lg border border-border-subtle bg-surface p-3.5 space-y-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="text-sm font-semibold text-text-primary">{s.symbol}</span>
                        <span className="text-xs font-mono text-text-muted">{s.timeframe}</span>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-semibold font-mono ${
                            s.rawSignal === 1
                              ? 'bg-semantic-green-muted text-semantic-green'
                              : s.rawSignal === -1
                                ? 'bg-semantic-red-muted text-semantic-red'
                                : 'bg-surface-hover text-text-muted'
                          }`}
                        >
                          {s.rawSignal === 1 ? 'LONG' : s.rawSignal === -1 ? 'SHORT' : 'FLAT'}
                        </span>
                      </div>
                      <p className="text-[11px] text-text-muted mt-0.5">
                        {formatEngineLabel(s.engine, false)}
                        {isConsolidated && s.accountName ? ` · ${s.accountName}` : ''}
                      </p>
                    </div>

                    <button
                      type="button"
                      role="switch"
                      aria-checked={s.enabled}
                      aria-label={`Toggle ${s.symbol} ${s.engine} sleeve${s.accountName ? ` for ${s.accountName}` : ''}`}
                      disabled={togglingId === toggleKey}
                      onClick={() => handleSleeveSwitch(s.id, !s.enabled, s.accountId)}
                      className="flex items-center justify-center min-h-[44px] min-w-[48px]"
                    >
                      <span
                        className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
                          s.enabled ? 'bg-accent-primary' : 'bg-border-strong'
                        }`}
                      >
                        <span
                          className={`inline-block h-4 w-4 transform rounded-full bg-text-primary transition-transform ${
                            s.enabled ? 'translate-x-6' : 'translate-x-1'
                          }`}
                        />
                      </span>
                    </button>
                  </div>

                  <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-xs font-mono tabular-nums pt-1 border-t border-border-subtle/70">
                    <div className="flex justify-between">
                      <span className="text-text-muted font-sans">EMA20</span>
                      <span className="text-text-secondary">
                        {formatPrice(s.symbol, s.ema20)}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-text-muted font-sans">ATR14</span>
                      <span className="text-text-secondary">
                        {formatPrice(s.symbol, s.atr14)}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-text-muted font-sans">Supertrend</span>
                      <span
                        className={
                          s.supertrendDir === 1
                            ? 'text-semantic-green'
                            : s.supertrendDir === -1
                              ? 'text-semantic-red'
                              : 'text-text-muted'
                        }
                      >
                        {formatPrice(s.symbol, s.supertrendValue)}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-text-muted font-sans">EMA200</span>
                      <span className="text-text-secondary">
                        {formatPrice(s.symbol, s.ema200)}
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center justify-between text-[11px] pt-1 border-t border-border-subtle/70">
                    <span className="text-text-muted">
                      Allocated:{' '}
                      <strong className="font-mono text-text-primary">
                        {formatUsdt(s.allocatedEquity)}
                      </strong>
                    </span>
                    <span
                      className={
                        s.lockoutDirection ? 'text-semantic-amber font-mono' : 'text-text-muted'
                      }
                    >
                      {s.lockoutDirection ? `Lockout: ${s.lockoutDirection}` : 'Lockout: Clear'}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
};
