import type { CustomStrategySummary } from '../../shared/schemas/strategySpec';
import type {
  AccountSummary,
  BotConfig,
  PresetName,
  UpdateBotConfigInput,
} from '../../shared/schemas/trading';
import type {
  UtaPortfolioMode,
  UtaPortfolioStateResponse,
  UtaSleeveId,
} from '../../shared/schemas/utaPortfolioSpec';

export type StrategyCatalogCategory = 'all' | 'portfolio' | 'trend' | 'neutral' | 'custom';

export type StrategyCatalogKind = 'UTA_PORTFOLIO' | 'BUILTIN_PRESET' | 'TEMPLATE_SPEC' | 'CUSTOM_SPEC';

export type RiskComfortLevel = 'conservative' | 'balanced' | 'aggressive';

export type PortfolioScaleLevel = 'conservative' | 'balanced' | 'standard';

export interface StrategyCatalogMetric {
  label: string;
  value: string;
  tone?: 'default' | 'positive' | 'caution';
}

export interface StrategyCatalogItem {
  id: string;
  kind: StrategyCatalogKind;
  category: Exclude<StrategyCatalogCategory, 'all'>;
  name: string;
  subtitle: string;
  summary: string;
  timeframeLabel: string;
  universeLabel: string;
  riskLabel: 'Low-Moderate' | 'Moderate' | 'Growth' | 'Custom';
  cadenceLabel: string;
  protectionLabel: string;
  preset?: Exclude<PresetName, 'CUSTOM_STRATEGY'>;
  templateKey?: 'idls-v2-q' | 'idls-v2';
  specId?: string;
  defaultRiskPct: number;
  defaultMaxLeverage: number;
  defaultMarginMode: 'CROSS' | 'ISOLATED';
  supportsSpotOverlay?: boolean;
  recommended?: boolean;
  metrics: StrategyCatalogMetric[];
}

export interface RiskComfortPreset {
  id: RiskComfortLevel;
  label: string;
  description: string;
  riskMultiplier: number;
  maxLeverageCap: number;
}

export interface PortfolioScalePreset {
  id: PortfolioScaleLevel;
  label: string;
  description: string;
  multiplier: number;
}

export const RISK_COMFORT_PRESETS: readonly RiskComfortPreset[] = [
  {
    id: 'conservative',
    label: 'Conservative',
    description: 'Half size, tighter leverage ceiling for smoother equity curve',
    riskMultiplier: 0.5,
    maxLeverageCap: 3,
  },
  {
    id: 'balanced',
    label: 'Balanced',
    description: 'Strategy defaults tuned for steady compounding',
    riskMultiplier: 1.0,
    maxLeverageCap: 5,
  },
  {
    id: 'aggressive',
    label: 'Growth',
    description: '1.5x risk budget with higher leverage headroom',
    riskMultiplier: 1.5,
    maxLeverageCap: 8,
  },
];

export const PORTFOLIO_SCALE_PRESETS: readonly PortfolioScalePreset[] = [
  {
    id: 'conservative',
    label: 'Conservative (0.5x)',
    description: 'Half target exposure (~1.65x gross) for lower volatility',
    multiplier: 0.5,
  },
  {
    id: 'balanced',
    label: 'Balanced (0.75x)',
    description: 'Three-quarter exposure (~2.48x gross) with moderate drawdown',
    multiplier: 0.75,
  },
  {
    id: 'standard',
    label: 'Standard (1.0x)',
    description: 'Full benchmark weights (3.30x gross across 7 sleeves)',
    multiplier: 1.0,
  },
];

const BASE_UTA_WEIGHTS: Record<UtaSleeveId, number> = {
  TREND_L: 0.85,
  FLSH_R2: 0.15,
  FLSH_Z25: 0.15,
  IDLS_V3: 0.95,
  PFADE: 0.35,
  XS_14D: 0.35,
  SPOT_BTC: 0.5,
};

