import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Rocket, ShieldCheck, X } from 'lucide-react';
import type {
  AccountSummary,
  BotConfig,
  LabRunDetail,
} from '../../shared/schemas/trading';
import { getModeTextClass } from '../utils/modeStyles';

interface ParsedFrozenSpec {
  universe?: {
    symbolMode?: string;
    symbols?: string[];
    rankBy?: string;
    topN?: number | null;
    timeframe?: string;
    benchmarkSymbol?: string;
    maxConcurrentPositions?: number;
  };
  risk?: {
    sizingMode?: string;
    slotNotionalPct?: number | null;
    riskPerTradePct?: number;
    marginMode?: string;
    isolatedMarginCapPct?: number | null;
    maxLeverage?: number;
    maxGrossLeverageCap?: number;
    slMode?: string;
    slFixedPct?: number | null;
    slAtrMultiplier?: number;
    slMinPct?: number;
    slMaxPct?: number;
    tpRMultiple?: number | null;
    trailingStop?: string;
    maxHoldBars?: number | null;
    orderMode?: string;
  };
  rules?: {
    filters?: {
      cooldownBarsAfterStop?: number;
      reentryLockoutAfterStop?: boolean;
      minFunding24hSkipEntry?: number | null;
      minFunding24hForceExit?: number | null;
    };
  };
  spotCollateralOverlay?: {
    enabled?: boolean;
    symbol?: string;
    targetWeight?: number;
    rebalanceFreq?: string;
    usdtBorrowAprPct?: number;
    btcHaircutPct?: number;
    spotFeeBps?: number;
  };
}

interface StrategyLabDeployModalProps {
  open: boolean;
  run: LabRunDetail | null;
  accounts: readonly AccountSummary[];
  defaultAccountId: string;
  currentConfig: BotConfig;
  notices: readonly string[];
  deploying: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: (accountId: string, executeInitialSpotRebalance?: boolean) => Promise<void>;
}

interface DiffRow {
  label: string;
  liveValue: string;
  labValue: string;
  changed: boolean;
}

