import test from 'node:test';
import assert from 'node:assert/strict';
import type { CustomStrategySummary } from '../../shared/schemas/strategySpec';
import type { AccountSummary, BotConfig } from '../../shared/schemas/trading';
import {
  buildPresetFollowPatch,
  buildScaledUtaWeights,
  buildStrategyCatalog,
  buildUtaFollowConfigPayload,
  computeRiskComfortValues,
  filterStrategyCatalog,
  resolveFollowedCatalogId,
  resolveTargetAccount,
} from './strategyCatalog';

const SAMPLE_ACCOUNTS = [
  {
    id: 'default',
    name: 'Primary Desk',
    label: 'Paper',
    mode: 'PAPER',
    credentialSource: 'NONE',
    hasCredentials: false,
    apiKeyMasked: '',
    bybitUid: '',
    envPrefix: 'BYBIT',
    preset: '8Sleeve_Dual',
    riskProfile: 'BALANCED',
    orderMode: 'POST_ONLY_LIMIT',
    botPaused: false,
    totalEquity: 30000,
    equitySharePct: 60,
    dailyPnl: 120,
    dailyPnlPct: 0.4,
    unrealizedPnl: 0,
    openPositionCount: 0,
    activeGrossLeverage: 0,
    enabledSleeveCount: 8,
    totalSleeveCount: 8,
    winRatePct: 55,
    profitFactor: 1.4,
    totalTrades: 12,
    lastSyncedAt: Date.now(),
  },
  {
    id: 'sub-keltner',
    name: 'Keltner Alpha Sub',
    label: 'Paper',
    mode: 'PAPER',
    credentialSource: 'NONE',
    hasCredentials: false,
    apiKeyMasked: '',
    bybitUid: '',
    envPrefix: 'BYBIT_SUB',
    preset: '4Coin_Keltner',
    riskProfile: 'BALANCED',
    orderMode: 'POST_ONLY_LIMIT',
    botPaused: false,
    totalEquity: 20000,
    equitySharePct: 40,
    dailyPnl: -40,
    dailyPnlPct: -0.2,
    unrealizedPnl: 0,
    openPositionCount: 0,
    activeGrossLeverage: 0,
    enabledSleeveCount: 4,
    totalSleeveCount: 4,
    winRatePct: 50,
    profitFactor: 1.1,
    totalTrades: 6,
    lastSyncedAt: Date.now(),
  },
] as unknown as AccountSummary[];

const SAMPLE_CONFIG = {
  preset: '8Sleeve_Dual',
  activeCustomStrategyId: null,
} as unknown as BotConfig;

const SAMPLE_CUSTOM: CustomStrategySummary[] = [
  {
    id: 'idls-v2-1xl-btc-neutral-q-v1',
    name: 'IDLS-v2 Quarterly Uploaded',
    version: '1.0.0',
    description: 'Uploaded quarterly IDLS spec',
    author: 'ApexSleeve',
    tags: ['market-neutral'],
    timeframe: '1D',
    symbolMode: 'DYNAMIC_TOP_N',
    symbols: [],
    riskPerTradePct: 2.0,
    maxLeverage: 3,
    marginMode: 'CROSS',
    isolatedMarginCapPct: null,
    active: false,
    valid: true,
    lastError: null,
    createdAt: 1000,
    updatedAt: 2000,
    backtestRef: {
      runId: 'run-q',
      cagr: 84.5,
      sharpe: 2.15,
      maxDrawdownPct: -18.2,
    },
  },
  {
    id: 'my-custom-alpha',
    name: 'My Custom Alpha',
    version: '2.1.0',
    description: 'Custom momentum breakout',
    author: 'Operator',
    tags: ['custom'],
    timeframe: '4H',
    symbolMode: 'FIXED',
    symbols: ['BTCUSDT', 'ETHUSDT'],
    riskPerTradePct: 1.5,
    maxLeverage: 4,
    marginMode: 'ISOLATED',
    isolatedMarginCapPct: 2,
    active: true,
    valid: true,
    lastError: null,
    createdAt: 1000,
    updatedAt: 2000,
  },
];

