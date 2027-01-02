import React, { useMemo, useRef, useState } from 'react';
import {
  Activity,
  Check,
  Pause,
  Play,
  Search,
  Sliders,
  Upload,
} from 'lucide-react';
import { parseAndValidateStrategySpec } from '../../shared/schemas/strategySpec';
import type {
  AccountProvisionResult,
  AccountSummary,
  AuthStatus,
  DashboardState,
  UpdateBotConfigInput,
} from '../../shared/schemas/trading';
import type { UtaPortfolioStateResponse } from '../../shared/schemas/utaPortfolioSpec';
import type { MutationResult } from '../hooks/useTradingSocket';
import { formatUsdt } from '../utils/format';
import { getModeTextClass } from '../utils/modeStyles';
import {
  buildStrategyCatalog,
  filterStrategyCatalog,
  getReadableAccountStrategyName,
  resolveFollowedCatalogId,
  resolveTargetAccount,
  type StrategyCatalogCategory,
  type StrategyCatalogItem,
} from '../utils/strategyCatalog';
import { FollowStrategyModal } from './FollowStrategyModal';

interface StrategyFollowHubProps {
  state: DashboardState;
  utaState: UtaPortfolioStateResponse | null;
  authStatus: AuthStatus;
  onSelectAccount: (accountId: string) => void;
  onUpdateConfig: (
    patch: UpdateBotConfigInput,
    accountId?: string
  ) => Promise<MutationResult>;
  onUploadStrategySpec: (specJson: string) => Promise<MutationResult>;
  onUpdateStrategySpec: (id: string, specJson: string) => Promise<MutationResult>;
  onActivateStrategySpec: (
    id: string,
    accountId?: string,
    options?: { executeInitialSpotRebalance?: boolean }
  ) => Promise<
    MutationResult<{ notices?: string[]; provisioning?: AccountProvisionResult }>
  >;
  onDeactivateStrategySpec: (
    id: string,
    accountId?: string
  ) => Promise<MutationResult>;
  onToggleAccountPause: (
    accountId: string,
    paused: boolean
  ) => Promise<MutationResult>;
  onUtaWriteRequest: <T>(
    url: string,
    method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    body?: Record<string, unknown>
  ) => Promise<MutationResult<T>>;
  onUtaStateUpdated: (next: UtaPortfolioStateResponse) => void;
  onOpenWorkspace: (engine: 'single' | 'portfolio', tab?: 'monitor' | 'setup') => void;
}

const CATEGORY_TABS: ReadonlyArray<{ id: StrategyCatalogCategory; label: string }> = [
  { id: 'all', label: 'All Strategies' },
  { id: 'portfolio', label: 'Multi-Sleeve' },
  { id: 'trend', label: 'Trend & Breakout' },
  { id: 'neutral', label: 'Market-Neutral' },
  { id: 'custom', label: 'My Uploaded' },
];