const TEMPLATE_SPEC_IDS = {
  'idls-v2-q': 'idls-v2-1xl-btc-neutral-q-v1',
  'idls-v2': 'idls-v2-1xl-btc-neutral-v1',
} as const;

export function buildStrategyCatalog(params: {
  customStrategies: readonly CustomStrategySummary[];
  utaState: UtaPortfolioStateResponse | null;
}): StrategyCatalogItem[] {
  const { customStrategies, utaState } = params;
  const items: StrategyCatalogItem[] = [];

  // 1. Flagship 7-Engine Multi-Sleeve Portfolio
  const bench = utaState?.spec.benchmark;
  const grossTarget = utaState?.computedGrossTarget ?? 3.3;
  const enabledSleeves = utaState
    ? Object.values(utaState.spec.sleeves).filter((s) => s.enabled).length
    : 7;

  items.push({
    id: 'uta:bybit_uta_full7',
    kind: 'UTA_PORTFOLIO',
    category: 'portfolio',
    name: '7-Engine All-Weather Portfolio',
    subtitle: 'Multi-sleeve trend, pullback, short-momentum & Spot BTC',
    summary:
      'Runs 7 uncorrelated engines plus Spot BTC collateral together inside one isolated Unified Trading Account.',
    timeframeLabel: '4H & Daily',
    universeLabel: `${enabledSleeves}/7 sleeves`,
    riskLabel: 'Growth',
    cadenceLabel: 'Evaluates 4H bars & 00:00 UTC daily rebalance',
    protectionLabel: `${grossTarget.toFixed(2)}x gross target · Dedicated subaccount isolation`,
    defaultRiskPct: 1.0,
    defaultMaxLeverage: 5,
    defaultMarginMode: 'CROSS',
    recommended: true,
    metrics: [
      {
        label: 'Ref CAGR',
        value: bench ? `+${bench.cagrPct.toFixed(1)}%` : '+370.2%',
        tone: 'positive',
      },
      {
        label: 'Sharpe',
        value: bench ? bench.sharpe.toFixed(2) : '2.42',
      },
      {
        label: 'Max DD',
        value: bench ? `${bench.maxDrawdownPct.toFixed(1)}%` : '-48.9%',
        tone: 'caution',
      },
    ],
  });

  // 2. Built-in Single-Strategy Presets
  items.push({
    id: 'preset:D34_ST34_ISO1Pct',
    kind: 'BUILTIN_PRESET',
    category: 'trend',
    name: 'D34 / ST3.4 Trend Guard',
    subtitle: 'Donchian breakout + Supertrend filter',
    summary:
      'Captures sustained 4H breakouts while capping each trade at 1% isolated margin to tightly bound downside.',
    timeframeLabel: '4H',
    universeLabel: '4 major pairs',
    riskLabel: 'Low-Moderate',
    cadenceLabel: 'Evaluates on every confirmed 4H candle close',
    protectionLabel: '1% risk / trade · Isolated 5x cap · ATR stop-loss',
    preset: 'D34_ST34_ISO1Pct',
    defaultRiskPct: 1.0,
    defaultMaxLeverage: 5,
    defaultMarginMode: 'ISOLATED',
    recommended: true,
    metrics: [
      { label: 'Risk / Trade', value: '1.0%' },
      { label: 'Margin', value: 'Isolated' },
      { label: 'Max Lev', value: '5x' },
    ],
  });

  items.push({
    id: 'preset:8Sleeve_Dual',
    kind: 'BUILTIN_PRESET',
    category: 'trend',
    name: '8-Sleeve Dual Momentum',
    subtitle: 'Keltner breakout + Supertrend EMA(200)',
    summary:
      'Pairs volatility breakouts with trend-following Supertrend sleeves across BTC, ETH, SOL, and DOGE.',
    timeframeLabel: '4H',
    universeLabel: '4 pairs (8 sleeves)',
    riskLabel: 'Moderate',
    cadenceLabel: 'Evaluates on every confirmed 4H candle close',
    protectionLabel: 'ATR stop-loss · 3R target · Cross 5x cap',
    preset: '8Sleeve_Dual',
    defaultRiskPct: 6.0,
    defaultMaxLeverage: 5,
    defaultMarginMode: 'CROSS',
    metrics: [
      { label: 'Sleeves', value: '8' },
      { label: 'Margin', value: 'Cross' },
      { label: 'Max Lev', value: '5x' },
    ],
  });

  items.push({
    id: 'preset:4Coin_Keltner',
    kind: 'BUILTIN_PRESET',
    category: 'trend',
    name: '4-Coin Keltner Breakout',
    subtitle: 'Focused long/short channel breakouts',
    summary:
      'Streamlined Keltner channel breakout engine trading clean directional moves on four liquid majors.',
    timeframeLabel: '4H',
    universeLabel: '4 major pairs',
    riskLabel: 'Moderate',
    cadenceLabel: 'Evaluates on every confirmed 4H candle close',
    protectionLabel: 'ATR stop-loss · 3R target · Cross 5x cap',
    preset: '4Coin_Keltner',
    defaultRiskPct: 6.0,
    defaultMaxLeverage: 5,
    defaultMarginMode: 'CROSS',
    metrics: [
      { label: 'Sleeves', value: '4' },
      { label: 'Margin', value: 'Cross' },
      { label: 'Max Lev', value: '5x' },
    ],
  });

  // 3. Ready-to-Follow Curated Strategy Templates (deduplicated against uploaded specs)
  const uploadedById = new Map(customStrategies.map((s) => [s.id, s]));

  const quarterlyUploaded = uploadedById.get(TEMPLATE_SPEC_IDS['idls-v2-q']);
  items.push({
    id: quarterlyUploaded ? `spec:${quarterlyUploaded.id}` : 'template:idls-v2-q',
    kind: quarterlyUploaded ? 'CUSTOM_SPEC' : 'TEMPLATE_SPEC',
    category: 'neutral',
    name: quarterlyUploaded?.name ?? 'IDLS-v2 + BTC Neutral (Quarterly)',
    subtitle: 'Daily loser-short scanner + 1x Spot BTC collateral',
    summary:
      'Scans exchange-wide perps at 00:00 UTC to short weak altcoins while holding 1x Spot BTC collateral rebalanced quarterly.',
    timeframeLabel: quarterlyUploaded?.timeframe ?? '1D',
    universeLabel: 'Dynamic Top-10',
    riskLabel: 'Moderate',
    cadenceLabel: 'Scans daily at 00:00 UTC · Quarterly BTC rebalance',
    protectionLabel: '10% slot sizing · Fixed stop-loss · 21d max hold',
    templateKey: 'idls-v2-q',
    specId: TEMPLATE_SPEC_IDS['idls-v2-q'],
    defaultRiskPct: quarterlyUploaded?.riskPerTradePct ?? 2.0,
    defaultMaxLeverage: quarterlyUploaded?.maxLeverage ?? 3,
    defaultMarginMode: 'CROSS',
    supportsSpotOverlay: true,
    metrics: quarterlyUploaded?.backtestRef?.cagr != null
      ? buildBacktestMetrics(quarterlyUploaded)
      : [
          { label: 'Slot Size', value: '10%' },
          { label: 'Collateral', value: '1x BTC' },
          { label: 'Rebalance', value: 'Quarterly' },
        ],
  });

  const monthlyUploaded = uploadedById.get(TEMPLATE_SPEC_IDS['idls-v2']);
  items.push({
    id: monthlyUploaded ? `spec:${monthlyUploaded.id}` : 'template:idls-v2',
    kind: monthlyUploaded ? 'CUSTOM_SPEC' : 'TEMPLATE_SPEC',
    category: 'neutral',
    name: monthlyUploaded?.name ?? 'IDLS-v2 + BTC Neutral (Monthly)',
    subtitle: 'Daily loser-short scanner + monthly BTC rebalance',
    summary:
      'Same daily short-momentum engine paired with monthly Spot BTC collateral rebalancing for tighter neutral tracking.',
    timeframeLabel: monthlyUploaded?.timeframe ?? '1D',
    universeLabel: 'Dynamic Top-10',
    riskLabel: 'Moderate',
    cadenceLabel: 'Scans daily at 00:00 UTC · Monthly BTC rebalance',
    protectionLabel: '10% slot sizing · Fixed stop-loss · 21d max hold',
    templateKey: 'idls-v2',
    specId: TEMPLATE_SPEC_IDS['idls-v2'],
    defaultRiskPct: monthlyUploaded?.riskPerTradePct ?? 2.0,
    defaultMaxLeverage: monthlyUploaded?.maxLeverage ?? 3,
    defaultMarginMode: 'CROSS',
    supportsSpotOverlay: true,
    metrics: monthlyUploaded?.backtestRef?.cagr != null
      ? buildBacktestMetrics(monthlyUploaded)
      : [
          { label: 'Slot Size', value: '10%' },
          { label: 'Collateral', value: '1x BTC' },
          { label: 'Rebalance', value: 'Monthly' },
        ],
  });

  // 4. Additional User-Uploaded Custom Specs
  const curatedIds = new Set<string>(Object.values(TEMPLATE_SPEC_IDS));
  for (const strat of customStrategies) {
    if (curatedIds.has(strat.id)) continue;
    items.push({
      id: `spec:${strat.id}`,
      kind: 'CUSTOM_SPEC',
      category: 'custom',
      name: strat.name,
      subtitle: `${strat.id} · v${strat.version}`,
      summary:
        strat.description?.trim() ||
        `Custom declarative strategy running on ${strat.timeframe} candles across ${
          strat.symbolMode === 'DYNAMIC_TOP_N' ? 'dynamic exchange-wide pairs' : `${strat.symbols.length} fixed pairs`
        }.`,
      timeframeLabel: strat.timeframe,
      universeLabel:
        strat.symbolMode === 'DYNAMIC_TOP_N'
          ? 'Dynamic Top-N'
          : `${strat.symbols.length} pair${strat.symbols.length === 1 ? '' : 's'}`,
      riskLabel: 'Custom',
      cadenceLabel: `Evaluates on every confirmed ${strat.timeframe} bar`,
      protectionLabel: `${strat.riskPerTradePct}% risk · ${strat.marginMode} · Max ${strat.maxLeverage}x`,
      specId: strat.id,
      defaultRiskPct: strat.riskPerTradePct,
      defaultMaxLeverage: strat.maxLeverage,
      defaultMarginMode: strat.marginMode,
      supportsSpotOverlay: true,
      metrics: buildBacktestMetrics(strat),
    });
  }

  return items;
}

