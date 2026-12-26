import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  buildD34St34Iso1PctExampleSpec,
  parseAndValidateStrategySpec,
} from '../../shared/schemas/strategySpec';
import type { LabDatasetCoverage } from '../../shared/schemas/trading';
import {
  applyDraftToStrategySpec,
  applySpecToSetupDraft,
  collectStrategyDrivenSymbols,
  createDefaultSetupDraft,
  draftToLabRunPayload,
  summarizeCoverageForTimeframe,
} from './strategySetup';

test('IDLS-v2 saved strategy_spec.json hydrates every shared Lab + Live setup field 1:1', () => {
  const specPath = path.resolve(
    process.cwd(),
    'data/backtest_runs/20261226_IDLS_V2_BTC_NEUTRAL_Q_SAVED/strategy_spec.json'
  );
  const rawJson = fs.readFileSync(specPath, 'utf8');
  const parsed = parseAndValidateStrategySpec(JSON.parse(rawJson));
  assert.equal(parsed.valid, true, `Expected valid IDLS-v2 saved spec: ${JSON.stringify(parsed.errors)}`);
  assert.ok(parsed.spec);

  const base = createDefaultSetupDraft();
  const hydrated = applySpecToSetupDraft(base, parsed.spec, {
    sourceMode: 'CUSTOM_JSON',
    rawJson,
    syncedSymbols: ['BTCUSDT', 'ETHUSDT', 'WIFUSDT', 'LUNA2USDT'],
  });

  // Core IDLS-v2 verification assertions
  assert.equal(hydrated.timeframe, '1D');
  assert.equal(hydrated.benchmarkSymbol, 'BTCUSDT');
  assert.equal(hydrated.symbolMode, 'DYNAMIC_TOP_N');
  assert.equal(hydrated.universeMode, 'ALL_SYNCED');
  assert.equal(hydrated.rankBy, 'LOSER_RET_24H');
  assert.equal(hydrated.topN, 10);
  assert.equal(hydrated.maxConcurrentPositions, 10);
  assert.equal(hydrated.sizingMode, 'FIXED_NOTIONAL_PCT');
  assert.equal(hydrated.slotNotionalPct, 10);
  assert.equal(hydrated.reentryLockoutAfterStop, false);
  assert.equal(hydrated.spotOverlayEnabled, true);
  assert.equal(hydrated.spotOverlaySymbol, 'BTCUSDT');
  assert.equal(hydrated.spotOverlayRebalanceFreq, 'QUARTERLY');
  assert.equal(hydrated.spotOverlayUsdtBorrowAprPct, 12);
  assert.equal(hydrated.spotOverlayBtcHaircutPct, 5);
  assert.equal(hydrated.spotOverlaySpotFeeBps, 10);
  assert.equal(hydrated.stopLossSlippageBps, 50);
  assert.equal(hydrated.exitFillTiming, 'SAME_BAR_CLOSE');

  // Round-trip back into StrategySpec preserves every field
  const roundTripped = applyDraftToStrategySpec(parsed.spec, hydrated);
  const revalidated = parseAndValidateStrategySpec(roundTripped);
  assert.equal(revalidated.valid, true, `Round-trip spec failed validation: ${JSON.stringify(revalidated.errors)}`);
  assert.equal(roundTripped.universe.topN, 10);
  assert.equal(roundTripped.rules.filters.reentryLockoutAfterStop, false);
  assert.equal(roundTripped.spotCollateralOverlay?.rebalanceFreq, 'QUARTERLY');
  assert.equal(roundTripped.spotCollateralOverlay?.btcHaircutPct, 5);
  assert.equal(roundTripped.spotCollateralOverlay?.usdtBorrowAprPct, 12);
  assert.equal(roundTripped.spotCollateralOverlay?.spotFeeBps, 10);
  assert.equal(roundTripped.backtestDefaults?.stopLossSlippageBps, 50);
  assert.equal(roundTripped.backtestDefaults?.exitFillTiming, 'SAME_BAR_CLOSE');

  // Lab payload keeps ALL_SYNCED mode and passes parity overrides cleanly
  const payload = draftToLabRunPayload(hydrated, parsed.spec);
  assert.equal(payload.universeMode, 'ALL_SYNCED');
  assert.equal(payload.stopLossSlippageBps, 50);
  assert.equal(payload.exitFillTiming, 'SAME_BAR_CLOSE');
  assert.equal(payload.reentryLockoutAfterStop, false);
});

