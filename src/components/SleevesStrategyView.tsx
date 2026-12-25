import React, { useEffect, useState } from 'react';
import { Save } from 'lucide-react';
import type {
  BotConfig,
  DashboardState,
  OrderMode,
  PostOnlyFallback,
  PresetName,
  Timeframe,
  UpdateBotConfigInput,
} from '../../shared/schemas/trading';
import { formatPrice, formatUsdt } from '../utils/format';

interface SleevesStrategyViewProps {
  state: DashboardState;
  onUpdateConfig: (patch: UpdateBotConfigInput) => Promise<{ ok: boolean; error?: string }>;
  onToggleSleeve: (sleeveId: string, enabled: boolean) => Promise<{ ok: boolean; error?: string }>;
}

export const SleevesStrategyView: React.FC<SleevesStrategyViewProps> = ({
  state,
  onUpdateConfig,
  onToggleSleeve,
}) => {
  const { config, sleeves } = state;

  const [preset, setPreset] = useState<PresetName>(config.preset);
  const [riskProfile, setRiskProfile] = useState<BotConfig['riskProfile']>(config.riskProfile);
  const [riskPerTradePct, setRiskPerTradePct] = useState(config.riskPerTradePct);
  const [maxLeverage, setMaxLeverage] = useState(config.maxLeverage);
  const [slAtrMultiplier, setSlAtrMultiplier] = useState(config.slAtrMultiplier);
  const [slMinDistancePct, setSlMinDistancePct] = useState(config.slMinDistancePct);
  const [slMaxDistancePct, setSlMaxDistancePct] = useState(config.slMaxDistancePct);
  const [tpRMultiple, setTpRMultiple] = useState(config.tpRMultiple);
  const [useTrailingAtrStop, setUseTrailingAtrStop] = useState(config.useTrailingAtrStop);
  const [trailingAtrMultiplier, setTrailingAtrMultiplier] = useState(config.trailingAtrMultiplier);
  const [orderMode, setOrderMode] = useState<OrderMode>(config.orderMode);
  const [postOnlyTimeoutSec, setPostOnlyTimeoutSec] = useState(config.postOnlyTimeoutSec);
  const [postOnlyFallback, setPostOnlyFallback] = useState<PostOnlyFallback>(
    config.postOnlyFallback
  );
  const [chaseMaxAttempts, setChaseMaxAttempts] = useState(config.chaseMaxAttempts);
  const [chaseIntervalSec, setChaseIntervalSec] = useState(config.chaseIntervalSec);
  const [chaseMaxDriftBps, setChaseMaxDriftBps] = useState(config.chaseMaxDriftBps);
  const [twapSlices, setTwapSlices] = useState(config.twapSlices);
  const [twapIntervalSec, setTwapIntervalSec] = useState(config.twapIntervalSec);
  const [btcTimeframeOverride, setBtcTimeframeOverride] = useState<Timeframe>(
    config.btcTimeframeOverride
  );

  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);

  useEffect(() => {
    setPreset(config.preset);
    setRiskProfile(config.riskProfile);
    setRiskPerTradePct(config.riskPerTradePct);
    setMaxLeverage(config.maxLeverage);
    setSlAtrMultiplier(config.slAtrMultiplier);
    setSlMinDistancePct(config.slMinDistancePct);
    setSlMaxDistancePct(config.slMaxDistancePct);
    setTpRMultiple(config.tpRMultiple);
    setUseTrailingAtrStop(config.useTrailingAtrStop);
    setTrailingAtrMultiplier(config.trailingAtrMultiplier);
    setOrderMode(config.orderMode);
    setPostOnlyTimeoutSec(config.postOnlyTimeoutSec);
    setPostOnlyFallback(config.postOnlyFallback);
    setChaseMaxAttempts(config.chaseMaxAttempts);
    setChaseIntervalSec(config.chaseIntervalSec);
    setChaseMaxDriftBps(config.chaseMaxDriftBps);
    setTwapSlices(config.twapSlices);
    setTwapIntervalSec(config.twapIntervalSec);
    setBtcTimeframeOverride(config.btcTimeframeOverride);
  }, [config]);

  const applyRiskProfile = (profile: 'BALANCED' | 'AGGRESSIVE') => {
    setRiskProfile(profile);
    if (profile === 'BALANCED') {
      setRiskPerTradePct(6);
      setMaxLeverage(5);
    } else {
      setRiskPerTradePct(10);
      setMaxLeverage(8);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setFeedback(null);
    const res = await onUpdateConfig({
      preset,
      riskProfile,
      riskPerTradePct,
      maxLeverage,
      slAtrMultiplier,
      slMinDistancePct,
      slMaxDistancePct,
      tpRMultiple,
      useTrailingAtrStop,
      trailingAtrMultiplier,
      orderMode,
      postOnlyTimeoutSec,
      postOnlyFallback,
      chaseMaxAttempts,
      chaseIntervalSec,
      chaseMaxDriftBps,
      twapSlices,
      twapIntervalSec,
      btcTimeframeOverride,
    });
    setSaving(false);
    if (res.ok) {
      setFeedback({ type: 'ok', text: 'Strategy and execution parameters saved.' });
    } else if (res.error) {
      setFeedback({ type: 'err', text: res.error });
    }
  };

  const handleSleeveSwitch = async (id: string, nextEnabled: boolean) => {
    setTogglingId(id);
    await onToggleSleeve(id, nextEnabled);
    setTogglingId(null);
  };

  return (
    <div className="space-y-5">
      {/* Preset & Parameter Editor */}
      <form
        onSubmit={handleSave}
        className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-4"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-text-primary">Strategy Preset & Execution Rules</h2>
            <p className="text-xs text-text-muted mt-0.5">
              Evaluates strictly on confirmed closed candles. Orders execute at next candle open with exchange-native SL/TP.
            </p>
          </div>
          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center justify-center gap-2 rounded-md bg-accent-primary px-4 py-2 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover disabled:opacity-50 transition-colors whitespace-nowrap min-h-[42px]"
          >
            <Save className="h-3.5 w-3.5" aria-hidden="true" />
            {saving ? 'Saving...' : 'Save Strategy Config'}
          </button>
        </div>

        {/* Preset & Risk Quick Selectors */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <div className="rounded-md border border-border-subtle bg-surface p-3 space-y-2">
            <span className="block text-xs font-medium text-text-secondary">Sleeve Preset</span>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setPreset('8Sleeve_Dual')}
                className={`rounded-md border px-3 py-2 text-left transition-colors min-h-[44px] ${
                  preset === '8Sleeve_Dual'
                    ? 'border-accent-primary bg-accent-primary/15 text-text-primary'
                    : 'border-border-subtle bg-surface-elevated text-text-secondary hover:bg-surface-hover'
                }`}
              >
                <div className="text-xs font-semibold">8Sleeve_Dual</div>
                <div className="text-[11px] text-text-muted">Engine A + B · 4 coins</div>
              </button>
              <button
                type="button"
                onClick={() => setPreset('4Coin_Keltner')}
                className={`rounded-md border px-3 py-2 text-left transition-colors min-h-[44px] ${
                  preset === '4Coin_Keltner'
                    ? 'border-accent-primary bg-accent-primary/15 text-text-primary'
                    : 'border-border-subtle bg-surface-elevated text-text-secondary hover:bg-surface-hover'
                }`}
              >
                <div className="text-xs font-semibold">4Coin_Keltner</div>
                <div className="text-[11px] text-text-muted">Engine A only · 4H</div>
              </button>
            </div>
          </div>

          <div className="rounded-md border border-border-subtle bg-surface p-3 space-y-2">
            <span className="block text-xs font-medium text-text-secondary">Sizing Risk Profile</span>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => applyRiskProfile('BALANCED')}
                className={`rounded-md border px-3 py-2 text-left transition-colors min-h-[44px] ${
                  riskProfile === 'BALANCED'
                    ? 'border-accent-primary bg-accent-primary/15 text-text-primary'
                    : 'border-border-subtle bg-surface-elevated text-text-secondary hover:bg-surface-hover'
                }`}
              >
                <div className="text-xs font-semibold">Balanced</div>
                <div className="text-[11px] text-text-muted font-mono whitespace-nowrap">
                  6% risk · 5x max
                </div>
              </button>
              <button
                type="button"
                onClick={() => applyRiskProfile('AGGRESSIVE')}
                className={`rounded-md border px-3 py-2 text-left transition-colors min-h-[44px] ${
                  riskProfile === 'AGGRESSIVE'
                    ? 'border-accent-primary bg-accent-primary/15 text-text-primary'
                    : 'border-border-subtle bg-surface-elevated text-text-secondary hover:bg-surface-hover'
                }`}
              >
                <div className="text-xs font-semibold">Aggressive</div>
                <div className="text-[11px] text-text-muted font-mono whitespace-nowrap">
                  10% risk · 8x max
                </div>
              </button>
            </div>
          </div>
        </div>

        {/* Numeric Parameter Grid */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <div>
            <label htmlFor="param-risk-pct" className="block text-xs text-text-muted mb-1">
              Risk / Trade (%)
            </label>
            <input
              id="param-risk-pct"
              type="number"
              step="0.5"
              min="0.5"
              max="25"
              value={riskPerTradePct}
              onChange={(e) => {
                setRiskProfile('CUSTOM');
                setRiskPerTradePct(Number(e.target.value));
              }}
              className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono tabular-nums text-text-primary focus:border-accent-primary focus:outline-none min-h-[40px]"
            />
          </div>

          <div>
            <label htmlFor="param-max-lev" className="block text-xs text-text-muted mb-1">
              Max Leverage (x)
            </label>
            <input
              id="param-max-lev"
              type="number"
              step="1"
              min="1"
              max="25"
              value={maxLeverage}
              onChange={(e) => {
                setRiskProfile('CUSTOM');
                setMaxLeverage(Number(e.target.value));
              }}
              className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono tabular-nums text-text-primary focus:border-accent-primary focus:outline-none min-h-[40px]"
            />
          </div>

          <div>
            <label htmlFor="param-sl-atr" className="block text-xs text-text-muted mb-1">
              SL ATR Multiplier
            </label>
            <input
              id="param-sl-atr"
              type="number"
              step="0.1"
              min="0.5"
              max="6"
              value={slAtrMultiplier}
              onChange={(e) => setSlAtrMultiplier(Number(e.target.value))}
              className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono tabular-nums text-text-primary focus:border-accent-primary focus:outline-none min-h-[40px]"
            />
          </div>

          <div>
            <label htmlFor="param-tp-r" className="block text-xs text-text-muted mb-1">
              Fixed Take-Profit (R)
            </label>
            <input
              id="param-tp-r"
              type="number"
              step="0.5"
              min="1"
              max="10"
              disabled={useTrailingAtrStop}
              value={tpRMultiple}
              onChange={(e) => setTpRMultiple(Number(e.target.value))}
              className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono tabular-nums text-text-primary disabled:opacity-40 focus:border-accent-primary focus:outline-none min-h-[40px]"
            />
          </div>

          <div>
            <label htmlFor="param-sl-min" className="block text-xs text-text-muted mb-1">
              SL Clamp Min (%)
            </label>
            <input
              id="param-sl-min"
              type="number"
              step="0.5"
              min="0.5"
              max="10"
              value={slMinDistancePct}
              onChange={(e) => setSlMinDistancePct(Number(e.target.value))}
              className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono tabular-nums text-text-primary focus:border-accent-primary focus:outline-none min-h-[40px]"
            />
          </div>

          <div>
            <label htmlFor="param-sl-max" className="block text-xs text-text-muted mb-1">
              SL Clamp Max (%)
            </label>
            <input
              id="param-sl-max"
              type="number"
              step="0.5"
              min="2"
              max="25"
              value={slMaxDistancePct}
              onChange={(e) => setSlMaxDistancePct(Number(e.target.value))}
              className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono tabular-nums text-text-primary focus:border-accent-primary focus:outline-none min-h-[40px]"
            />
          </div>

          <div>
            <label htmlFor="param-order-mode" className="block text-xs text-text-muted mb-1">
              Order Execution Algo
            </label>
            <select
              id="param-order-mode"
              value={orderMode}
              onChange={(e) => setOrderMode(e.target.value as OrderMode)}
              className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs text-text-primary focus:border-accent-primary focus:outline-none min-h-[40px]"
            >
              <option value="POST_ONLY_LIMIT">Post-Only Limit (0.02%)</option>
              <option value="POST_ONLY_CHASE">Post-Only Chase (0.02% BBO)</option>
              <option value="TWAP_SLICE">TWAP Slice (Time-Weighted)</option>
              <option value="MARKET">Market (Taker 0.055%)</option>
            </select>
          </div>

          <div>
            <label htmlFor="param-btc-tf" className="block text-xs text-text-muted mb-1">
              BTCUSDT Timeframe
            </label>
            <select
              id="param-btc-tf"
              value={btcTimeframeOverride}
              onChange={(e) => setBtcTimeframeOverride(e.target.value as Timeframe)}
              className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono text-text-primary focus:border-accent-primary focus:outline-none min-h-[40px]"
            >
              <option value="4H">4H (Default)</option>
              <option value="12H">12H Override</option>
            </select>
          </div>
        </div>

        {/* Trailing ATR Toggle + Conditional Execution Algo Parameters */}
        <div className="space-y-3 pt-2 border-t border-border-subtle">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
            <label className="inline-flex items-center gap-2.5 text-xs text-text-secondary cursor-pointer min-h-[40px]">
              <input
                type="checkbox"
                checked={useTrailingAtrStop}
                onChange={(e) => setUseTrailingAtrStop(e.target.checked)}
                className="h-4 w-4 rounded border-border-strong accent-accent-primary"
              />
              <span>
                Use Trailing ATR Stop ({trailingAtrMultiplier}x ATR, disables fixed {tpRMultiple}R TP)
              </span>
            </label>

            {(orderMode === 'POST_ONLY_LIMIT' || orderMode === 'POST_ONLY_CHASE') && (
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <label htmlFor="param-timeout" className="text-text-muted whitespace-nowrap">
                  Limit Timeout (s)
                </label>
                <input
                  id="param-timeout"
                  type="number"
                  min="5"
                  max="120"
                  value={postOnlyTimeoutSec}
                  onChange={(e) => setPostOnlyTimeoutSec(Number(e.target.value))}
                  className="w-16 rounded-md border border-border-strong bg-surface px-2 py-1 font-mono tabular-nums text-text-primary min-h-[36px]"
                />
                <label htmlFor="param-fallback" className="text-text-muted whitespace-nowrap">
                  Fallback
                </label>
                <select
                  id="param-fallback"
                  value={postOnlyFallback}
                  onChange={(e) => setPostOnlyFallback(e.target.value as PostOnlyFallback)}
                  className="rounded-md border border-border-strong bg-surface px-2 py-1 text-text-primary min-h-[36px]"
                >
                  <option value="MARKET">MARKET</option>
                  <option value="CANCEL">CANCEL</option>
                </select>
              </div>
            )}
          </div>

          {orderMode === 'POST_ONLY_CHASE' && (
            <div className="flex flex-wrap items-center gap-3 pt-2.5 border-t border-border-subtle/70 text-xs">
              <span className="text-text-secondary font-medium whitespace-nowrap">
                Orderbook Chase Rules
              </span>
              <div className="flex items-center gap-1.5">
                <label htmlFor="param-chase-attempts" className="text-text-muted whitespace-nowrap">
                  Max Re-Pegs
                </label>
                <input
                  id="param-chase-attempts"
                  type="number"
                  min="1"
                  max="10"
                  value={chaseMaxAttempts}
                  onChange={(e) => setChaseMaxAttempts(Number(e.target.value))}
                  className="w-14 rounded-md border border-border-strong bg-surface px-2 py-1 font-mono tabular-nums text-text-primary min-h-[36px]"
                />
              </div>
              <div className="flex items-center gap-1.5">
                <label htmlFor="param-chase-interval" className="text-text-muted whitespace-nowrap">
                  Interval (s)
                </label>
                <input
                  id="param-chase-interval"
                  type="number"
                  min="2"
                  max="30"
                  value={chaseIntervalSec}
                  onChange={(e) => setChaseIntervalSec(Number(e.target.value))}
                  className="w-14 rounded-md border border-border-strong bg-surface px-2 py-1 font-mono tabular-nums text-text-primary min-h-[36px]"
                />
              </div>
              <div className="flex items-center gap-1.5">
                <label htmlFor="param-chase-drift" className="text-text-muted whitespace-nowrap">
                  Max Drift (bps)
                </label>
                <input
                  id="param-chase-drift"
                  type="number"
                  min="5"
                  max="100"
                  value={chaseMaxDriftBps}
                  onChange={(e) => setChaseMaxDriftBps(Number(e.target.value))}
                  className="w-16 rounded-md border border-border-strong bg-surface px-2 py-1 font-mono tabular-nums text-text-primary min-h-[36px]"
                />
              </div>
            </div>
          )}

          {orderMode === 'TWAP_SLICE' && (
            <div className="flex flex-wrap items-center gap-3 pt-2.5 border-t border-border-subtle/70 text-xs">
              <span className="text-text-secondary font-medium whitespace-nowrap">
                TWAP Slicer Schedule
              </span>
              <div className="flex items-center gap-1.5">
                <label htmlFor="param-twap-slices" className="text-text-muted whitespace-nowrap">
                  Slices
                </label>
                <input
                  id="param-twap-slices"
                  type="number"
                  min="2"
                  max="8"
                  value={twapSlices}
                  onChange={(e) => setTwapSlices(Number(e.target.value))}
                  className="w-14 rounded-md border border-border-strong bg-surface px-2 py-1 font-mono tabular-nums text-text-primary min-h-[36px]"
                />
              </div>
              <div className="flex items-center gap-1.5">
                <label htmlFor="param-twap-interval" className="text-text-muted whitespace-nowrap">
                  Slice Interval (s)
                </label>
                <input
                  id="param-twap-interval"
                  type="number"
                  min="5"
                  max="60"
                  value={twapIntervalSec}
                  onChange={(e) => setTwapIntervalSec(Number(e.target.value))}
                  className="w-16 rounded-md border border-border-strong bg-surface px-2 py-1 font-mono tabular-nums text-text-primary min-h-[36px]"
                />
              </div>
              <span className="text-[11px] font-mono text-text-muted">
                Est. window {(twapSlices - 1) * twapIntervalSec}s
              </span>
            </div>
          )}
        </div>

        {feedback && (
          <p
            role="status"
            className={`text-xs ${
              feedback.type === 'ok' ? 'text-semantic-green' : 'text-semantic-red'
            }`}
          >
            {feedback.text}
          </p>
        )}
      </form>

      {/* Per-Sleeve Live Indicator Readouts & Toggles */}
      <section className="rounded-lg border border-border-subtle bg-surface-elevated p-4">
        <div className="flex items-center justify-between gap-2 mb-3">
          <div>
            <h2 className="text-sm font-semibold text-text-primary">
              Isolated Sleeves & Live Closed-Candle Indicators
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
              {sleeves.map((s) => (
                <tr key={s.id} className="hover:bg-surface-hover/50 transition-colors">
                  <td className="py-2.5 pr-2 truncate">
                    <div className="font-semibold text-text-primary truncate">
                      {s.symbol}{' '}
                      <span className="font-mono font-normal text-text-muted">{s.timeframe}</span>
                    </div>
                    <div className="text-[11px] text-text-muted truncate">
                      {s.engine === 'KELTNER_BREAKOUT' ? 'Engine A · Keltner' : 'Engine B · Supertrend'}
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
                      aria-label={`Toggle ${s.symbol} ${s.engine} sleeve`}
                      disabled={togglingId === s.id}
                      onClick={() => handleSleeveSwitch(s.id, !s.enabled)}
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
              ))}
            </tbody>
          </table>
        </div>

        {/* Mobile Stacked Cards */}
        <div className="md:hidden space-y-3">
          {sleeves.map((s) => (
            <div
              key={s.id}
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
                    {s.engine === 'KELTNER_BREAKOUT' ? 'Engine A · Keltner L/S' : 'Engine B · Supertrend + EMA200'}
                  </p>
                </div>

                <button
                  type="button"
                  role="switch"
                  aria-checked={s.enabled}
                  aria-label={`Toggle ${s.symbol} ${s.engine} sleeve`}
                  disabled={togglingId === s.id}
                  onClick={() => handleSleeveSwitch(s.id, !s.enabled)}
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
                  <span className="text-text-secondary">{formatPrice(s.symbol, s.ema20)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-text-muted font-sans">ATR14</span>
                  <span className="text-text-secondary">{formatPrice(s.symbol, s.atr14)}</span>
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
                  <span className="text-text-secondary">{formatPrice(s.symbol, s.ema200)}</span>
                </div>
              </div>

              <div className="flex items-center justify-between text-[11px] pt-1 border-t border-border-subtle/70">
                <span className="text-text-muted">
                  Allocated:{' '}
                  <strong className="font-mono text-text-primary">
                    {formatUsdt(s.allocatedEquity)}
                  </strong>
                </span>
                <span className={s.lockoutDirection ? 'text-semantic-amber font-mono' : 'text-text-muted'}>
                  {s.lockoutDirection ? `Lockout: ${s.lockoutDirection}` : 'Lockout: Clear'}
                </span>
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
};