export const StrategyFollowHub: React.FC<StrategyFollowHubProps> = ({
  state,
  utaState,
  authStatus,
  onSelectAccount,
  onUpdateConfig,
  onUploadStrategySpec,
  onUpdateStrategySpec,
  onActivateStrategySpec,
  onDeactivateStrategySpec,
  onToggleAccountPause,
  onUtaWriteRequest,
  onUtaStateUpdated,
  onOpenWorkspace,
}) => {
  const { accounts, config, selectedAccountId } = state;
  const customStrategies = state.customStrategies ?? [];

  const [category, setCategory] = useState<StrategyCatalogCategory>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [modalStrategy, setModalStrategy] = useState<StrategyCatalogItem | null>(null);
  const [busyPauseId, setBusyPauseId] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const catalog = useMemo(
    () => buildStrategyCatalog({ customStrategies, utaState }),
    [customStrategies, utaState]
  );

  const hasCustomCategory = useMemo(
    () => catalog.some((item) => item.category === 'custom'),
    [catalog]
  );

  const visibleCategories = useMemo(
    () =>
      CATEGORY_TABS.filter((tab) => tab.id !== 'custom' || hasCustomCategory),
    [hasCustomCategory]
  );

  const filteredCatalog = useMemo(
    () => filterStrategyCatalog(catalog, category, searchQuery),
    [catalog, category, searchQuery]
  );

  const targetAccount = useMemo(
    () => resolveTargetAccount(accounts, selectedAccountId),
    [accounts, selectedAccountId]
  );

  const activeCatalogId = useMemo(
    () =>
      resolveFollowedCatalogId({
        account: targetAccount,
        config,
        selectedAccountId,
        utaState,
        customStrategies,
      }),
    [targetAccount, config, selectedAccountId, utaState, customStrategies]
  );

  const activeStrategyItem = useMemo(
    () => catalog.find((item) => item.id === activeCatalogId) ?? null,
    [catalog, activeCatalogId]
  );

  const utaPaperActive = Boolean(
    utaState?.spec.enabled &&
      utaState.spec.mode !== 'BACKTEST_ONLY' &&
      !utaState.spec.subaccount.linkedApexAccountId
  );

  const getAccountStrategyLabel = (acct: AccountSummary) =>
    getReadableAccountStrategyName({
      account: acct,
      catalog,
      config,
      selectedAccountId,
      utaState,
      customStrategies,
    });

  const handleTogglePause = async (acct: AccountSummary) => {
    setBusyPauseId(acct.id);
    setBanner(null);
    try {
      const res = await onToggleAccountPause(acct.id, !acct.botPaused);
      if (res.ok) {
        setBanner({
          type: 'ok',
          text: acct.botPaused
            ? `Resumed trading on ${acct.name}.`
            : `Paused trading on ${acct.name}.`,
        });
      } else if (!res.needsAuth && res.error) {
        setBanner({ type: 'err', text: res.error });
      }
    } finally {
      setBusyPauseId(null);
    }
  };

  const handleQuickJsonImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBanner(null);

    try {
      const rawText = await file.text();
      const parsedObj = JSON.parse(rawText) as unknown;
      const validated = parseAndValidateStrategySpec(parsedObj);
      if (!validated.valid || !validated.spec) {
        const firstErr = validated.errors[0]
          ? `${validated.errors[0].path}: ${validated.errors[0].message}`
          : 'Invalid strategy JSON schema';
        setBanner({ type: 'err', text: `Could not import "${file.name}": ${firstErr}` });
        return;
      }

      const spec = validated.spec;
      const exists = customStrategies.some((s) => s.id === spec.id);
      const saveRes = exists
        ? await onUpdateStrategySpec(spec.id, rawText)
        : await onUploadStrategySpec(rawText);

      if (saveRes.needsAuth) {
        setBanner({
          type: 'err',
          text: 'Unlock controls first, then import your strategy JSON file again.',
        });
        return;
      }
      if (!saveRes.ok) {
        setBanner({
          type: 'err',
          text: saveRes.error ?? 'Failed to upload strategy file.',
        });
        return;
      }

      const importedItem: StrategyCatalogItem = {
        id: `spec:${spec.id}`,
        kind: 'CUSTOM_SPEC',
        category: 'custom',
        name: spec.name,
        subtitle: spec.author ? `${spec.id} · ${spec.author}` : spec.id,
        summary:
          spec.description?.trim() ||
          `Custom ${spec.universe.timeframe} strategy imported from ${file.name}.`,
        timeframeLabel: spec.universe.timeframe,
        universeLabel:
          spec.universe.symbolMode === 'DYNAMIC_TOP_N'
            ? 'Dynamic Top-N'
            : `${spec.universe.symbols.length} pairs`,
        riskLabel: 'Custom',
        cadenceLabel: `Evaluates on every confirmed ${spec.universe.timeframe} bar`,
        protectionLabel: `${spec.risk.riskPerTradePct}% risk · ${spec.risk.marginMode} · Max ${spec.risk.maxLeverage}x`,
        specId: spec.id,
        defaultRiskPct: spec.risk.riskPerTradePct,
        defaultMaxLeverage: spec.risk.maxLeverage,
        defaultMarginMode: spec.risk.marginMode,
        supportsSpotOverlay: Boolean(spec.spotCollateralOverlay?.enabled),
        metrics: [
          { label: 'Risk / Trade', value: `${spec.risk.riskPerTradePct}%` },
          { label: 'Margin', value: spec.risk.marginMode === 'ISOLATED' ? 'Isolated' : 'Cross' },
          { label: 'Max Lev', value: `${spec.risk.maxLeverage}x` },
        ],
      };

      setBanner({
        type: 'ok',
        text: `Imported "${spec.name}". Review and confirm below to start following.`,
      });
      setModalStrategy(importedItem);
    } catch (err) {
      setBanner({
        type: 'err',
        text:
          err instanceof Error
            ? `Invalid JSON file: ${err.message}`
            : 'Unable to read strategy JSON file.',
      });
    }
  };

  return (
    <div className="space-y-6" data-testid="strategy-follow-hub">
      {/* Header & Account Scope */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div className="space-y-1 max-w-2xl">
          <h2 className="text-xl sm:text-2xl font-semibold tracking-tight text-text-primary [text-wrap:balance]">
            Choose a strategy to follow
          </h2>
          <p className="text-sm text-text-secondary">
            Pick a ready-made strategy or portfolio for your account. Review risk limits and activate in two clicks.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {accounts.length > 1 && (
            <div className="flex items-center gap-2">
              <label
                htmlFor="follow-hub-account-select"
                className="text-xs text-text-muted whitespace-nowrap"
              >
                Account
              </label>
              <select
                id="follow-hub-account-select"
                data-testid="follow-hub-account-select"
                value={targetAccount?.id ?? ''}
                onChange={(e) => onSelectAccount(e.target.value)}
                className="rounded-md border border-border-strong bg-surface-elevated px-3 py-2 text-xs font-medium text-text-primary focus:border-accent-primary focus:outline-none min-h-[40px]"
              >
                {accounts.map((acct) => (
                  <option key={acct.id} value={acct.id}>
                    {acct.name} ({acct.mode})
                  </option>
                ))}
              </select>
            </div>
          )}

          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            onChange={(e) => void handleQuickJsonImport(e)}
            className="hidden"
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            data-testid="follow-hub-import-json-btn"
            className="inline-flex items-center gap-1.5 rounded-md border border-border-strong bg-surface-elevated px-3.5 py-2 text-xs font-medium text-text-primary hover:bg-surface-hover transition-colors whitespace-nowrap min-h-[40px]"
          >
            <Upload className="h-3.5 w-3.5 text-accent-primary shrink-0" aria-hidden="true" />
            <span>Import JSON</span>
          </button>
        </div>
      </div>

      {/* Currently Following Summary Strip */}
      {targetAccount && (
        <section
          aria-label="Currently following summary"
          data-testid="currently-following-strip"
          className="rounded-lg border border-border-subtle bg-surface-elevated px-4 py-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3"
        >
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-text-muted">
              <span className="font-semibold text-text-primary">{targetAccount.name}</span>
              <span aria-hidden="true">·</span>
              <span className={`font-mono font-semibold ${getModeTextClass(targetAccount.mode)}`}>
                {targetAccount.mode}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums text-text-secondary">
                {formatUsdt(targetAccount.totalEquity)}
              </span>
              <span aria-hidden="true">·</span>
              <span
                className={
                  targetAccount.botPaused
                    ? 'text-semantic-amber font-medium'
                    : 'text-semantic-green font-medium'
                }
              >
                {targetAccount.botPaused ? 'Paused' : 'Active'}
              </span>
            </div>
            <div className="text-sm text-text-secondary">
              Currently following{' '}
              <strong
                data-testid="currently-following-name"
                className="font-semibold text-text-primary"
              >
                {activeStrategyItem?.name ?? targetAccount.preset}
              </strong>
              {utaPaperActive && activeCatalogId !== 'uta:bybit_uta_full7' && (
                <span className="text-xs text-text-muted">
                  {' '}
                  · 7-Engine Portfolio also running in Paper mode
                </span>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={busyPauseId === targetAccount.id}
              onClick={() => void handleTogglePause(targetAccount)}
              data-testid="currently-following-pause-btn"
              className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-primary hover:bg-surface-hover disabled:opacity-50 transition-colors whitespace-nowrap min-h-[40px]"
            >
              {targetAccount.botPaused ? (
                <>
                  <Play className="h-3.5 w-3.5 text-semantic-green" aria-hidden="true" />
                  <span>Resume</span>
                </>
              ) : (
                <>
                  <Pause className="h-3.5 w-3.5 text-semantic-amber" aria-hidden="true" />
                  <span>Pause</span>
                </>
              )}
            </button>
            <button
              type="button"
              onClick={() =>
                onOpenWorkspace(
                  activeCatalogId === 'uta:bybit_uta_full7' ? 'portfolio' : 'single',
                  'monitor'
                )
              }
              data-testid="currently-following-monitor-btn"
              className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-primary hover:bg-surface-hover transition-colors whitespace-nowrap min-h-[40px]"
            >
              <Activity className="h-3.5 w-3.5 text-accent-primary" aria-hidden="true" />
              <span>Monitor</span>
            </button>
            <button
              type="button"
              onClick={() =>
                onOpenWorkspace(
                  activeCatalogId === 'uta:bybit_uta_full7' ? 'portfolio' : 'single',
                  'setup'
                )
              }
              data-testid="currently-following-customize-btn"
              className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover transition-colors whitespace-nowrap min-h-[40px]"
            >
              <Sliders className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Fine-Tune</span>
            </button>
          </div>
        </section>
      )}

      {banner && (
        <div
          role="status"
          data-testid="follow-hub-banner"
          className={`rounded-lg border px-4 py-2.5 text-xs flex items-center justify-between gap-3 ${
            banner.type === 'ok'
              ? 'border-semantic-green/40 bg-semantic-green-muted/30 text-semantic-green'
              : 'border-semantic-red/40 bg-semantic-red-muted/30 text-semantic-red'
          }`}
        >
          <span>{banner.text}</span>
          <button
            type="button"
            onClick={() => setBanner(null)}
            className="text-text-secondary hover:text-text-primary underline shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Filter & Search Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div
          role="tablist"
          aria-label="Filter strategies by style"
          className="flex flex-nowrap overflow-x-auto no-scrollbar w-full sm:w-auto items-center gap-1 rounded-lg border border-border-subtle bg-surface-elevated p-1"
        >
          {visibleCategories.map((tab) => {
            const active = category === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`follow-filter-${tab.id}`}
                onClick={() => setCategory(tab.id)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 min-h-[40px] sm:min-h-[36px] ${
                  active
                    ? 'bg-accent-primary text-white'
                    : 'text-text-secondary hover:text-text-primary hover:bg-surface-hover'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div className="relative w-full sm:w-64 shrink-0">
          <Search
            className="h-3.5 w-3.5 text-text-muted absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
            aria-hidden="true"
          />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search strategies..."
            aria-label="Search strategies"
            data-testid="follow-hub-search"
            className="w-full rounded-md border border-border-strong bg-surface-elevated pl-9 pr-3 py-2 text-xs text-text-primary placeholder:text-text-muted focus:border-accent-primary focus:outline-none min-h-[40px]"
          />
        </div>
      </div>

      {/* Unified Strategy Cards Grid */}
      {filteredCatalog.length === 0 ? (
        <div className="rounded-lg border border-border-subtle bg-surface-elevated px-6 py-10 text-center space-y-2">
          <p className="text-sm font-medium text-text-primary">No strategies match your filter</p>
          <p className="text-xs text-text-muted">
            Clear your search or switch back to All Strategies.
          </p>
          <button
            type="button"
            onClick={() => {
              setCategory('all');
              setSearchQuery('');
            }}
            className="mt-2 inline-flex items-center justify-center rounded-md border border-border-strong bg-surface px-3.5 py-2 text-xs font-medium text-text-primary hover:bg-surface-hover min-h-[38px]"
          >
            Show All Strategies
          </button>
        </div>
      ) : (
        <div
          className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4"
          data-testid="strategy-catalog-grid"
        >
          {filteredCatalog.map((item) => {
            const isFollowing =
              activeCatalogId === item.id ||
              (item.kind === 'UTA_PORTFOLIO' && utaPaperActive);
            const targetEngine = item.kind === 'UTA_PORTFOLIO' ? 'portfolio' : 'single';

            return (
              <article
                key={item.id}
                data-testid={`strategy-card-${item.id}`}
                className={`rounded-lg border p-5 flex flex-col justify-between gap-4 transition-colors ${
                  isFollowing
                    ? 'border-accent-primary bg-surface-elevated'
                    : 'border-border-subtle bg-surface-elevated hover:border-border-strong'
                }`}
              >
                <div className="space-y-3">
                  {/* Quiet metadata kicker (zero pills, typographic separators) */}
                  <div className="flex items-center justify-between gap-2 text-xs text-text-muted">
                    <div className="flex items-center gap-1.5 min-w-0 truncate">
                      <span>{item.timeframeLabel}</span>
                      <span aria-hidden="true">·</span>
                      <span className="truncate">{item.universeLabel}</span>
                      <span aria-hidden="true">·</span>
                      <span>{item.riskLabel}</span>
                    </div>
                    {isFollowing && (
                      <span
                        data-testid={`following-indicator-${item.id}`}
                        className="inline-flex items-center gap-1 text-semantic-green font-medium whitespace-nowrap shrink-0"
                      >
                        <Check className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Following</span>
                      </span>
                    )}
                  </div>

                  {/* Title & Plain-English Summary */}
                  <div className="space-y-1">
                    <h3 className="text-base font-semibold text-text-primary leading-snug">
                      {item.name}
                    </h3>
                    <p className="text-xs text-text-secondary leading-relaxed">
                      {item.summary}
                    </p>
                  </div>

                  {/* Hairline-Separated Key Metrics (Tabular Monospace) */}
                  <div className="pt-3 border-t border-border-subtle grid grid-cols-3 gap-3">
                    {item.metrics.map((m) => (
                      <div key={m.label} className="min-w-0">
                        <div className="text-[11px] text-text-muted truncate">{m.label}</div>
                        <div
                          className={`mt-0.5 font-mono text-xs font-semibold tabular-nums truncate ${
                            m.tone === 'positive'
                              ? 'text-semantic-green'
                              : m.tone === 'caution'
                                ? 'text-semantic-amber'
                                : 'text-text-primary'
                          }`}
                        >
                          {m.value}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Single Clear Action Row */}
                <div className="pt-1 flex items-center gap-2">
                  {isFollowing ? (
                    <>
                      <button
                        type="button"
                        onClick={() => onOpenWorkspace(targetEngine, 'monitor')}
                        className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3.5 py-2 text-xs font-semibold text-text-primary hover:bg-surface-hover transition-colors whitespace-nowrap min-h-[40px]"
                      >
                        <span>Open Monitor</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setModalStrategy(item)}
                        className="inline-flex items-center justify-center rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover transition-colors whitespace-nowrap min-h-[40px]"
                      >
                        Adjust
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setModalStrategy(item)}
                      data-testid={`follow-btn-${item.id}`}
                      className="w-full inline-flex items-center justify-center rounded-md bg-accent-primary px-4 py-2 text-xs font-semibold text-white hover:bg-accent-primary-hover transition-colors whitespace-nowrap min-h-[40px]"
                    >
                      Follow Strategy
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Guided 2-Step Follow Modal */}
      <FollowStrategyModal
        open={modalStrategy !== null}
        strategy={modalStrategy}
        accounts={accounts}
        initialAccountId={targetAccount?.id ?? accounts[0]?.id ?? 'default'}
        config={config}
        customStrategyIds={customStrategies.map((s) => s.id)}
        utaState={utaState}
        authStatus={authStatus}
        getAccountStrategyLabel={getAccountStrategyLabel}
        onClose={() => setModalStrategy(null)}
        onSelectAccount={onSelectAccount}
        onUpdateConfig={onUpdateConfig}
        onUploadStrategySpec={onUploadStrategySpec}
        onUpdateStrategySpec={onUpdateStrategySpec}
        onActivateStrategySpec={onActivateStrategySpec}
        onDeactivateStrategySpec={onDeactivateStrategySpec}
        onToggleAccountPause={onToggleAccountPause}
        onUtaWriteRequest={onUtaWriteRequest}
        onUtaStateUpdated={onUtaStateUpdated}
        onFollowComplete={({ strategy, accountName }) => {
          setBanner({
            type: 'ok',
            text: `Now following ${strategy.name} on ${accountName}.`,
          });
        }}
        onOpenMonitor={(engine) => onOpenWorkspace(engine, 'monitor')}
      />
    </div>
  );
};