export const StrategyLabDeployModal: React.FC<StrategyLabDeployModalProps> = ({
  open,
  run,
  accounts,
  defaultAccountId,
  currentConfig,
  notices,
  deploying,
  error,
  onClose,
  onConfirm,
}) => {
  const [selectedAccountId, setSelectedAccountId] = useState<string>(defaultAccountId);

  useEffect(() => {
    if (open) {
      const validDefault = accounts.some((a) => a.id === defaultAccountId)
        ? defaultAccountId
        : (accounts[0]?.id ?? 'default');
      setSelectedAccountId(validDefault);
    }
  }, [open, defaultAccountId, accounts]);

  const targetAccount = useMemo(
    () => accounts.find((a) => a.id === selectedAccountId) ?? accounts[0] ?? null,
    [accounts, selectedAccountId]
  );

  const [executeInitialSpotRebalance, setExecuteInitialSpotRebalance] = useState<boolean>(false);

  useEffect(() => {
    const mode = targetAccount?.mode;
    setExecuteInitialSpotRebalance(mode === 'TESTNET' || mode === 'DEMO');
  }, [targetAccount?.id, targetAccount?.mode, open]);

  const diffRows = useMemo<DiffRow[]>(() => {
    if (!run || !targetAccount) return [];
    const cfg = run.config;
    const isTargetCurrent =
      currentConfig.preset === targetAccount.preset &&
      currentConfig.orderMode === targetAccount.orderMode;

    let parsedSpec: ParsedFrozenSpec | null = null;
    if (run.strategySpecJson) {
      try {
        parsedSpec = JSON.parse(run.strategySpecJson) as ParsedFrozenSpec;
      } catch {
        parsedSpec = null;
      }
    }

    const labStrategyLabel =
      run.sourceType === 'CUSTOM_SPEC'
        ? `CUSTOM_STRATEGY (${run.strategyId ?? run.name})`
        : (run.preset ?? 'D34_ST34_ISO1Pct');

    const universeLabel =
      parsedSpec?.universe?.symbolMode === 'DYNAMIC_TOP_N'
        ? `DYNAMIC_TOP_N · Top ${parsedSpec.universe.topN ?? 10} (${parsedSpec.universe.rankBy ?? 'LOSER_RET_24H'})`
        : `FIXED · ${(parsedSpec?.universe?.symbols?.length ?? cfg.symbols.length)} pair(s)`;

    const sizingLabel =
      parsedSpec?.risk?.sizingMode === 'FIXED_NOTIONAL_PCT'
        ? `Fixed Slot ${parsedSpec.risk.slotNotionalPct ?? 10}% equity`
        : `Risk ${parsedSpec?.risk?.riskPerTradePct ?? cfg.riskPerTradePct}% / trade`;

    const slLabel =
      parsedSpec?.risk?.slMode === 'FIXED_PCT'
        ? `Fixed ${parsedSpec.risk.slFixedPct ?? 20}% (clamp ${parsedSpec.risk.slMinPct ?? cfg.slMinDistancePct}%–${parsedSpec.risk.slMaxPct ?? cfg.slMaxDistancePct}%)`
        : `${parsedSpec?.risk?.slAtrMultiplier ?? cfg.slAtrMultiplier}x ATR (${parsedSpec?.risk?.slMinPct ?? cfg.slMinDistancePct}%–${parsedSpec?.risk?.slMaxPct ?? cfg.slMaxDistancePct}%)`;

    const tpLabel =
      parsedSpec?.risk?.trailingStop === 'ATR' || cfg.useTrailingAtrStop
        ? `Trailing ${cfg.trailingAtrMultiplier}x ATR`
        : (parsedSpec?.risk?.tpRMultiple ?? cfg.tpRMultiple) !== null
          ? `Fixed ${parsedSpec?.risk?.tpRMultiple ?? cfg.tpRMultiple}R`
          : 'Signal Exit Only';

    const exitsExtra = [
      parsedSpec?.risk?.maxHoldBars ? `TimeStop ${parsedSpec.risk.maxHoldBars} bars` : null,
      parsedSpec?.rules?.filters?.minFunding24hForceExit !== null &&
      parsedSpec?.rules?.filters?.minFunding24hForceExit !== undefined
        ? `FundingExit ${parsedSpec.rules.filters.minFunding24hForceExit}`
        : null,
      `Cooldown ${parsedSpec?.rules?.filters?.cooldownBarsAfterStop ?? cfg.cooldownBars} bars`,
      `Lockout ${parsedSpec?.rules?.filters?.reentryLockoutAfterStop === false ? 'OFF' : 'ON'}`,
    ]
      .filter(Boolean)
      .join(' · ');

    const overlay = parsedSpec?.spotCollateralOverlay;
    const overlayLabel = overlay?.enabled
      ? `${Math.round((overlay.targetWeight ?? 1) * 100)}% ${overlay.symbol ?? 'BTCUSDT'} (${overlay.rebalanceFreq ?? 'QUARTERLY'} · ${overlay.usdtBorrowAprPct ?? 12}% APR · ${overlay.btcHaircutPct ?? 5}% haircut · ${overlay.spotFeeBps ?? 10} bps)`
      : 'Disabled';

    const rows: DiffRow[] = [
      {
        label: 'Strategy / Preset',
        liveValue: targetAccount.preset,
        labValue: labStrategyLabel,
        changed: targetAccount.preset !== (run.sourceType === 'CUSTOM_SPEC' ? 'CUSTOM_STRATEGY' : (run.preset ?? '')),
      },
      {
        label: 'Universe & Scanner',
        liveValue: isTargetCurrent ? `${currentConfig.tradingSymbols.length} tracked pair(s)` : 'Account default',
        labValue: `${universeLabel} · BM ${parsedSpec?.universe?.benchmarkSymbol ?? cfg.benchmarkSymbol}`,
        changed: true,
      },
      {
        label: 'Timeframe / Slots',
        liveValue: isTargetCurrent ? currentConfig.btcTimeframeOverride : 'Account default',
        labValue: `${parsedSpec?.universe?.timeframe ?? cfg.timeframe} · max ${parsedSpec?.universe?.maxConcurrentPositions ?? cfg.maxConcurrentPositions} pos`,
        changed: isTargetCurrent ? currentConfig.btcTimeframeOverride !== cfg.timeframe : true,
      },
      {
        label: 'Sizing & Margin',
        liveValue: isTargetCurrent ? `${currentConfig.riskPerTradePct}% risk` : targetAccount.riskProfile,
        labValue: `${sizingLabel} · ${parsedSpec?.risk?.marginMode ?? (cfg.isolatedMarginCapPct !== null ? 'ISOLATED' : 'CROSS')}${
          (parsedSpec?.risk?.isolatedMarginCapPct ?? cfg.isolatedMarginCapPct) !== null &&
          parsedSpec?.risk?.marginMode !== 'CROSS'
            ? ` (${parsedSpec?.risk?.isolatedMarginCapPct ?? cfg.isolatedMarginCapPct}%)`
            : ''
        }`,
        changed: true,
      },
      {
        label: 'Max Leverage / Gross Cap',
        liveValue: isTargetCurrent
          ? `${currentConfig.maxLeverage}x / ${currentConfig.maxGrossLeverageCap}x`
          : 'Account default',
        labValue: `${parsedSpec?.risk?.maxLeverage ?? cfg.maxLeverage}x / ${parsedSpec?.risk?.maxGrossLeverageCap ?? cfg.maxGrossLeverageCap}x`,
        changed: true,
      },
      {
        label: 'Order Mode',
        liveValue: targetAccount.orderMode,
        labValue: parsedSpec?.risk?.orderMode ?? cfg.orderMode,
        changed: targetAccount.orderMode !== (parsedSpec?.risk?.orderMode ?? cfg.orderMode),
      },
      {
        label: 'Stops & Targets',
        liveValue: isTargetCurrent
          ? `${currentConfig.slAtrMultiplier}x ATR / ${currentConfig.tpRMultiple}R`
          : 'Account default',
        labValue: `${slLabel} · ${tpLabel}`,
        changed: true,
      },
      {
        label: 'Exits, Funding & Lockout',
        liveValue: 'Account defaults',
        labValue: exitsExtra,
        changed: true,
      },
      {
        label: 'Spot Collateral Overlay (UTA)',
        liveValue: 'None / Current',
        labValue: overlayLabel,
        changed: Boolean(overlay?.enabled),
      },
    ];
    return rows;
  }, [run, targetAccount, currentConfig]);

  if (!open || !run) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="lab-deploy-modal-title"
      data-testid="lab-deploy-modal"
    >
      <div className="w-full max-w-2xl max-h-[90dvh] overflow-y-auto rounded-lg border border-border-strong bg-surface-elevated p-5 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3
              id="lab-deploy-modal-title"
              className="text-sm font-semibold text-text-primary flex items-center gap-2"
            >
              <Rocket className="h-4 w-4 text-accent-primary" aria-hidden="true" />
              Deploy Strategy Lab Run to Account
            </h3>
            <p className="text-xs text-text-muted mt-0.5">
              Review the exact side-by-side configuration diff before activating &ldquo;{run.name}&rdquo; on a Bybit account.
            </p>
          </div>
          <button
            type="button"
            aria-label="Close deploy modal"
            onClick={onClose}
            className="inline-flex items-center justify-center rounded-md p-1.5 text-text-muted hover:text-text-primary hover:bg-surface-hover min-h-[44px] min-w-[44px] sm:min-h-[36px] sm:min-w-[36px] shrink-0"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Account selector & mode preservation callout */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label
              htmlFor="lab-deploy-account-select"
              className="block text-xs text-text-muted mb-1"
            >
              Target Bybit Account
            </label>
            <select
              id="lab-deploy-account-select"
              value={selectedAccountId}
              onChange={(e) => setSelectedAccountId(e.target.value)}
              className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs text-text-primary min-h-[40px]"
            >
              {accounts.map((acc) => (
                <option key={acc.id} value={acc.id}>
                  {acc.name} ({acc.mode} · {acc.preset})
                </option>
              ))}
            </select>
          </div>

          <div className="rounded-md border border-border-subtle bg-surface px-3 py-2 flex items-center gap-2.5">
            <ShieldCheck className="h-4 w-4 text-semantic-green shrink-0" aria-hidden="true" />
            <div className="text-xs">
              <div className="font-medium text-text-primary">
                Mode Preserved:{' '}
                <span className={`font-mono ${getModeTextClass(targetAccount?.mode ?? 'PAPER')}`}>
                  {targetAccount?.mode ?? 'PAPER'}
                </span>
              </div>
              <div className="text-[11px] text-text-muted">
                Deploying never switches TRADING_MODE to MAINNET.
              </div>
            </div>
          </div>
        </div>

        {/* Bybit UTA Provisioning & Spot Rebalance Opt-in for live/demo/testnet accounts */}
        {targetAccount && targetAccount.mode !== 'PAPER' && (
          <label className="flex items-start gap-2.5 rounded-md border border-border-subtle bg-surface px-3 py-2.5 cursor-pointer select-none">
            <input
              type="checkbox"
              data-testid="lab-deploy-spot-rebalance-checkbox"
              checked={executeInitialSpotRebalance}
              onChange={(e) => setExecuteInitialSpotRebalance(e.target.checked)}
              className="mt-0.5 h-3.5 w-3.5 accent-accent-primary rounded"
            />
            <span className="text-xs text-text-secondary leading-snug">
              <strong className="font-medium text-text-primary">
                Execute initial Spot BTC rebalance now
              </strong>{' '}
              — Auto-provisions Bybit UTA margin mode, One-Way position mode, and BTC collateral
              switch on <span className="font-mono">{targetAccount.mode}</span>, and immediately
              rebalances Spot BTC if enabled in the strategy.
            </span>
          </label>
        )}

        {/* Open positions safety warning */}
        {targetAccount && targetAccount.openPositionCount > 0 && (
          <div
            role="alert"
            className="rounded-md border border-semantic-amber/50 bg-semantic-amber-muted/25 px-3 py-2.5 flex items-start gap-2.5 text-xs text-semantic-amber"
          >
            <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
            <div>
              <span className="font-semibold">
                {targetAccount.name} currently has {targetAccount.openPositionCount} open position
                {targetAccount.openPositionCount === 1 ? '' : 's'}.
              </span>{' '}
              Activating a new strategy will apply to future closed-candle evaluations; existing positions remain protected by their exchange-native stops until closed.
            </div>
          </div>
        )}

        {/* Side-by-Side Config Diff Table */}
        <div className="rounded-md border border-border-subtle bg-surface overflow-hidden">
          <div className="border-b border-border-subtle px-3 py-2 text-[11px] font-semibold uppercase tracking-wide text-text-muted">
            Configuration Diff (Live vs. Tested Lab Run)
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-border-subtle text-[11px] text-text-muted">
                  <th className="py-2 px-3">Parameter</th>
                  <th className="py-2 px-3">Current Account</th>
                  <th className="py-2 px-3">Strategy Lab Run</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle/70">
                {diffRows.map((row) => (
                  <tr key={row.label} className={row.changed ? 'bg-accent-primary/5' : ''}>
                    <td className="py-2 px-3 text-text-secondary font-medium">{row.label}</td>
                    <td className="py-2 px-3 font-mono text-text-muted">{row.liveValue}</td>
                    <td
                      className={`py-2 px-3 font-mono ${
                        row.changed ? 'text-accent-primary font-semibold' : 'text-text-secondary'
                      }`}
                    >
                      {row.labValue}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* Phase-2 Parity Notices */}
        {notices.length > 0 && (
          <div className="rounded-md border border-border-subtle bg-surface p-3 space-y-1.5">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-semantic-amber">
              Live Execution Parity Notices
            </div>
            <ul className="list-disc pl-4 space-y-1 text-[11px] text-text-secondary">
              {notices.map((n, idx) => (
                <li key={idx}>{n}</li>
              ))}
            </ul>
          </div>
        )}

        {error && (
          <p role="alert" className="text-xs text-semantic-red">
            {error}
          </p>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-border-subtle">
          <button
            type="button"
            disabled={deploying}
            onClick={onClose}
            className="rounded-md border border-border-strong bg-surface px-4 py-2 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover min-h-[44px] sm:min-h-[40px]"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={deploying || !targetAccount}
            onClick={() =>
              targetAccount &&
              void onConfirm(
                targetAccount.id,
                targetAccount.mode !== 'PAPER' ? executeInitialSpotRebalance : undefined
              )
            }
            data-testid="lab-confirm-deploy-btn"
            className="inline-flex items-center gap-1.5 rounded-md bg-accent-primary px-4 py-2 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover disabled:opacity-50 min-h-[44px] sm:min-h-[40px]"
          >
            <Rocket className="h-3.5 w-3.5" aria-hidden="true" />
            {deploying ? 'Deploying...' : `Confirm & Deploy to ${targetAccount?.name ?? 'Account'}`}
          </button>
        </div>
      </div>
    </div>
  );
};
