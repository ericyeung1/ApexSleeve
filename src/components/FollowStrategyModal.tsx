import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Lock,
  ShieldCheck,
  X,
} from 'lucide-react';
import type { StrategySpec } from '../../shared/schemas/strategySpec';
import type {
  AccountProvisionResult,
  AccountSummary,
  AuthStatus,
  BotConfig,
  UpdateBotConfigInput,
} from '../../shared/schemas/trading';
import type {
  UtaPortfolioMode,
  UtaPortfolioStateResponse,
} from '../../shared/schemas/utaPortfolioSpec';
import type { MutationResult } from '../hooks/useTradingSocket';
import { formatUsdt } from '../utils/format';
import { getModeTextClass } from '../utils/modeStyles';
import {
  buildPresetFollowPatch,
  buildScaledUtaWeights,
  buildUtaFollowConfigPayload,
  computeRiskComfortValues,
  PORTFOLIO_SCALE_PRESETS,
  RISK_COMFORT_PRESETS,
  type PortfolioScaleLevel,
  type RiskComfortLevel,
  type StrategyCatalogItem,
} from '../utils/strategyCatalog';

interface FollowStrategyModalProps {
  open: boolean;
  strategy: StrategyCatalogItem | null;
  accounts: readonly AccountSummary[];
  initialAccountId: string;
  config: BotConfig;
  customStrategyIds: readonly string[];
  utaState: UtaPortfolioStateResponse | null;
  authStatus: AuthStatus;
  getAccountStrategyLabel: (account: AccountSummary) => string;
  onClose: () => void;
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
  onFollowComplete: (result: {
    strategy: StrategyCatalogItem;
    accountName: string;
    engine: 'single' | 'portfolio';
  }) => void;
  onOpenMonitor: (engine: 'single' | 'portfolio') => void;
}

type ModalStep = 'configure' | 'confirm' | 'done';