function buildBacktestMetrics(strat: CustomStrategySummary): StrategyCatalogMetric[] {
  const ref = strat.backtestRef;
  if (ref && (ref.cagr != null || ref.sharpe != null || ref.maxDrawdownPct != null)) {
    const out: StrategyCatalogMetric[] = [];
    if (ref.cagr != null) {
      out.push({
        label: 'CAGR',
        value: `${ref.cagr >= 0 ? '+' : ''}${ref.cagr.toFixed(1)}%`,
        tone: ref.cagr >= 0 ? 'positive' : 'caution',
      });
    }
    if (ref.sharpe != null) {
      out.push({ label: 'Sharpe', value: ref.sharpe.toFixed(2) });
    }
    if (ref.maxDrawdownPct != null) {
      out.push({
        label: 'Max DD',
        value: `${ref.maxDrawdownPct.toFixed(1)}%`,
        tone: 'caution',
      });
    }
    return out.slice(0, 3);
  }
  return [
    { label: 'Risk / Trade', value: `${strat.riskPerTradePct}%` },
    { label: 'Margin', value: strat.marginMode === 'ISOLATED' ? 'Isolated' : 'Cross' },
    { label: 'Max Lev', value: `${strat.maxLeverage}x` },
  ];
}

export function filterStrategyCatalog(
  items: readonly StrategyCatalogItem[],
  category: StrategyCatalogCategory,
  query = ''
): StrategyCatalogItem[] {
  const q = query.trim().toLowerCase();
  return items.filter((item) => {
    if (category !== 'all' && item.category !== category) return false;
    if (!q) return true;
    return (
      item.name.toLowerCase().includes(q) ||
      item.subtitle.toLowerCase().includes(q) ||
      item.summary.toLowerCase().includes(q) ||
      item.timeframeLabel.toLowerCase().includes(q)
    );
  });
}