test('buildStrategyCatalog combines UTA, presets, templates, and deduplicates uploaded curated specs', () => {
  const catalog = buildStrategyCatalog({
    customStrategies: SAMPLE_CUSTOM,
    utaState: null,
  });

  // 1 UTA + 3 built-in presets + 2 curated templates (1 deduplicated into CUSTOM_SPEC) + 1 extra custom
  assert.equal(catalog.length, 7);
  assert.equal(catalog[0].kind, 'UTA_PORTFOLIO');

  const quarterlyItems = catalog.filter((i) => i.specId === 'idls-v2-1xl-btc-neutral-q-v1');
  assert.equal(quarterlyItems.length, 1);
  assert.equal(quarterlyItems[0].kind, 'CUSTOM_SPEC');
  assert.equal(quarterlyItems[0].metrics[0].value, '+84.5%');

  const customExtra = catalog.find((i) => i.id === 'spec:my-custom-alpha');
  assert.ok(customExtra);
  assert.equal(customExtra.category, 'custom');
  assert.equal(customExtra.universeLabel, '2 pairs');
});

test('filterStrategyCatalog filters by category and search query', () => {
  const catalog = buildStrategyCatalog({ customStrategies: SAMPLE_CUSTOM, utaState: null });

  assert.equal(filterStrategyCatalog(catalog, 'all').length, 7);
  assert.equal(filterStrategyCatalog(catalog, 'portfolio').length, 1);
  assert.equal(filterStrategyCatalog(catalog, 'trend').length, 3);
  assert.equal(filterStrategyCatalog(catalog, 'neutral').length, 2);
  assert.equal(filterStrategyCatalog(catalog, 'custom').length, 1);
  assert.equal(filterStrategyCatalog(catalog, 'all', 'keltner').length, 2);
  assert.equal(filterStrategyCatalog(catalog, 'trend', 'donchian').length, 1);
});

test('resolveTargetAccount and resolveFollowedCatalogId track preset and custom strategies', () => {
  const fallback = resolveTargetAccount(SAMPLE_ACCOUNTS, 'ALL');
  assert.equal(fallback?.id, 'default');

  const specific = resolveTargetAccount(SAMPLE_ACCOUNTS, 'sub-keltner');
  assert.equal(specific?.id, 'sub-keltner');

  const followedPreset = resolveFollowedCatalogId({
    account: SAMPLE_ACCOUNTS[0],
    config: SAMPLE_CONFIG,
    selectedAccountId: 'default',
    utaState: null,
    customStrategies: SAMPLE_CUSTOM,
  });
  assert.equal(followedPreset, 'preset:8Sleeve_Dual');

  const customAcct: AccountSummary = { ...SAMPLE_ACCOUNTS[0], preset: 'CUSTOM_STRATEGY' };
  const customCfg = {
    preset: 'CUSTOM_STRATEGY',
    activeCustomStrategyId: 'my-custom-alpha',
  } as unknown as BotConfig;
  const followedCustom = resolveFollowedCatalogId({
    account: customAcct,
    config: customCfg,
    selectedAccountId: 'default',
    utaState: null,
    customStrategies: SAMPLE_CUSTOM,
  });
  assert.equal(followedCustom, 'spec:my-custom-alpha');
});

test('computeRiskComfortValues and buildPresetFollowPatch produce bounded safe config patches', () => {
  const catalog = buildStrategyCatalog({ customStrategies: [], utaState: null });
  const d34 = catalog.find((i) => i.preset === 'D34_ST34_ISO1Pct')!;

  const conservative = computeRiskComfortValues(d34, 'conservative');
  assert.equal(conservative.riskPerTradePct, 0.5);
  assert.equal(conservative.maxLeverage, 3);

  const patch = buildPresetFollowPatch(d34, 'balanced');
  assert.equal(patch.preset, 'D34_ST34_ISO1Pct');
  assert.equal(patch.riskPerTradePct, 1.0);
  assert.equal(patch.maxLeverage, 5);
  assert.equal(patch.btcTimeframeOverride, '4H');
});

test('buildScaledUtaWeights and buildUtaFollowConfigPayload scale 7 sleeves cleanly', () => {
  const standard = buildScaledUtaWeights('standard');
  assert.equal(standard.grossTarget, 3.3);
  assert.equal(standard.weights.TREND_L, 0.85);

  const half = buildScaledUtaWeights('conservative');
  assert.equal(half.grossTarget, 1.68);
  assert.equal(half.weights.SPOT_BTC, 0.25);

  const payload = buildUtaFollowConfigPayload({
    mode: 'PAPER',
    scale: 'balanced',
  });
  assert.equal(payload.mode, 'PAPER');
  assert.equal(payload.enabled, true);
  assert.ok(payload.sleeveWeights);
});