export const FollowStrategyModal: React.FC<FollowStrategyModalProps> = ({
  open,
  strategy,
  accounts,
  initialAccountId,
  customStrategyIds,
  utaState,
  authStatus,
  getAccountStrategyLabel,
  onClose,
  onSelectAccount,
  onUpdateConfig,
  onUploadStrategySpec,
  onUpdateStrategySpec,
  onActivateStrategySpec,
  onToggleAccountPause,
  onUtaWriteRequest,
  onUtaStateUpdated,
  onFollowComplete,
  onOpenMonitor,
}) => {
  const [step, setStep] = useState<ModalStep>('configure');
  const [accountId, setAccountId] = useState<string>(initialAccountId);
  const [riskComfort, setRiskComfort] = useState<RiskComfortLevel>('balanced');
  const [portfolioScale, setPortfolioScale] = useState<PortfolioScaleLevel>('balanced');
  const [utaRunMode, setUtaRunMode] = useState<UtaPortfolioMode>('PAPER');
  const [utaLinkedAccountId, setUtaLinkedAccountId] = useState<string>('');
  const [liveConfirmText, setLiveConfirmText] = useState('');
  const [executeSpotRebalance, setExecuteSpotRebalance] = useState(false);
  const [autoResume, setAutoResume] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [needsUnlockHint, setNeedsUnlockHint] = useState(false);
  const [completionSummary, setCompletionSummary] = useState<string>('');

  const selectedAccount = useMemo(
    () => accounts.find((a) => a.id === accountId) ?? accounts[0] ?? null,
    [accounts, accountId]
  );

  const eligibleUtaAccounts = useMemo(
    () => (utaState?.availableSubaccounts ?? []).filter((a) => !a.blockedReason),
    [utaState]
  );

  useEffect(() => {
    if (!open || !strategy) return;
    setStep('configure');
    setAccountId(initialAccountId || accounts[0]?.id || 'default');
    setRiskComfort('balanced');
    setPortfolioScale('balanced');
    setErrorMsg(null);
    setNeedsUnlockHint(false);
    setLiveConfirmText('');
    setAutoResume(true);

    if (strategy.kind === 'UTA_PORTFOLIO') {
      const boundId = utaState?.spec.subaccount.linkedApexAccountId ?? '';
      const currentMode = utaState?.spec.mode;
      if (boundId) {
        setUtaLinkedAccountId(boundId);
        setUtaRunMode(
          currentMode && currentMode !== 'BACKTEST_ONLY' ? currentMode : 'PAPER'
        );
      } else {
        setUtaLinkedAccountId('');
        setUtaRunMode('PAPER');
      }
    }
  }, [open, strategy, initialAccountId, accounts, utaState]);

  useEffect(() => {
    if (!selectedAccount) return;
    setExecuteSpotRebalance(
      selectedAccount.mode === 'DEMO' || selectedAccount.mode === 'TESTNET'
    );
  }, [selectedAccount]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, submitting, onClose]);

  if (!open || !strategy) return null;

  const isPortfolio = strategy.kind === 'UTA_PORTFOLIO';
  const riskPreview = computeRiskComfortValues(strategy, riskComfort);
  const scalePreview = buildScaledUtaWeights(portfolioScale);
  const selectedUtaAccount = eligibleUtaAccounts.find((a) => a.id === utaLinkedAccountId) ?? null;

  const handleSelectUtaAccount = (nextId: string) => {
    setUtaLinkedAccountId(nextId);
    if (!nextId) {
      setUtaRunMode('PAPER');
      return;
    }
    const acct = eligibleUtaAccounts.find((a) => a.id === nextId);
    if (acct) {
      setUtaRunMode(acct.mode as UtaPortfolioMode);
    }
  };

  const handleConfirmFollow = async () => {
    setSubmitting(true);
    setErrorMsg(null);
    setNeedsUnlockHint(false);

    try {
      if (isPortfolio) {
        if (utaRunMode === 'LIVE' && liveConfirmText.trim() !== 'ENABLE_UTA_LIVE') {
          setErrorMsg('Type ENABLE_UTA_LIVE to confirm Live Mainnet execution.');
          return;
        }

        // Bind linked account first if chosen and not already bound to the same ID
        if (
          selectedUtaAccount &&
          utaState?.spec.subaccount.linkedApexAccountId !== selectedUtaAccount.id
        ) {
          const bindRes = await onUtaWriteRequest<UtaPortfolioStateResponse>(
            '/api/uta-portfolio/subaccount',
            'POST',
            {
              dedicatedSubaccountId: selectedUtaAccount.id,
              subaccountLabel: selectedUtaAccount.name,
              bybitUid: selectedUtaAccount.bybitUid ?? '',
              linkedApexAccountId: selectedUtaAccount.id,
            }
          );
          if (bindRes.needsAuth) {
            setNeedsUnlockHint(true);
            return;
          }
          if (!bindRes.ok) {
            setErrorMsg(bindRes.error ?? 'Unable to link account to Multi-Sleeve Portfolio.');
            return;
          }
          if (bindRes.data) {
            onUtaStateUpdated(bindRes.data);
          }
        }

        const payload = buildUtaFollowConfigPayload({
          mode: utaRunMode,
          scale: portfolioScale,
          confirmationText: liveConfirmText,
        });
        const cfgRes = await onUtaWriteRequest<UtaPortfolioStateResponse>(
          '/api/uta-portfolio/config',
          'PATCH',
          payload
        );
        if (cfgRes.needsAuth) {
          setNeedsUnlockHint(true);
          return;
        }
        if (!cfgRes.ok || !cfgRes.data) {
          setErrorMsg(cfgRes.error ?? 'Unable to activate Multi-Sleeve Portfolio.');
          return;
        }

        onUtaStateUpdated(cfgRes.data);
        const scopeLabel = selectedUtaAccount
          ? `${selectedUtaAccount.name} (${utaRunMode})`
          : `Isolated Paper Simulation (${utaRunMode})`;
        setCompletionSummary(
          `Now following ${strategy.name} at ${cfgRes.data.computedGrossTarget.toFixed(2)}x gross target on ${scopeLabel}.`
        );
        setStep('done');
        onFollowComplete({
          strategy,
          accountName: scopeLabel,
          engine: 'portfolio',
        });
        return;
      }

      // Single-Strategy follow flow (Preset, Curated Template, or Uploaded Spec)
      if (!selectedAccount) {
        setErrorMsg('Select an account to follow this strategy.');
        return;
      }

      const targetId = selectedAccount.id;

      if (strategy.kind === 'BUILTIN_PRESET') {
        const patch = buildPresetFollowPatch(strategy, riskComfort);
        const res = await onUpdateConfig(patch, targetId);
        if (res.needsAuth) {
          setNeedsUnlockHint(true);
          return;
        }
        if (!res.ok) {
          setErrorMsg(res.error ?? 'Unable to apply strategy to account.');
          return;
        }
      } else {
        // TEMPLATE_SPEC or CUSTOM_SPEC
        let specIdToActivate = strategy.specId ?? '';

        if (strategy.kind === 'TEMPLATE_SPEC' && strategy.templateKey) {
          const tplRes = await fetch(
            `/api/strategies/example?template=${encodeURIComponent(strategy.templateKey)}`
          );
          if (!tplRes.ok) {
            setErrorMsg(`Could not load strategy template (HTTP ${tplRes.status}).`);
            return;
          }
          const tplData = (await tplRes.json()) as { spec?: StrategySpec };
          if (!tplData.spec) {
            setErrorMsg('Strategy template returned empty specification.');
            return;
          }
          specIdToActivate = tplData.spec.id;
          const specJson = JSON.stringify(tplData.spec, null, 2);
          const alreadyExists = customStrategyIds.includes(specIdToActivate);
          const saveRes = alreadyExists
            ? await onUpdateStrategySpec(specIdToActivate, specJson)
            : await onUploadStrategySpec(specJson);
          if (saveRes.needsAuth) {
            setNeedsUnlockHint(true);
            return;
          }
          if (!saveRes.ok) {
            setErrorMsg(saveRes.error ?? 'Failed to install strategy template.');
            return;
          }
        }

        if (!specIdToActivate) {
          setErrorMsg('Missing strategy identifier.');
          return;
        }

        const actRes = await onActivateStrategySpec(specIdToActivate, targetId, {
          executeInitialSpotRebalance:
            selectedAccount.mode !== 'PAPER' && strategy.supportsSpotOverlay
              ? executeSpotRebalance
              : undefined,
        });
        if (actRes.needsAuth) {
          setNeedsUnlockHint(true);
          return;
        }
        if (!actRes.ok) {
          setErrorMsg(actRes.error ?? 'Failed to activate strategy on account.');
          return;
        }
      }

      if (autoResume && selectedAccount.botPaused) {
        await onToggleAccountPause(targetId, false);
      }

      onSelectAccount(targetId);
      setCompletionSummary(
        `${selectedAccount.name} (${selectedAccount.mode}) is now following ${strategy.name}.`
      );
      setStep('done');
      onFollowComplete({
        strategy,
        accountName: selectedAccount.name,
        engine: 'single',
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/70 backdrop-blur-[2px] p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="follow-strategy-modal-title"
      data-testid="follow-strategy-modal"
    >
      <div className="w-full sm:max-w-lg rounded-t-2xl sm:rounded-xl border border-border-strong bg-surface-elevated shadow-2xl max-h-[92dvh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-border-subtle">
          <div className="min-w-0">
            <div className="text-[11px] font-medium text-text-muted">
              {step === 'configure'
                ? 'Step 1 of 2 · Choose account & comfort'
                : step === 'confirm'
                  ? 'Step 2 of 2 · Review & start following'
                  : 'Ready to trade'}
            </div>
            <h2
              id="follow-strategy-modal-title"
              className="mt-0.5 text-base font-semibold text-text-primary truncate"
            >
              {step === 'done' ? `Following ${strategy.name}` : `Follow ${strategy.name}`}
            </h2>
            <p className="text-xs text-text-secondary mt-0.5">{strategy.subtitle}</p>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label="Close follow strategy dialog"
            className="rounded-md p-2 text-text-muted hover:text-text-primary hover:bg-surface-hover transition-colors min-h-[44px] min-w-[44px] sm:min-h-[40px] sm:min-w-[40px] flex items-center justify-center shrink-0"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-5">
          {step === 'configure' && (
            <>
              {/* Account / Destination Selection */}
              {!isPortfolio ? (
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-text-primary">
                      1. Choose account
                    </span>
                    <span className="text-[11px] text-text-muted">
                      {accounts.length} available
                    </span>
                  </div>
                  <div className="space-y-2">
                    {accounts.map((acct) => {
                      const active = selectedAccount?.id === acct.id;
                      const currentLabel = getAccountStrategyLabel(acct);
                      return (
                        <button
                          key={acct.id}
                          type="button"
                          onClick={() => setAccountId(acct.id)}
                          data-testid={`follow-account-option-${acct.id}`}
                          className={`w-full text-left rounded-lg border px-3.5 py-3 transition-colors flex items-center justify-between gap-3 min-h-[56px] ${
                            active
                              ? 'border-accent-primary bg-accent-primary/10'
                              : 'border-border-subtle bg-surface hover:border-border-strong'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-2 text-xs">
                              <span className="font-semibold text-text-primary truncate">
                                {acct.name}
                              </span>
                              <span
                                className={`font-mono text-[11px] font-semibold ${getModeTextClass(
                                  acct.mode
                                )}`}
                              >
                                {acct.mode}
                              </span>
                            </div>
                            <div className="text-[11px] text-text-muted mt-0.5 truncate">
                              Currently: {currentLabel}
                              {acct.openPositionCount > 0
                                ? ` · ${acct.openPositionCount} open`
                                : ''}
                            </div>
                          </div>
                          <div className="text-right shrink-0">
                            <div className="font-mono text-xs font-semibold tabular-nums text-text-primary">
                              {formatUsdt(acct.totalEquity)}
                            </div>
                            <div className="text-[11px] text-text-muted">
                              {acct.botPaused ? 'Paused' : 'Active'}
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <div className="space-y-2.5">
                  <span className="block text-xs font-semibold text-text-primary">
                    1. Where should this portfolio run?
                  </span>
                  <div className="space-y-2">
                    <button
                      type="button"
                      onClick={() => handleSelectUtaAccount('')}
                      data-testid="follow-uta-paper-option"
                      className={`w-full text-left rounded-lg border px-3.5 py-3 transition-colors flex items-center justify-between gap-3 min-h-[56px] ${
                        !utaLinkedAccountId
                          ? 'border-accent-primary bg-accent-primary/10'
                          : 'border-border-subtle bg-surface hover:border-border-strong'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-text-primary">
                          Isolated Paper Simulation
                        </div>
                        <div className="text-[11px] text-text-muted mt-0.5">
                          Risk-free paper portfolio — no API keys or subaccount required
                        </div>
                      </div>
                      <span className="font-mono text-[11px] font-semibold text-semantic-amber shrink-0">
                        PAPER
                      </span>
                    </button>

                    {eligibleUtaAccounts.map((acct) => {
                      const active = utaLinkedAccountId === acct.id;
                      return (
                        <button
                          key={acct.id}
                          type="button"
                          onClick={() => handleSelectUtaAccount(acct.id)}
                          data-testid={`follow-uta-account-${acct.id}`}
                          className={`w-full text-left rounded-lg border px-3.5 py-3 transition-colors flex items-center justify-between gap-3 min-h-[56px] ${
                            active
                              ? 'border-accent-primary bg-accent-primary/10'
                              : 'border-border-subtle bg-surface hover:border-border-strong'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-text-primary truncate">
                              {acct.name}
                            </div>
                            <div className="text-[11px] text-text-muted mt-0.5">
                              {acct.mode === 'PAPER'
                                ? 'Paper portfolio linked to this account'
                                : 'Dedicated subaccount · Reuses account credentials'}
                            </div>
                          </div>
                          <span
                            className={`font-mono text-[11px] font-semibold shrink-0 ${
                              acct.mode === 'LIVE'
                                ? 'text-semantic-red'
                                : acct.mode === 'PAPER'
                                  ? 'text-semantic-amber'
                                  : 'text-accent-primary'
                            }`}
                          >
                            {acct.mode}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Risk Comfort / Portfolio Scale */}
              {!isPortfolio && strategy.kind === 'BUILTIN_PRESET' && (
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-text-primary">
                      2. Pick risk comfort
                    </span>
                    <span className="font-mono text-[11px] tabular-nums text-text-secondary">
                      {riskPreview.riskPerTradePct}% risk · {riskPreview.maxLeverage}x max
                    </span>
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    {RISK_COMFORT_PRESETS.map((tier) => {
                      const active = riskComfort === tier.id;
                      return (
                        <button
                          key={tier.id}
                          type="button"
                          onClick={() => setRiskComfort(tier.id)}
                          data-testid={`follow-risk-${tier.id}`}
                          className={`rounded-lg border px-3 py-2.5 text-left transition-colors min-h-[68px] ${
                            active
                              ? 'border-accent-primary bg-accent-primary/10'
                              : 'border-border-subtle bg-surface hover:border-border-strong'
                          }`}
                        >
                          <div className="text-xs font-semibold text-text-primary">
                            {tier.label}
                          </div>
                          <div className="mt-1 text-[11px] text-text-muted leading-snug">
                            {tier.id === 'balanced' ? 'Recommended' : `${tier.maxLeverageCap}x cap`}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-[11px] text-text-muted">
                    {RISK_COMFORT_PRESETS.find((r) => r.id === riskComfort)?.description}
                  </p>
                </div>
              )}

              {!isPortfolio && strategy.kind !== 'BUILTIN_PRESET' && (
                <div className="rounded-lg border border-border-subtle bg-surface px-3.5 py-3 text-xs space-y-1">
                  <div className="font-semibold text-text-primary">Pre-tuned strategy rules</div>
                  <p className="text-text-secondary leading-relaxed">
                    Uses this strategy&apos;s validated sizing and stops ({strategy.protectionLabel}). You can fine-tune parameters anytime in Advanced Setup.
                  </p>
                </div>
              )}

              {isPortfolio && (
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-text-primary">
                      2. Portfolio exposure scale
                    </span>
                    <span className="font-mono text-[11px] tabular-nums text-text-secondary">
                      {scalePreview.grossTarget.toFixed(2)}x gross target
                    </span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    {PORTFOLIO_SCALE_PRESETS.map((tier) => {
                      const active = portfolioScale === tier.id;
                      return (
                        <button
                          key={tier.id}
                          type="button"
                          onClick={() => setPortfolioScale(tier.id)}
                          data-testid={`follow-scale-${tier.id}`}
                          className={`rounded-lg border px-3 py-2.5 text-left transition-colors min-h-[64px] ${
                            active
                              ? 'border-accent-primary bg-accent-primary/10'
                              : 'border-border-subtle bg-surface hover:border-border-strong'
                          }`}
                        >
                          <div className="text-xs font-semibold text-text-primary">
                            {tier.label}
                          </div>
                          <div className="mt-1 text-[11px] text-text-muted leading-snug">
                            {tier.id === 'balanced' ? 'Recommended' : tier.id === 'standard' ? 'Full benchmark' : 'Lower swings'}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </>
          )}

          {step === 'confirm' && (
            <div className="space-y-4">
              <div className="divide-y divide-border-subtle border-y border-border-subtle text-xs">
                <div className="py-2.5 flex items-center justify-between gap-4">
                  <span className="text-text-muted">Strategy</span>
                  <span className="font-semibold text-text-primary text-right">
                    {strategy.name}
                  </span>
                </div>
                <div className="py-2.5 flex items-center justify-between gap-4">
                  <span className="text-text-muted">Account</span>
                  <span className="font-semibold text-text-primary text-right">
                    {isPortfolio
                      ? selectedUtaAccount
                        ? `${selectedUtaAccount.name} (${utaRunMode})`
                        : `Isolated Paper (${utaRunMode})`
                      : selectedAccount
                        ? `${selectedAccount.name} (${selectedAccount.mode})`
                        : '—'}
                  </span>
                </div>
                <div className="py-2.5 flex items-center justify-between gap-4">
                  <span className="text-text-muted">Schedule</span>
                  <span className="text-text-secondary text-right">{strategy.cadenceLabel}</span>
                </div>
                <div className="py-2.5 flex items-center justify-between gap-4">
                  <span className="text-text-muted">Risk &amp; Limits</span>
                  <span className="font-mono tabular-nums text-text-primary text-right">
                    {isPortfolio
                      ? `${scalePreview.grossTarget.toFixed(2)}x gross · 7 sleeves`
                      : strategy.kind === 'BUILTIN_PRESET'
                        ? `${riskPreview.riskPerTradePct}% risk · Max ${riskPreview.maxLeverage}x`
                        : strategy.protectionLabel}
                  </span>
                </div>
              </div>

              {!isPortfolio && selectedAccount && (
                <p className="text-xs text-text-secondary leading-relaxed">
                  Switching will replace{' '}
                  <strong className="text-text-primary">
                    {getAccountStrategyLabel(selectedAccount)}
                  </strong>{' '}
                  on {selectedAccount.name}. You can pause or switch back at any time.
                </p>
              )}

              {!isPortfolio && selectedAccount?.botPaused && (
                <label className="flex items-center gap-2.5 text-xs text-text-secondary cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={autoResume}
                    onChange={(e) => setAutoResume(e.target.checked)}
                    className="h-4 w-4 accent-accent-primary rounded"
                  />
                  <span>Automatically resume {selectedAccount.name} after switching</span>
                </label>
              )}

              {!isPortfolio &&
                strategy.supportsSpotOverlay &&
                selectedAccount &&
                selectedAccount.mode !== 'PAPER' && (
                  <label className="flex items-center gap-2.5 text-xs text-text-secondary cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={executeSpotRebalance}
                      onChange={(e) => setExecuteSpotRebalance(e.target.checked)}
                      className="h-4 w-4 accent-accent-primary rounded"
                    />
                    <span>
                      Execute initial Spot BTC collateral rebalance on {selectedAccount.mode}
                    </span>
                  </label>
                )}

              {isPortfolio && utaRunMode === 'LIVE' && (
                <div className="space-y-1.5">
                  <label
                    htmlFor="follow-uta-live-confirm"
                    className="block text-xs font-medium text-semantic-red"
                  >
                    Type ENABLE_UTA_LIVE to confirm real-funds execution
                  </label>
                  <input
                    id="follow-uta-live-confirm"
                    type="text"
                    value={liveConfirmText}
                    onChange={(e) => setLiveConfirmText(e.target.value)}
                    placeholder="ENABLE_UTA_LIVE"
                    className="w-full rounded-md border border-semantic-red/50 bg-surface px-3 py-2 font-mono text-xs text-text-primary min-h-[40px]"
                  />
                </div>
              )}

              {!authStatus.authenticated && (
                <div className="flex items-start gap-2.5 rounded-lg border border-border-strong bg-surface px-3.5 py-2.5 text-xs text-text-secondary">
                  <Lock className="h-4 w-4 text-text-muted shrink-0 mt-0.5" aria-hidden="true" />
                  <span>
                    Controls are currently locked. Clicking <strong>Start Following</strong> will prompt you to unlock first without losing your selection.
                  </span>
                </div>
              )}

              {needsUnlockHint && (
                <div
                  role="status"
                  className="flex items-start gap-2.5 rounded-lg border border-semantic-amber/50 bg-semantic-amber-muted/30 px-3.5 py-2.5 text-xs text-semantic-amber"
                >
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                  <span>
                    Unlock your session in the passcode dialog, then click{' '}
                    <strong>Start Following</strong> again to apply.
                  </span>
                </div>
              )}

              {errorMsg && (
                <div
                  role="alert"
                  className="rounded-lg border border-semantic-red/50 bg-semantic-red-muted/30 px-3.5 py-2.5 text-xs text-semantic-red"
                >
                  {errorMsg}
                </div>
              )}
            </div>
          )}

          {step === 'done' && (
            <div className="py-4 text-center space-y-3">
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-semantic-green-muted/40 text-semantic-green">
                <CheckCircle2 className="h-6 w-6" aria-hidden="true" />
              </div>
              <div className="space-y-1">
                <p className="text-sm font-semibold text-text-primary">
                  Strategy Active
                </p>
                <p className="text-xs text-text-secondary max-w-sm mx-auto leading-relaxed">
                  {completionSummary}
                </p>
              </div>
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="flex items-center justify-between gap-2.5 px-5 pt-3.5 pb-[calc(0.875rem+env(safe-area-inset-bottom,0px))] sm:pb-3.5 border-t border-border-subtle bg-surface/60">
          {step === 'configure' && (
            <>
              <button
                type="button"
                onClick={onClose}
                className="rounded-md border border-border-strong bg-surface px-4 py-2 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover transition-colors min-h-[44px] sm:min-h-[38px]"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  setErrorMsg(null);
                  setStep('confirm');
                }}
                data-testid="follow-continue-btn"
                className="inline-flex items-center gap-1.5 rounded-md bg-accent-primary px-4 py-2 text-xs font-semibold text-white hover:bg-accent-primary-hover transition-colors min-h-[44px] sm:min-h-[38px]"
              >
                <span>Continue to Review</span>
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </>
          )}

          {step === 'confirm' && (
            <>
              <button
                type="button"
                disabled={submitting}
                onClick={() => {
                  setErrorMsg(null);
                  setStep('configure');
                }}
                className="inline-flex items-center gap-1.5 rounded-md border border-border-strong bg-surface px-4 py-2 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover disabled:opacity-50 transition-colors min-h-[44px] sm:min-h-[38px]"
              >
                <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Back</span>
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleConfirmFollow()}
                data-testid="follow-confirm-btn"
                className="inline-flex items-center gap-1.5 rounded-md bg-accent-primary px-4 py-2 text-xs font-semibold text-white hover:bg-accent-primary-hover disabled:opacity-50 transition-colors min-h-[44px] sm:min-h-[38px]"
              >
                <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{submitting ? 'Starting...' : 'Start Following'}</span>
              </button>
            </>
          )}

          {step === 'done' && (
            <>
              <button
                type="button"
                onClick={onClose}
                data-testid="follow-done-btn"
                className="rounded-md border border-border-strong bg-surface px-4 py-2 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover transition-colors min-h-[44px] sm:min-h-[38px]"
              >
                Done
              </button>
              <button
                type="button"
                onClick={() => {
                  const eng = isPortfolio ? 'portfolio' : 'single';
                  onClose();
                  onOpenMonitor(eng);
                }}
                data-testid="follow-view-monitor-btn"
                className="inline-flex items-center gap-1.5 rounded-md bg-accent-primary px-4 py-2 text-xs font-semibold text-white hover:bg-accent-primary-hover transition-colors min-h-[44px] sm:min-h-[38px]"
              >
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
                <span>View Live Monitor</span>
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