export function resolveTargetAccount(
  accounts: readonly AccountSummary[],
  selectedAccountId: string
): AccountSummary | null {
  if (accounts.length === 0) return null;
  if (selectedAccountId && selectedAccountId !== 'ALL') {
    const found = accounts.find((a) => a.id === selectedAccountId);
    if (found) return found;
  }
  return accounts[0];
}

export function isAccountBoundToUta(
  accountId: string,
  utaState: UtaPortfolioStateResponse | null
): boolean {
  if (!utaState) return false;
  const norm = accountId.trim().toLowerCase();
  if (!norm) return false;
  const sub = utaState.spec.subaccount;
  return (
    (Boolean(sub.linkedApexAccountId) &&
      sub.linkedApexAccountId!.trim().toLowerCase() === norm) ||
    (Boolean(sub.dedicatedSubaccountId) &&
      sub.dedicatedSubaccountId.trim().toLowerCase() === norm)
  );
}

/**
 * Determines which catalog item ID a specific account is currently following.
 */
export function resolveFollowedCatalogId(params: {
  account: AccountSummary | null;
  config: BotConfig;
  selectedAccountId: string;
  utaState: UtaPortfolioStateResponse | null;
  customStrategies: readonly CustomStrategySummary[];
}): string | null {
  const { account, config, selectedAccountId, utaState, customStrategies } = params;
  if (!account) return null;

  // Check if this account is bound to the active UTA 7-Engine Portfolio
  if (isAccountBoundToUta(account.id, utaState) && utaState?.spec.enabled) {
    return 'uta:bybit_uta_full7';
  }

  // If the inspected account matches the loaded config scope, check activeCustomStrategyId first
  const configAppliesToAccount =
    selectedAccountId === account.id ||
    (selectedAccountId === 'ALL' && account.preset === config.preset);

  if (account.preset === 'CUSTOM_STRATEGY') {
    if (configAppliesToAccount && config.activeCustomStrategyId) {
      return `spec:${config.activeCustomStrategyId}`;
    }
    const activeSpec = customStrategies.find((s) => s.active);
    if (activeSpec) {
      return `spec:${activeSpec.id}`;
    }
    return null;
  }

  return `preset:${account.preset}`;
}