test('FIXED universe specs with >12 custom *USDT symbols are never truncated to the 12 majors', () => {
  const baseSpec = buildD34St34Iso1PctExampleSpec();
  const eighteenSymbols = [
    'BTCUSDT',
    'ETHUSDT',
    'SOLUSDT',
    'DOGEUSDT',
    'XRPUSDT',
    'BNBUSDT',
    'AVAXUSDT',
    'LINKUSDT',
    'ADAUSDT',
    'SUIUSDT',
    'ARBUSDT',
    'OPUSDT',
    'WIFUSDT',
    'PEPEUSDT',
    'ORDIUSDT',
    'TIAUSDT',
    'SEIUSDT',
    'JUPUSDT',
  ];
  const expandedSpec = {
    ...baseSpec,
    universe: {
      ...baseSpec.universe,
      symbolMode: 'FIXED' as const,
      symbols: eighteenSymbols,
      maxConcurrentPositions: 18,
    },
  };

  const hydrated = applySpecToSetupDraft(createDefaultSetupDraft(), expandedSpec, {
    sourceMode: 'SAVED_SPEC',
  });
  assert.equal(hydrated.symbolMode, 'FIXED');
  assert.equal(hydrated.universeMode, 'SELECTED');
  assert.equal(hydrated.symbols.length, 18);
  assert.ok(hydrated.symbols.includes('WIFUSDT'));
  assert.ok(hydrated.symbols.includes('JUPUSDT'));

  const projected = applyDraftToStrategySpec(expandedSpec, hydrated);
  assert.equal(projected.universe.symbols.length, 18);
});

test('collectStrategyDrivenSymbols and summarizeCoverageForTimeframe track active and delisted coins cleanly', () => {
  const merged = collectStrategyDrivenSymbols(
    ['WIFUSDT', 'LUNA2USDT', 'BTCUSDT'],
    ['SOLUSDT', 'WIFUSDT', 'invalid_sym'],
    ['1000PEPEUSDT']
  );
  assert.deepEqual(merged, ['BTCUSDT', 'SOLUSDT', '1000PEPEUSDT', 'LUNA2USDT', 'WIFUSDT']);

  const coverage: LabDatasetCoverage[] = [
    {
      symbol: 'BTCUSDT',
      timeframe: '1D',
      barCount: 730,
      minOpenTime: Date.UTC(2024, 0, 1),
      maxOpenTime: Date.UTC(2025, 11, 31),
      sources: ['BYBIT_PUBLIC'],
      fundingCount: 2190,
      fundingMinTime: Date.UTC(2024, 0, 1),
      fundingMaxTime: Date.UTC(2025, 11, 31),
      status: 'ACTIVE',
      listingTime: Date.UTC(2020, 2, 1),
    },
    {
      symbol: 'LUNA2USDT',
      timeframe: '1D',
      barCount: 180,
      minOpenTime: Date.UTC(2024, 2, 1),
      maxOpenTime: Date.UTC(2024, 8, 1),
      sources: ['CSV_IMPORT'],
      fundingCount: 0,
      fundingMinTime: null,
      fundingMaxTime: null,
      status: 'DELISTED',
      listingTime: Date.UTC(2022, 4, 28),
    },
    {
      symbol: 'ETHUSDT',
      timeframe: '4H',
      barCount: 500,
      minOpenTime: Date.UTC(2025, 0, 1),
      maxOpenTime: Date.UTC(2025, 4, 1),
      sources: ['BYBIT_PUBLIC'],
      fundingCount: 200,
      fundingMinTime: Date.UTC(2025, 0, 1),
      fundingMaxTime: Date.UTC(2025, 4, 1),
      status: 'ACTIVE',
      listingTime: null,
    },
  ];

  const summary = summarizeCoverageForTimeframe(coverage, '1D');
  assert.equal(summary.totalSymbols, 2);
  assert.equal(summary.activeSymbols, 1);
  assert.equal(summary.delistedOrImportedSymbols, 1);
  assert.equal(summary.fundingCoveragePct, 50);
  assert.deepEqual(summary.symbolsForTimeframe, ['BTCUSDT', 'LUNA2USDT']);
});