export function getReadableAccountStrategyName(params: {
  account: AccountSummary;
  catalog: readonly StrategyCatalogItem[];
  config: BotConfig;
  selectedAccountId: string;
  utaState: UtaPortfolioStateResponse | null;
  customStrategies: readonly CustomStrategySummary[];
}): string {
  const followedId = resolveFollowedCatalogId({
    account: params.account,
    config: params.config,
    selectedAccountId: params.selectedAccountId,
    utaState: params.utaState,
    customStrategies: params.customStrategies,
  });
  if (followedId) {
    const match = params.catalog.find((item) => item.id === followedId);
    if (match) return match.name;
  }
  return params.account.preset;
}

export function computeRiskComfortValues(
  item: StrategyCatalogItem,
  comfort: RiskComfortLevel
): { riskPerTradePct: number; maxLeverage: number; maxGrossLeverageCap: number } {
  const tier =
    RISK_COMFORT_PRESETS.find((p) => p.id === comfort) ?? RISK_COMFORT_PRESETS[1];
  const rawRisk = item.defaultRiskPct * tier.riskMultiplier;
  const riskPerTradePct = Math.round(Math.max(0.25, Math.min(15, rawRisk)) * 100) / 100;
  const maxLeverage = Math.max(1, Math.min(25, tier.maxLeverageCap));
  const maxGrossLeverageCap = maxLeverage;
  return { riskPerTradePct, maxLeverage, maxGrossLeverageCap };
}

export function buildPresetFollowPatch(
  item: StrategyCatalogItem,
  comfort: RiskComfortLevel
): UpdateBotConfigInput {
  const preset: Exclude<PresetName, 'CUSTOM_STRATEGY'> = item.preset ?? 'D34_ST34_ISO1Pct';
  const { riskPerTradePct, maxLeverage, maxGrossLeverageCap } = computeRiskComfortValues(
    item,
    comfort
  );

  const riskProfile =
    comfort === 'conservative'
      ? 'CUSTOM'
      : comfort === 'aggressive'
        ? 'AGGRESSIVE'
        : 'BALANCED';

  if (preset === 'D34_ST34_ISO1Pct') {
    return {
      preset,
      riskProfile,
      btcTimeframeOverride: '4H',
      riskPerTradePct,
      maxLeverage,
      maxGrossLeverageCap,
      slAtrMultiplier: 2.5,
      slMinDistancePct: 1.5,
      slMaxDistancePct: 10.0,
      useTrailingAtrStop: false,
      orderMode: 'POST_ONLY_LIMIT',
    };
  }

  return {
    preset,
    riskProfile,
    btcTimeframeOverride: '4H',
    riskPerTradePct,
    maxLeverage,
    maxGrossLeverageCap,
    slAtrMultiplier: 2.0,
    tpRMultiple: 3.0,
    useTrailingAtrStop: false,
    orderMode: 'POST_ONLY_LIMIT',
  };
}

export function buildScaledUtaWeights(
  scale: PortfolioScaleLevel
): { weights: Record<UtaSleeveId, number>; grossTarget: number } {
  const preset =
    PORTFOLIO_SCALE_PRESETS.find((p) => p.id === scale) ?? PORTFOLIO_SCALE_PRESETS[2];
  const weights = {} as Record<UtaSleeveId, number>;
  let grossTarget = 0;

  (Object.keys(BASE_UTA_WEIGHTS) as UtaSleeveId[]).forEach((id) => {
    const scaled = Math.round(BASE_UTA_WEIGHTS[id] * preset.multiplier * 100) / 100;
    const clamped = Math.max(0, Math.min(3, scaled));
    weights[id] = clamped;
    grossTarget += clamped;
  });

  return {
    weights,
    grossTarget: Math.round(grossTarget * 100) / 100,
  };
}

export function buildUtaFollowConfigPayload(params: {
  mode: UtaPortfolioMode;
  scale: PortfolioScaleLevel;
  confirmationText?: string;
}): Record<string, unknown> {
  const { weights } = buildScaledUtaWeights(params.scale);
  const toggles: Record<UtaSleeveId, boolean> = {
    TREND_L: true,
    FLSH_R2: true,
    FLSH_Z25: true,
    IDLS_V3: true,
    PFADE: true,
    XS_14D: true,
    SPOT_BTC: true,
  };
  const payload: Record<string, unknown> = {
    mode: params.mode,
    enabled: params.mode !== 'BACKTEST_ONLY',
    sleeveToggles: toggles,
    sleeveWeights: weights,
  };
  if (params.mode === 'LIVE' && params.confirmationText?.trim()) {
    payload.confirmationText = params.confirmationText.trim();
  }
  return payload;
}
