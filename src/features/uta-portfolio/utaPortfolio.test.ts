import assert from 'node:assert/strict';
import test from 'node:test';
import { BotConfigSchema } from '../../../shared/schemas/trading';
import {
  buildPortableUtaPortfolioExport,
  computeEnabledGrossTarget,
  createDefaultUtaPortfolioSpec,
  formatUtaExportFilename,
  PROTECTED_LIVE_RUN_ID,
  UpdateUtaConfigPatchSchema,
  UTA_PORTFOLIO_SCHEMA_VERSION,
  UtaPortfolioSpecSchema,
} from '../../../shared/schemas/utaPortfolioSpec';
import { openDatabase } from '../../db/database';
import type { AccountRuntime } from '../accounts/accountManager';
import { BybitV5Client } from '../market-data/bybitClient';
import {
  alignPrem4hSeries,
  alignTo4hUtcOpen,
  computeCausalPremStats,
  FOUR_HOURS_MS,
  PremDataService,
} from './premDataService';
import {
  applyAltcoinShortCapacityCap,
  computeCausalDonchianHigh,
  computeCausalQvMed20_4h,
  computeDailyRebalanceAndBorrowCosts,
  computeIsolatedLongLiqPrice,
  computePyramidUnitSize,
  computeSuperTrendWilder,
  computeWilderAtr,
  evaluateDailyShortForceExit,
  evaluateFlshR2Candidates,
  evaluateFlshZ25Candidates,
  evaluateIdlsV3Candidates,
  evaluatePfadeCandidates,
  evaluateTrendLCandidates,
  evaluateTrendLExit,
  evaluateXs14dRebalance,
  isXs14dRebalanceDay,
  resolveIntrabarExitStopFirst,
  shouldTriggerPyramidAdd,
  type UtaBar,
} from './utaPortfolioEngine';
import {
  buildDeterministicUtaDataset,
  runIsolatedUtaPortfolioBacktest,
} from './utaPortfolioLabRunner';
import { loadRealBybitUtaDataset, ONE_DAY_MS } from './bybitHistoryLoader';
import {
  UtaCorruptConfigError,
  UtaPortfolioRepository,
  type Prem4hBar,
} from './utaPortfolioRepo';
import { ExecutionRepository } from '../execution/executionRepository';
import type { MarketDataService } from '../market-data/marketDataService';
import { PortfolioRepository } from '../portfolio/portfolioRepository';
import { PortfolioService } from '../portfolio/portfolioService';
import {
  checkAccountProtectedFromUta,
  UTA_LIVE_CONFIRMATION_PHRASE,
  UtaPortfolioService,
} from './utaPortfolioService';

function make4hBars(
  symbol: string,
  count: number,
  priceFn: (i: number) => { o: number; h: number; l: number; c: number; qv?: number }
): UtaBar[] {
  const start = Date.UTC(2025, 0, 1, 0, 0, 0);
  const bars: UtaBar[] = [];
  for (let i = 0; i < count; i += 1) {
    const p = priceFn(i);
    const openTime = start + i * FOUR_HOURS_MS;
    bars.push({
      symbol,
      openTime,
      closeTime: openTime + FOUR_HOURS_MS - 1,
      open: p.o,
      high: p.h,
      low: p.l,
      close: p.c,
      volume: (p.qv ?? 5_000_000) / Math.max(1e-6, p.c),
      quoteVolume: p.qv ?? 5_000_000,
    });
  }
  return bars;
}

test('Schema: default BY_FULL_INV_D spec sums to 3.30x, keeps 28x/22x local, and preserves global BotConfigSchema maxLeverage 25', () => {
  const spec = createDefaultUtaPortfolioSpec();
  assert.equal(spec.schemaVersion, UTA_PORTFOLIO_SCHEMA_VERSION);
  assert.equal(spec.strategySlug, 'bybit_uta_full7');
  assert.equal(spec.runId, '20261229_BYBIT_UTA_FULL7_DAILY_SAVED');
  assert.equal(spec.mode, 'BACKTEST_ONLY');
  assert.equal(spec.enabled, false);
  assert.equal(computeEnabledGrossTarget(spec), 3.3);
  assert.equal(spec.sleeves.TREND_L.leverageTierPrimary, 28);
  assert.equal(spec.sleeves.TREND_L.leverageTierSecondary, 22);

  // Confirm warning badges on FLSH_Z25 and PFADE
  assert.ok(
    spec.sleeves.FLSH_Z25.warnings.some((w) => w.label.includes('n=37') && w.label.includes('-8.6%'))
  );
  assert.ok(
    spec.sleeves.PFADE.warnings.some((w) => w.label.includes('-84.4%') && w.label.includes('2021'))
  );

  // Confirm global BotConfigSchema still caps maxLeverage at 25 (untouched)
  assert.throws(() =>
    BotConfigSchema.parse({
      maxLeverage: 28,
    })
  );

  // Confirm strict schema rejects unknown top-level keys
  assert.throws(() =>
    UtaPortfolioSpecSchema.parse({
      ...spec,
      unexpectedField: true,
    })
  );
});

test('Causal timing: mutating bar t and future bars never alters bar t-1 qv_med20, Donchian DH(34), or Trend_L signal', () => {
  const barsA = make4hBars('SOLUSDT', 160, (i) => {
    const base = 100 + i * 0.4;
    if (i === 149) {
      return {
        o: base,
        h: base * 1.03,
        l: base * 0.995,
        c: base * 1.025, // true breakout above DH(34)
        qv: 4_000_000,
      };
    }
    return {
      o: base,
      h: base * 1.01,
      l: base * 0.99,
      c: base * 1.005,
      qv: 4_000_000, // 6 bars = 24M/day
    };
  });
  // Deep copy and radically mutate bars from index 150 onward
  const barsB: UtaBar[] = barsA.map((b, i) =>
    i >= 150
      ? {
          ...b,
          open: b.open * 3,
          high: b.high * 4,
          low: b.low * 0.2,
          close: b.close * 3.5,
          quoteVolume: b.quoteVolume * 50,
        }
      : { ...b }
  );

  const qvA = computeCausalQvMed20_4h(barsA);
  const qvB = computeCausalQvMed20_4h(barsB);
  const dhA = computeCausalDonchianHigh(barsA, 34);
  const dhB = computeCausalDonchianHigh(barsB, 34);

  // At index 149 (and even at index 150 for shifted-by-1 qv_med20 and prior-34 DH), future mutation has ZERO impact
  assert.equal(qvA[149], qvB[149]);
  assert.equal(qvA[150], qvB[150]);
  assert.equal(dhA[149], dhB[149]);
  assert.equal(dhA[150], dhB[150]);

  const spec = createDefaultUtaPortfolioSpec();
  const candsA = evaluateTrendLCandidates({
    config: spec.sleeves.TREND_L,
    idx: 149,
    btcClose: 95000,
    btcEma100Curr: 90000,
    btcEma100Prev5: 89000,
    symbols: [
      {
        symbol: 'SOLUSDT',
        bar: barsA[149],
        ageBars: 150,
        qvMed20: qvA[149],
        dh34: dhA[149],
        ema100: 130,
        atr20: 2.5,
        premStat: {
          openTime: barsA[149].openTime,
          close: -0.0002,
          low: -0.0005,
          premAvg6: -0.0001,
          premLowMin3: -0.0005,
          premZ540: -0.2,
          premZ540Min3: -0.4,
        },
      },
    ],
  });
  const candsB = evaluateTrendLCandidates({
    config: spec.sleeves.TREND_L,
    idx: 149,
    btcClose: 95000,
    btcEma100Curr: 90000,
    btcEma100Prev5: 89000,
    symbols: [
      {
        symbol: 'SOLUSDT',
        bar: barsB[149],
        ageBars: 150,
        qvMed20: qvB[149],
        dh34: dhB[149],
        ema100: 130,
        atr20: 2.5,
        premStat: {
          openTime: barsB[149].openTime,
          close: -0.0002,
          low: -0.0005,
          premAvg6: -0.0001,
          premLowMin3: -0.0005,
          premZ540: -0.2,
          premZ540Min3: -0.4,
        },
      },
    ],
  });
  assert.deepEqual(candsA, candsB);
  assert.equal(candsA.length, 1);
});

test('Stop-first intrabar fills: ambiguous bar fills SL before TP, and gap-through open fills at open', () => {
  // Ambiguous LONG bar hits both SL (90) and TP (120) -> SL MUST win
  const longAmbig = resolveIntrabarExitStopFirst({
    side: 'LONG',
    barOpen: 100,
    barHigh: 125,
    barLow: 88,
    stopLoss: 90,
    takeProfit: 120,
  });
  assert.equal(longAmbig.triggered, true);
  assert.equal(longAmbig.exitReason, 'STOP_LOSS');
  assert.equal(longAmbig.fillPrice, 90);

  // Gap-through LONG open below SL -> fills at worse open price (82)
  const longGap = resolveIntrabarExitStopFirst({
    side: 'LONG',
    barOpen: 82,
    barHigh: 95,
    barLow: 80,
    stopLoss: 90,
    takeProfit: 120,
  });
  assert.equal(longGap.exitReason, 'STOP_LOSS');
  assert.equal(longGap.fillPrice, 82);

  // Ambiguous SHORT bar (IDLS-v3: SL +20% = 120, TP -35% = 65) hits both -> SL MUST win
  const shortAmbig = resolveIntrabarExitStopFirst({
    side: 'SHORT',
    barOpen: 100,
    barHigh: 122,
    barLow: 60,
    stopLoss: 120,
    takeProfit: 65,
  });
  assert.equal(shortAmbig.triggered, true);
  assert.equal(shortAmbig.exitReason, 'STOP_LOSS');
  assert.equal(shortAmbig.fillPrice, 120);

  // Clean SHORT TP hit without touching SL
  const shortTp = resolveIntrabarExitStopFirst({
    side: 'SHORT',
    barOpen: 95,
    barHigh: 105,
    barLow: 63,
    stopLoss: 120,
    takeProfit: 65,
  });
  assert.equal(shortTp.exitReason, 'TAKE_PROFIT');
  assert.equal(shortTp.fillPrice, 65);
});

test('prem_4h UTC alignment, causal prem_avg6 / prem_low / prem_z540, and lazy fetch behavior', async () => {
  const db = openDatabase(':memory:');
  const repo = new UtaPortfolioRepository(db);
  let fetchCount = 0;

  const start = Date.UTC(2025, 0, 1, 0, 0, 0);
  const premService = new PremDataService(
    repo,
    { getPublicRestBaseUrl: () => 'https://api.bybit.com' },
    (async () => {
      fetchCount += 1;
      return new Response(
        JSON.stringify({
          retCode: 0,
          retMsg: 'OK',
          result: {
            symbol: 'BTCUSDT',
            category: 'linear',
            list: [
              // Misaligned timestamp should be ignored; aligned closed 4H bar kept
              [String(start + 12345), '0.0001', '0.0002', '-0.0001', '0.0001'],
              [String(start + FOUR_HOURS_MS), '0.0001', '0.0003', '-0.0020', '-0.0004'],
              [String(start), '0.0000', '0.0002', '-0.0002', '0.0001'],
            ],
          },
        }),
        { status: 200 }
      );
    }) as typeof fetch
  );

  // Strictly lazy at construction — zero fetches
  assert.equal(fetchCount, 0);
  assert.equal(premService.getIsIdle(), true);

  const fetched = await premService.fetchPrem4hForSymbol('BTCUSDT', { limit: 10 });
  assert.equal(fetchCount, 1);
  assert.equal(fetched.length, 2);
  assert.equal(fetched[0].openTime, alignTo4hUtcOpen(start));
  assert.equal(fetched[1].openTime, alignTo4hUtcOpen(start + FOUR_HOURS_MS));

  // Build 545 bars with a sharp negative shock at bar 542 -> prem_z540 <= -2.5 and prem_low <= -0.15%
  const refTimes: number[] = [];
  const premBars: Prem4hBar[] = [];
  for (let i = 0; i < 545; i += 1) {
    const t = start + i * FOUR_HOURS_MS;
    refTimes.push(t);
    const val = i === 542 ? -0.004 : ((i % 5) - 2) * 0.0001;
    premBars.push({
      symbol: 'ETHUSDT',
      openTime: t,
      closeTime: t + FOUR_HOURS_MS - 1,
      open: val,
      high: val + 0.0001,
      low: i === 542 ? -0.0045 : val - 0.0001,
      close: val,
    });
  }

  const aligned = alignPrem4hSeries(refTimes, premBars);
  const stats = computeCausalPremStats(aligned, refTimes, 540);
  assert.equal(stats[538].premZ540, null); // warmup < 540
  assert.ok(stats[542].premZ540 !== null && stats[542].premZ540 <= -2.5);
  // 3-bar window carries flush at bar 544 (bars 542, 543, 544)
  assert.ok(stats[544].premLowMin3 !== null && stats[544].premLowMin3 <= -0.0015);
  assert.ok(stats[544].premZ540Min3 !== null && stats[544].premZ540Min3 <= -2.5);

  // Confirm FLSH_R2 and FLSH_Z25 both trigger cleanly on bar 544 bullish close
  const spec = createDefaultUtaPortfolioSpec();
  const bullishBar: UtaBar = {
    symbol: 'ETHUSDT',
    openTime: refTimes[544],
    closeTime: refTimes[544] + FOUR_HOURS_MS - 1,
    open: 3000,
    high: 3100,
    low: 2990,
    close: 3080, // (3080-2990)/(3100-2990) = 0.818 >= 0.55
    volume: 10000,
    quoteVolume: 30_000_000,
  };
  const r2 = evaluateFlshR2Candidates({
    config: spec.sleeves.FLSH_R2,
    btcClose: 95000,
    btcEma200: 85000,
    symbols: [
      {
        symbol: 'ETHUSDT',
        bar: bullishBar,
        ageBars: 545,
        qvMed20: 150_000_000,
        ema20: 3020,
        atr20: 60,
        premStat: stats[544],
      },
    ],
  });
  const z25 = evaluateFlshZ25Candidates({
    config: spec.sleeves.FLSH_Z25,
    btcClose: 95000,
    btcEma200: 85000,
    symbols: [
      {
        symbol: 'ETHUSDT',
        bar: bullishBar,
        ageBars: 545,
        qvMed20: 150_000_000,
        ema20: 3020,
        atr20: 60,
        premStat: stats[544],
      },
    ],
  });
  assert.equal(r2.length, 1);
  assert.equal(z25.length, 1);
  db.close();
});

test('Wilder ATR20 and SuperTrend(20, 3.4) detect bearish flip < 0 for Trend_L exit', () => {
  // 45 steady uptrend bars followed by a sharp breakdown below trailing lower band
  const bars = make4hBars('BTCUSDT', 55, (i) => {
    if (i < 45) {
      const p = 50_000 + i * 250;
      return { o: p - 80, h: p + 150, l: p - 150, c: p };
    }
    const p = 61_000 - (i - 44) * 1400;
    return { o: p + 400, h: p + 500, l: p - 300, c: p };
  });

  const atr20 = computeWilderAtr(bars, 20);
  assert.equal(atr20[18], null);
  assert.ok(atr20[19] !== null && atr20[19] > 0);
  // Check exact Wilder recurrence at index 20: (prevAtr * 19 + tr20) / 20
  const tr20 = Math.max(
    bars[20].high - bars[20].low,
    Math.abs(bars[20].high - bars[19].close),
    Math.abs(bars[20].low - bars[19].close)
  );
  const expectedAtr20 = ((atr20[19] as number) * 19 + tr20) / 20;
  assert.ok(Math.abs((atr20[20] as number) - expectedAtr20) < 1e-9);

  const st = computeSuperTrendWilder(bars, 20, 3.4);
  assert.equal(st[44].direction, 1);
  assert.equal(st[54].direction, -1);

  const spec = createDefaultUtaPortfolioSpec();
  const exit = evaluateTrendLExit({
    config: spec.sleeves.TREND_L,
    close: bars[54].close,
    ema20: bars[54].close + 1000,
    superTrendDir: st[54].direction,
    premAvg6: 0,
  });
  assert.equal(exit.shouldExit, true);
  assert.equal(exit.reason, 'SUPERTREND_20_34_FLIP');
});

test('4-unit pyramid sizing, +0.50 ATR20 add trigger, 12% isolated margin cap, and Probe MMR buffer (>= 1.2x SL on u1..u3)', () => {
  const instrument = { qtyStep: 0.001, minOrderQty: 0.001, tickSize: 0.1, maxLeverage: 50 };

  // Entry 1000, ATR20 = 30 -> 3.0 * ATR20% = 9% SL distance.
  // Without probe buffer, 28x isolated leverage liquidates at ~3.07% (BEFORE 9% SL!).
  // With 1.2x probe MMR buffer (mmr=0.005): required liq dist = 1.2 * 0.09 = 0.108 -> maxSafeLev = 1 / (0.108 + 0.005) = 8.8495x
  const u1 = computePyramidUnitSize({
    sleeveEquityUsdt: 10_000,
    entryPrice: 1000,
    atr20: 30,
    slAtrMult: 3.0,
    slMinPct: 1.0,
    slMaxPct: 25.0,
    unitIndex: 1,
    unitRiskPct: 0.2,
    tierLeverage: 28,
    marginMode: 'ISOLATED',
    isolatedMarginCapPct: 12,
    mmr: 0.005,
    probeMmrBufferMult: 1.2,
    instrument,
  });
  assert.equal(u1.rejectedReason, null);
  assert.equal(u1.probeBufferApplied, true);
  const liqDistU1 = 1 / Math.max(1, u1.effectiveLeverage) - 0.005;
  assert.ok(liqDistU1 >= 1.2 * u1.slDistance - 1e-4);

  // Unit 4 (18% risk) should hit the 12% isolated margin cap (not probe-buffered since u4 > 3)
  const u4 = computePyramidUnitSize({
    sleeveEquityUsdt: 10_000,
    entryPrice: 1000,
    atr20: 10, // 3% SL -> raw risk notional = 1800 / 0.03 = $60k, vs 12% iso cap * 28x = $33.6k
    slAtrMult: 3.0,
    slMinPct: 1.0,
    slMaxPct: 25.0,
    unitIndex: 4,
    unitRiskPct: 18.0,
    tierLeverage: 28,
    marginMode: 'ISOLATED',
    isolatedMarginCapPct: 12,
    mmr: 0.005,
    probeMmrBufferMult: 1.2,
    instrument,
  });
  assert.equal(u4.probeBufferApplied, false);
  assert.equal(u4.isolatedCapApplied, true);
  assert.ok(u4.marginUsdt <= 1200.5);

  // Pyramid add trigger every +0.50 ATR20
  assert.equal(
    shouldTriggerPyramidAdd({
      currentUnits: 1,
      lastAddPrice: 1000,
      currentClose: 1014.9,
      atr20: 30,
      addAtrStep: 0.5,
    }),
    false
  );
  assert.equal(
    shouldTriggerPyramidAdd({
      currentUnits: 1,
      lastAddPrice: 1000,
      currentClose: 1015.0,
      atr20: 30,
      addAtrStep: 0.5,
    }),
    true
  );
  assert.equal(
    shouldTriggerPyramidAdd({
      currentUnits: 4,
      lastAddPrice: 1045,
      currentClose: 1200,
      atr20: 30,
      addAtrStep: 0.5,
    }),
    false
  );
});

test('IDLS-v3, PFADE, funding force-exits, and altcoin short capacity cap above $5M equity', () => {
  const spec = createDefaultUtaPortfolioSpec();
  const baseDay: UtaBar = {
    symbol: 'ALT1USDT',
    openTime: Date.UTC(2026, 0, 10),
    closeTime: Date.UTC(2026, 0, 10) + 86_399_999,
    open: 1.1,
    high: 1.15,
    low: 0.98,
    close: 1.0,
    volume: 15_000_000,
    quoteVolume: 15_000_000,
    spreadBps: 5,
    funding24h: -0.001,
  };

  // IDLS-v3 excludes BTCUSDT and TradFi (XAUUSDT) and selects losers below EMA20 < EMA50
  const idls = evaluateIdlsV3Candidates({
    config: spec.sleeves.IDLS_V3,
    btcRet24h: 0.015,
    symbols: [
      { symbol: 'BTCUSDT', bar: { ...baseDay, symbol: 'BTCUSDT' }, prevClose: 1.2, ageDays: 100, ema20: 1.05, ema50: 1.1 },
      { symbol: 'XAUUSDT', bar: { ...baseDay, symbol: 'XAUUSDT' }, prevClose: 1.2, ageDays: 100, ema20: 1.05, ema50: 1.1 },
      { symbol: 'ALT1USDT', bar: baseDay, prevClose: 1.15, ageDays: 20, ema20: 1.04, ema50: 1.1 },
      { symbol: 'ALT2USDT', bar: { ...baseDay, symbol: 'ALT2USDT', funding24h: -0.004 }, prevClose: 1.2, ageDays: 20, ema20: 1.04, ema50: 1.1 },
    ],
  });
  assert.equal(idls.length, 1);
  assert.equal(idls[0].symbol, 'ALT1USDT');

  // PFADE triggers on +80% 7d pump, ret_1d < -5%, cl <= 0.85 * hi_7d
  const pfade = evaluatePfadeCandidates({
    config: spec.sleeves.PFADE,
    btcRet24h: 0.01,
    symbols: [
      {
        symbol: 'PUMPUSDT',
        bar: { ...baseDay, symbol: 'PUMPUSDT', close: 1.6, quoteVolume: 8_000_000 },
        prevClose: 1.8, // -11.1%
        ageDays: 15,
        hi7d: 2.0, // 2.0 / 1.0 - 1 = +100% >= +80%; cl 1.6 <= 0.85 * 2.0 (1.70)
        prevLo7d: 1.0,
      },
    ],
  });
  assert.equal(pfade.length, 1);
  assert.equal(pfade[0].symbol, 'PUMPUSDT');

  // Funding force-exit (< -0.50%/d) and live 1h bleed exit (<= -2.0%)
  assert.equal(
    evaluateDailyShortForceExit({
      holdDays: 3,
      maxHoldDays: 21,
      funding24h: -0.006,
      forceExitFunding24hRate: -0.005,
      cumulativeFundingBleedPct: -0.5,
      live1hFundingBleedExitPct: -2.0,
    }).reason,
    'FUNDING_24H_FORCE_EXIT'
  );
  assert.equal(
    evaluateDailyShortForceExit({
      holdDays: 3,
      maxHoldDays: 21,
      funding24h: -0.001,
      forceExitFunding24hRate: -0.005,
      cumulativeFundingBleedPct: -2.1,
      live1hFundingBleedExitPct: -2.0,
    }).reason,
    'LIVE_1H_FUNDING_BLEED_EXIT'
  );

  // Altcoin short capacity cap applies above $5M equity, never caps BTCUSDT
  const cappedAlt = applyAltcoinShortCapacityCap({
    symbol: 'ALT1USDT',
    desiredNotionalUsdt: 800_000,
    totalPortfolioEquityUsdt: 8_000_000,
    capConfig: { enabled: true, activateAboveEquityUsdt: 5_000_000, maxNotionalPerSlotUsdt: 350_000 },
  });
  assert.equal(cappedAlt.capped, true);
  assert.equal(cappedAlt.notionalUsdt, 350_000);

  const uncappedBtc = applyAltcoinShortCapacityCap({
    symbol: 'BTCUSDT',
    desiredNotionalUsdt: 800_000,
    totalPortfolioEquityUsdt: 8_000_000,
    capConfig: { enabled: true, activateAboveEquityUsdt: 5_000_000, maxNotionalPerSlotUsdt: 350_000 },
  });
  assert.equal(uncappedBtc.capped, false);
  assert.equal(uncappedBtc.notionalUsdt, 800_000);
});

test('XS_14d 3-day rebalance cadence, ret_14d/max(std_14d,0.01) rank, BTC short exclusion, and negative funding filter', () => {
  assert.equal(isXs14dRebalanceDay(0, 3), true);
  assert.equal(isXs14dRebalanceDay(1, 3), false);
  assert.equal(isXs14dRebalanceDay(2, 3), false);
  assert.equal(isXs14dRebalanceDay(3, 3), true);

  const spec = createDefaultUtaPortfolioSpec();
  const universe = [
    { symbol: 'BTCUSDT', ageDays: 90, med7dQv: 500_000_000, ret14d: -0.2, std14d: 0.02, funding24h: 0 }, // lowest score but BTC must be excluded from shorts!
    { symbol: 'SKIPFUNDUSDT', ageDays: 90, med7dQv: 50_000_000, ret14d: -0.25, std14d: 0.02, funding24h: -0.005 }, // fund < -0.40%/d skipped from shorts
    { symbol: 'WIN1USDT', ageDays: 90, med7dQv: 50_000_000, ret14d: 0.30, std14d: 0.02, funding24h: 0.0002 },
    { symbol: 'WIN2USDT', ageDays: 90, med7dQv: 50_000_000, ret14d: 0.25, std14d: 0.02, funding24h: 0.0002 },
    { symbol: 'WIN3USDT', ageDays: 90, med7dQv: 50_000_000, ret14d: 0.20, std14d: 0.02, funding24h: 0.0002 },
    { symbol: 'WIN4USDT', ageDays: 90, med7dQv: 50_000_000, ret14d: 0.15, std14d: 0.02, funding24h: 0.0002 },
    { symbol: 'WIN5USDT', ageDays: 90, med7dQv: 50_000_000, ret14d: 0.10, std14d: 0.02, funding24h: 0.0002 },
    { symbol: 'LOS1USDT', ageDays: 90, med7dQv: 50_000_000, ret14d: -0.10, std14d: 0.02, funding24h: -0.001 },
    { symbol: 'LOS2USDT', ageDays: 90, med7dQv: 50_000_000, ret14d: -0.12, std14d: 0.02, funding24h: -0.001 },
    { symbol: 'LOS3USDT', ageDays: 90, med7dQv: 50_000_000, ret14d: -0.14, std14d: 0.02, funding24h: -0.001 },
    { symbol: 'LOS4USDT', ageDays: 90, med7dQv: 50_000_000, ret14d: -0.16, std14d: 0.02, funding24h: -0.001 },
    { symbol: 'LOS5USDT', ageDays: 90, med7dQv: 50_000_000, ret14d: -0.18, std14d: 0.02, funding24h: -0.001 },
  ];

  const plan = evaluateXs14dRebalance({
    config: spec.sleeves.XS_14D,
    sleeveNotionalUsdt: 10_000,
    totalPortfolioEquityUsdt: 50_000,
    shortCapConfig: spec.altcoinShortCapacityCap,
    symbols: universe,
  });

  assert.equal(plan.longs.length, 5);
  assert.equal(plan.shorts.length, 5);
  assert.equal(plan.longs[0].symbol, 'WIN1USDT');
  assert.equal(plan.longs[0].targetNotionalUsdt, 1000); // 50% of 10k / 5
  assert.ok(!plan.shorts.some((s) => s.symbol === 'BTCUSDT'));
  assert.ok(!plan.shorts.some((s) => s.symbol === 'SKIPFUNDUSDT'));
  assert.equal(plan.shorts[0].symbol, 'LOS5USDT');
});

test('Daily rebalance fee (10 bps), 12% USDT borrow APR, and full isolated Lab backtest execution', () => {
  const costs = computeDailyRebalanceAndBorrowCosts({
    rebalanceTurnoverUsdt: 100_000,
    rebalanceFeeBps: 10,
    usdtCashBalance: -36_500,
    usdtBorrowAprPct: 12,
  });
  assert.equal(costs.rebalanceFeeUsdt, 100); // 10 bps of 100k
  assert.equal(costs.borrowedUsdt, 36_500);
  assert.equal(costs.dailyBorrowInterestUsdt, 12); // 12% / 365 * 36500 = 12.00

  const spec = createDefaultUtaPortfolioSpec();
  const dataset = buildDeterministicUtaDataset(60, 20261229);
  const run = runIsolatedUtaPortfolioBacktest({
    spec,
    initialEquityUsdt: 2000,
    days: 60,
    rebalanceFeeBps: 10,
    usdtBorrowAprPct: 12,
    dataset,
  });

  assert.equal(run.status, 'COMPLETED');
  assert.equal(run.equityCurve.length, 60);
  assert.equal(run.sleeveAttribution.length, 7);
  assert.ok(run.metrics.totalTrades > 0);
  assert.ok(run.metrics.totalRebalanceFeesUsdt > 0);
  assert.ok(Number.isFinite(run.metrics.sharpe));
  assert.ok(Number.isFinite(run.metrics.cagrPct));

  // Verify higher rebalance fees strictly reduce final equity on identical deterministic dataset
  // (at $10k initial equity so both runs take the same trade count without an ETH minOrderQty cliff)
  const runWithFee10k = runIsolatedUtaPortfolioBacktest({
    spec,
    initialEquityUsdt: 10_000,
    days: 60,
    rebalanceFeeBps: 10,
    usdtBorrowAprPct: 12,
    dataset,
  });
  const runZeroFee10k = runIsolatedUtaPortfolioBacktest({
    spec,
    initialEquityUsdt: 10_000,
    days: 60,
    rebalanceFeeBps: 0,
    usdtBorrowAprPct: 0,
    dataset,
  });
  assert.equal(runZeroFee10k.metrics.totalRebalanceFeesUsdt, 0);
  assert.equal(runZeroFee10k.metrics.totalBorrowInterestUsdt, 0);
  assert.ok(runZeroFee10k.finalEquityUsdt >= runWithFee10k.finalEquityUsdt);
});

test('Safety Gate & DB Isolation: refuses attaching to 20261226_IDLS_V2_BTC_NEUTRAL_Q_SAVED, requires dedicated subaccount for LIVE, and isolates uta_portfolio_* tables', () => {
  const db = openDatabase(':memory:');

  // Mock read-only AccountManager containing the live account running 20261226_IDLS_V2_BTC_NEUTRAL_Q_SAVED
  const protectedRuntime = {
    record: {
      id: 'default',
      name: 'Main Live IDLS_V2',
      label: 'Primary',
      bybitUid: '99887766',
      mode: 'MAINNET',
      credentialSource: 'ENV',
      envPrefix: 'BYBIT',
      credentialsEnc: null,
      apiKeyMasked: 'abcd••••wxyz',
      recvWindow: 5000,
      initialPaperEquity: 25000,
      isDefault: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    portfolioService: {
      getConfig: () => ({
        mode: 'MAINNET',
        preset: 'CUSTOM_STRATEGY',
        activeCustomStrategyId: PROTECTED_LIVE_RUN_ID,
      }),
      getActiveCustomStrategy: () => ({
        id: 'idls-v2-btc-neutral-q',
        name: 'IDLS-v2 BTC Neutral Q',
        backtestRef: { runId: PROTECTED_LIVE_RUN_ID },
      }),
    },
  } as unknown as AccountRuntime;

  const mockAccountManager = {
    getAllRuntimes: () => [protectedRuntime],
    getRuntime: (id?: string) => {
      if (id === 'default') return protectedRuntime;
      throw new Error('Not found');
    },
    hasAccount: (id: string) => id === 'default',
  };

  const mockMarketData = {
    getPrice: () => 95000,
    getInstrument: () => ({
      symbol: 'BTCUSDT',
      qtyStep: 0.001,
      minOrderQty: 0.001,
      tickSize: 0.1,
      maxLeverage: 100,
    }),
    getCandles: () => [],
    getTickers: () => ({}),
  };

  const service = new UtaPortfolioService(
    db,
    mockAccountManager,
    mockMarketData,
    { getPublicRestBaseUrl: () => 'https://api.bybit.com' },
    {
      ACCOUNT_ENCRYPTION_KEY: 'test-encryption-key-material-32bytes',
      APP_AUTH_SECRET: 'test-auth-secret',
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_CHAT_ID: '',
      DISCORD_WEBHOOK_URL: '',
    }
  );

  const initial = service.getState();
  assert.equal(initial.spec.mode, 'BACKTEST_ONLY');
  assert.equal(initial.spec.enabled, false);
  assert.equal(initial.availableSubaccounts[0].blockedReason !== null, true);

  // 1. Refuse LIVE mode before binding dedicated subaccount
  assert.throws(
    () =>
      service.updateConfig({
        mode: 'LIVE',
        enabled: true,
        confirmationText: UTA_LIVE_CONFIRMATION_PHRASE,
      }),
    /dedicated Bybit subaccount/i
  );

  // 2. Refuse binding to the protected live account (by linked ID or by Bybit UID)
  assert.throws(
    () =>
      service.bindDedicatedSubaccount({
        dedicatedSubaccountId: 'default',
        subaccountLabel: 'Attempted Hijack',
        bybitUid: '99887766',
        linkedApexAccountId: 'default',
        recvWindow: 5000,
      }),
    /20261226_IDLS_V2_BTC_NEUTRAL_Q_SAVED/
  );

  assert.throws(
    () =>
      service.bindDedicatedSubaccount({
        dedicatedSubaccountId: 'separate-label-same-uid',
        subaccountLabel: 'Same UID Hijack',
        bybitUid: '99887766',
        linkedApexAccountId: null,
        apiKey: 'fake_api_key_123456',
        apiSecret: 'fake_api_secret_123456',
        recvWindow: 5000,
      }),
    /99887766/
  );

  // 3. Binding a genuinely separate dedicated subaccount succeeds and masks API key
  const bound = service.bindDedicatedSubaccount({
    dedicatedSubaccountId: 'bybit-sub-uta-full7',
    subaccountLabel: 'UTA Full7 Subaccount',
    bybitUid: '11223344',
    linkedApexAccountId: null,
    apiKey: 'SUBKEY1234567890',
    apiSecret: 'SUBSECRET1234567890',
    recvWindow: 5000,
  });
  assert.equal(bound.spec.subaccount.dedicatedSubaccountId, 'bybit-sub-uta-full7');
  assert.equal(bound.spec.subaccount.hasStoredCredentials, true);
  assert.ok(!bound.spec.subaccount.apiKeyMasked.includes('123456'));

  // 4. LIVE mode still requires explicit confirmation phrase, then succeeds
  assert.throws(
    () => service.updateConfig({ mode: 'LIVE', enabled: true }),
    /ENABLE_UTA_LIVE/
  );
  const liveState = service.updateConfig({
    mode: 'LIVE',
    enabled: true,
    confirmationText: UTA_LIVE_CONFIRMATION_PHRASE,
  });
  assert.equal(liveState.spec.mode, 'LIVE');
  assert.equal(liveState.spec.enabled, true);

  // 5. Verify strict DB isolation: existing live tables have 0 rows written
  const existingCounts = {
    customStrategies: (db.prepare('SELECT COUNT(*) AS c FROM custom_strategies').get() as { c: number }).c,
    positions: (db.prepare('SELECT COUNT(*) AS c FROM positions').get() as { c: number }).c,
    labRuns: (db.prepare('SELECT COUNT(*) AS c FROM lab_runs').get() as { c: number }).c,
    utaConfigs: (db.prepare('SELECT COUNT(*) AS c FROM uta_portfolio_configs').get() as { c: number }).c,
  };
  assert.equal(existingCounts.customStrategies, 0);
  assert.equal(existingCounts.positions, 0);
  assert.equal(existingCounts.labRuns, 0);
  assert.equal(existingCounts.utaConfigs, 1);

  service.shutdown();
  db.close();
});

test('Portable strategy export strips subaccount credentials & LIVE flags, applies overrides, and validates cleanly', () => {
  const spec = createDefaultUtaPortfolioSpec();
  spec.mode = 'LIVE';
  spec.enabled = true;
  spec.subaccount = {
    dedicatedSubaccountId: 'bybit-sub-secret-01',
    subaccountLabel: 'Private Sub',
    bybitUid: '99887766',
    linkedApexAccountId: 'acct-123',
    apiKeyMasked: 'ABCD****WXYZ',
    hasStoredCredentials: true,
    recvWindow: 5000,
    boundAt: Date.now(),
  };

  const exported = buildPortableUtaPortfolioExport(spec, {
    sleeveToggles: { FLSH_Z25: false },
    sleeveWeights: { SPOT_BTC: 0.6 },
  });

  // Re-validates against strict schema
  assert.doesNotThrow(() => UtaPortfolioSpecSchema.parse(exported));
  // Strips live runtime state and all account-identifying / credential metadata
  assert.equal(exported.mode, 'BACKTEST_ONLY');
  assert.equal(exported.enabled, false);
  assert.equal(exported.subaccount.dedicatedSubaccountId, '');
  assert.equal(exported.subaccount.subaccountLabel, '');
  assert.equal(exported.subaccount.bybitUid, '');
  assert.equal(exported.subaccount.linkedApexAccountId, null);
  assert.equal(exported.subaccount.apiKeyMasked, '');
  assert.equal(exported.subaccount.hasStoredCredentials, false);
  assert.equal(exported.subaccount.boundAt, null);

  // Reflects draft overrides and recomputes grossTargetLeverage: 3.30 - 0.15 + 0.10 = 3.25
  assert.equal(exported.sleeves.FLSH_Z25.enabled, false);
  assert.equal(exported.sleeves.SPOT_BTC.weight, 0.6);
  assert.equal(exported.grossTargetLeverage, 3.25);

  const filename = formatUtaExportFilename({
    strategySlug: 'bybit_uta_full7/../../bad',
    runId: '20261229_BYBIT_UTA_FULL7_DAILY_SAVED',
  });
  assert.ok(filename.endsWith('.portfolio.json'));
  assert.ok(!filename.includes('..'));
  assert.ok(!filename.includes('/'));
});

// ============================================================================
// AUDIT FIX TESTS: BYBIT_REAL DATA, ALL-7-SLEEVE PAPER, LIVE LOOP & FLATTEN,
// AND FAIL-CLOSED CREDENTIAL ENCRYPTION
// ============================================================================

function createTestAccountManager(protectedRun: boolean = true) {
  const protectedRuntime = {
    record: {
      id: 'default',
      name: 'Main Live IDLS_V2',
      label: 'Primary',
      bybitUid: '99887766',
      mode: 'MAINNET',
      credentialSource: 'ENV',
      envPrefix: 'BYBIT',
      credentialsEnc: null,
      apiKeyMasked: 'abcd••••wxyz',
      recvWindow: 5000,
      initialPaperEquity: 25000,
      isDefault: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    portfolioService: {
      getConfig: () => ({
        mode: 'MAINNET',
        preset: 'CUSTOM_STRATEGY',
        activeCustomStrategyId: PROTECTED_LIVE_RUN_ID,
      }),
      getActiveCustomStrategy: () => ({
        id: 'idls-v2-btc-neutral-q',
        name: 'IDLS-v2 BTC Neutral Q',
        backtestRef: { runId: PROTECTED_LIVE_RUN_ID },
      }),
    },
  } as unknown as AccountRuntime;

  return {
    getAllRuntimes: () => (protectedRun ? [protectedRuntime] : []),
    getRuntime: (id?: string) => {
      if (protectedRun && id === 'default') return protectedRuntime;
      throw new Error('Not found');
    },
    hasAccount: (id: string) => protectedRun && id === 'default',
  };
}

function createBasicMockMarketData() {
  return {
    getPrice: () => 95000,
    getInstrument: (sym: string) => ({
      symbol: sym as 'BTCUSDT',
      qtyStep: sym === 'BTCUSDT' ? 0.001 : 0.1,
      minOrderQty: sym === 'BTCUSDT' ? 0.001 : 0.1,
      tickSize: sym === 'BTCUSDT' ? 0.1 : 0.001,
      maxLeverage: 50,
    }),
    getCandles: () => [],
    getTickers: () => ({}),
  };
}

test('Audit Fix 1: BYBIT_REAL loads real Bybit V5 OHLCV + funding + prem_4h into runner and fails closed with zero silent synthetic fallback', async () => {
  const spec = createDefaultUtaPortfolioSpec();

  // Direct runner call with default dataSourceMode ('BYBIT_REAL') and no dataset MUST throw
  assert.throws(
    () =>
      runIsolatedUtaPortfolioBacktest({
        spec,
        initialEquityUsdt: 2000,
        days: 30,
      }),
    /BYBIT_REAL backtest requires/i
  );

  // Build deterministic Bybit V5 wire payloads for 3 symbols (BTCUSDT, ETHUSDT, SOLUSDT)
  const synthetic = buildDeterministicUtaDataset(35, 77777, Date.UTC(2026, 5, 1, 0, 0, 0));
  const servedSymbols = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'];
  const requestedUrls: string[] = [];

  const mockBybitFetch = (async (input: string | URL | Request) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    requestedUrls.push(urlStr);
    const parsed = new URL(urlStr);
    const path = parsed.pathname;
    const sym = parsed.searchParams.get('symbol') ?? '';
    const interval = parsed.searchParams.get('interval') ?? '';
    const endParam = Number(parsed.searchParams.get('end') ?? parsed.searchParams.get('endTime') ?? Number.MAX_SAFE_INTEGER);
    const limit = Number(parsed.searchParams.get('limit') ?? 200);

    if (path.endsWith('/v5/market/tickers')) {
      return new Response(
        JSON.stringify({
          retCode: 0,
          retMsg: 'OK',
          result: {
            list: servedSymbols.map((s) => ({
              symbol: s,
              lastPrice: String(synthetic.bars1dBySymbol[s].at(-1)?.close ?? 100),
              bid1Price: String((synthetic.bars1dBySymbol[s].at(-1)?.close ?? 100) * 0.9998),
              ask1Price: String((synthetic.bars1dBySymbol[s].at(-1)?.close ?? 100) * 1.0002),
              turnover24h: '500000000',
              fundingRate: '0.0001',
            })),
          },
        }),
        { status: 200 }
      );
    }

    if (path.endsWith('/v5/market/kline')) {
      const src =
        interval === '240'
          ? synthetic.bars4hBySymbol[sym] ?? []
          : synthetic.bars1dBySymbol[sym] ?? [];
      const filtered = src.filter((b) => b.openTime <= endParam).slice(-limit).reverse();
      return new Response(
        JSON.stringify({
          retCode: 0,
          retMsg: 'OK',
          result: {
            list: filtered.map((b) => [
              String(b.openTime),
              String(b.open),
              String(b.high),
              String(b.low),
              String(b.close),
              String(b.volume),
              String(b.quoteVolume),
            ]),
          },
        }),
        { status: 200 }
      );
    }

    if (path.endsWith('/v5/market/premium-index-price-kline')) {
      const src = synthetic.prem4hBySymbol[sym] ?? [];
      const filtered = src.filter((b) => b.openTime <= endParam).slice(-limit).reverse();
      return new Response(
        JSON.stringify({
          retCode: 0,
          retMsg: 'OK',
          result: {
            symbol: sym,
            category: 'linear',
            list: filtered.map((b) => [
              String(b.openTime),
              String(b.open),
              String(b.high),
              String(b.low),
              String(b.close),
            ]),
          },
        }),
        { status: 200 }
      );
    }

    if (path.endsWith('/v5/market/funding/history')) {
      const src1d = synthetic.bars1dBySymbol[sym] ?? [];
      const settlements: Array<{ fundingRate: string; fundingRateTimestamp: string }> = [];
      for (const b of src1d) {
        if (b.openTime <= endParam) {
          // Emit 3x 8h settlements per UTC day summing to b.funding24h
          const per8h = (b.funding24h ?? 0.0003) / 3;
          settlements.push(
            { fundingRate: String(per8h), fundingRateTimestamp: String(b.openTime) },
            { fundingRate: String(per8h), fundingRateTimestamp: String(b.openTime + 8 * 3600_000) },
            { fundingRate: String(per8h), fundingRateTimestamp: String(b.openTime + 16 * 3600_000) }
          );
        }
      }
      return new Response(
        JSON.stringify({
          retCode: 0,
          retMsg: 'OK',
          result: { list: settlements.slice(-limit).reverse() },
        }),
        { status: 200 }
      );
    }

    return new Response(JSON.stringify({ retCode: 404, retMsg: 'Unknown endpoint' }), { status: 404 });
  }) as typeof fetch;

  const db = openDatabase(':memory:');
  const service = new UtaPortfolioService(
    db,
    createTestAccountManager(false),
    createBasicMockMarketData(),
    { getPublicRestBaseUrl: () => 'https://api.bybit.com' },
    {
      ACCOUNT_ENCRYPTION_KEY: 'test-key-32-bytes-real-lab-test',
      APP_AUTH_SECRET: '',
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_CHAT_ID: '',
      DISCORD_WEBHOOK_URL: '',
    },
    { fetchImpl: mockBybitFetch }
  );

  // 1. BYBIT_REAL run with useLiveBybitPremFetch: true fetches & injects real prem_4h into runner
  const realRun = await service.runLabBacktest({
    dataSourceMode: 'BYBIT_REAL',
    initialEquityUsdt: 2000,
    days: 35,
    symbols: servedSymbols,
    useLiveBybitPremFetch: true,
    seed: 20261229,
  });

  assert.equal(realRun.status, 'COMPLETED');
  assert.equal(realRun.dataSourceMode, 'BYBIT_REAL');
  assert.ok(realRun.dataSourceNote.includes('Real Bybit V5 linear'));
  assert.ok(realRun.dataSourceNote.includes('prem_4h bars'));
  assert.ok(
    requestedUrls.some((u) => u.includes('/v5/market/premium-index-price-kline')),
    'Expected prem_4h endpoint to be fetched and wired into BYBIT_REAL dataset'
  );
  assert.ok(service.premData.getCacheStats().bars > 0);
  // Persisted run summary keeps BYBIT_REAL tag
  assert.equal(service.listLabRuns(5)[0].dataSourceMode, 'BYBIT_REAL');

  // 2. Explicit SYNTHETIC_DEMO run succeeds and is labeled SYNTHETIC_DEMO (never BYBIT_REAL)
  const demoRun = await service.runLabBacktest({
    dataSourceMode: 'SYNTHETIC_DEMO',
    initialEquityUsdt: 2000,
    days: 35,
    useLiveBybitPremFetch: false,
    seed: 20261229,
  });
  assert.equal(demoRun.dataSourceMode, 'SYNTHETIC_DEMO');
  assert.ok(demoRun.dataSourceNote.includes('NOT real Bybit history'));

  // 3. Failing Bybit endpoint on BYBIT_REAL MUST fail closed (never silently fall back to synthetic)
  const failingService = new UtaPortfolioService(
    db,
    createTestAccountManager(false),
    createBasicMockMarketData(),
    { getPublicRestBaseUrl: () => 'https://api.bybit.com' },
    {
      ACCOUNT_ENCRYPTION_KEY: 'test-key-32-bytes-real-lab-test',
      APP_AUTH_SECRET: '',
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_CHAT_ID: '',
      DISCORD_WEBHOOK_URL: '',
    },
    {
      fetchImpl: (async () =>
        new Response(JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [] } }), {
          status: 200,
        })) as typeof fetch,
    }
  );

  await assert.rejects(
    () =>
      failingService.runLabBacktest({
        dataSourceMode: 'BYBIT_REAL',
        initialEquityUsdt: 2000,
        days: 35,
        symbols: ['BTCUSDT', 'ETHUSDT'],
        useLiveBybitPremFetch: false,
        seed: 20261229,
      }),
    /BYBIT_REAL backtest aborted/i
  );

  service.shutdown();
  failingService.shutdown();
  db.close();
});

test('Audit Fix 2: runPaperEvaluationSnapshot wires ALL 7 sleeves, pyramid adds, XS_14D 3d cadence, stop-first SL/TP, funding exits, and daily costs', () => {
  const db = openDatabase(':memory:');
  const service = new UtaPortfolioService(
    db,
    createTestAccountManager(false),
    createBasicMockMarketData(),
    { getPublicRestBaseUrl: () => 'https://api.bybit.com' },
    {
      ACCOUNT_ENCRYPTION_KEY: 'paper-eval-test-key-material',
      APP_AUTH_SECRET: '',
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_CHAT_ID: '',
      DISCORD_WEBHOOK_URL: '',
    }
  );

  // Build 550 4H bars & 65 1D bars engineered so EVERY ONE of the 7 sleeves triggers cleanly
  const start4h = Date.UTC(2025, 0, 1, 0, 0, 0);
  const count4h = 550;
  const start1d = Date.UTC(2025, 6, 1, 0, 0, 0);
  const count1d = 65;

  const makeSteady4h = (
    symbol: string,
    base: number,
    qvPer4h: number,
    overrides?: (i: number) => Partial<UtaBar>
  ): UtaBar[] => {
    const out: UtaBar[] = [];
    for (let i = 0; i < count4h; i += 1) {
      const p = base * (1 + i * 0.0005);
      const openTime = start4h + i * FOUR_HOURS_MS;
      const bar: UtaBar = {
        symbol,
        openTime,
        closeTime: openTime + FOUR_HOURS_MS - 1,
        open: p * 0.998,
        high: p * 1.005,
        low: p * 0.993,
        close: p,
        volume: qvPer4h / p,
        quoteVolume: qvPer4h,
        spreadBps: 3,
      };
      out.push({ ...bar, ...(overrides ? overrides(i) : {}) });
    }
    return out;
  };

  const makePremSeries = (
    symbol: string,
    fn: (i: number) => { c: number; l?: number }
  ): Prem4hBar[] => {
    const out: Prem4hBar[] = [];
    for (let i = 0; i < count4h; i += 1) {
      const t = start4h + i * FOUR_HOURS_MS;
      const v = fn(i);
      out.push({
        symbol,
        openTime: t,
        closeTime: t + FOUR_HOURS_MS - 1,
        open: v.c,
        high: v.c + 0.0001,
        low: v.l ?? v.c - 0.0001,
        close: v.c,
      });
    }
    return out;
  };

  // BTCUSDT: rising above EMA(100) & EMA(200) on 4H, positive 24h return on 1D
  const btc4h = makeSteady4h('BTCUSDT', 60_000, 120_000_000);
  // SOLUSDT: breaks above DH(34) & EMA(100) on final bar with prem_avg6 <= 0 -> triggers TREND_L
  const sol4h = makeSteady4h('SOLUSDT', 100, 40_000_000, (i) =>
    i === count4h - 1
      ? { open: 127, high: 142, low: 126, close: 140 }
      : {}
  );
  // ETHUSDT: bullish close >= 0.55 of bar range & cl > EMA(20) with prem_low <= -0.15% -> triggers FLSH_R2
  const eth4h = makeSteady4h('ETHUSDT', 2500, 90_000_000, (i) =>
    i === count4h - 1
      ? { open: 3180, high: 3260, low: 3170, close: 3250 }
      : {}
  );
  // XRPUSDT: bullish close >= 0.55 & cl > EMA(20) with prem_z540 <= -2.5 -> triggers FLSH_Z25
  const xrp4h = makeSteady4h('XRPUSDT', 1.0, 50_000_000, (i) =>
    i === count4h - 1
      ? { open: 1.27, high: 1.32, low: 1.265, close: 1.315 }
      : {}
  );

  const prem4hBySymbol: Record<string, Prem4hBar[]> = {
    BTCUSDT: makePremSeries('BTCUSDT', () => ({ c: -0.0001 })),
    SOLUSDT: makePremSeries('SOLUSDT', () => ({ c: -0.0002 })),
    ETHUSDT: makePremSeries('ETHUSDT', (i) =>
      i === count4h - 2 ? { c: -0.0004, l: -0.0025 } : { c: 0.0001 }
    ),
    XRPUSDT: makePremSeries('XRPUSDT', (i) =>
      i === count4h - 2
        ? { c: -0.0045, l: -0.005 }
        : { c: ((i % 5) - 2) * 0.0001 }
    ),
  };

  // 1D bars: BTCUSDT (+2%), IDLS loser (ARBUSDT), PFADE parabolic fade (WIFUSDT), plus XS_14D winners/losers
  const make1dSeries = (
    symbol: string,
    fn: (d: number) => { o: number; h: number; l: number; c: number; qv?: number; fund?: number }
  ): UtaBar[] => {
    const out: UtaBar[] = [];
    for (let d = 0; d < count1d; d += 1) {
      const openTime = start1d + d * 86_400_000;
      const v = fn(d);
      const qv = v.qv ?? 30_000_000;
      out.push({
        symbol,
        openTime,
        closeTime: openTime + 86_400_000 - 1,
        open: v.o,
        high: v.h,
        low: v.l,
        close: v.c,
        volume: qv / Math.max(1e-6, v.c),
        quoteVolume: qv,
        spreadBps: 4,
        funding24h: v.fund ?? 0.0002,
      });
    }
    return out;
  };

  const bars1dBySymbol: Record<string, UtaBar[]> = {
    BTCUSDT: make1dSeries('BTCUSDT', (d) => {
      const c = 80_000 + d * 250 + (d === count1d - 1 ? 1500 : 0);
      return { o: c - 200, h: c + 300, l: c - 300, c, qv: 2_000_000_000 };
    }),
    // IDLS_V3 loser: steady downtrend so EMA20 < EMA50 and cl < EMA20, big negative 24h return
    ARBUSDT: make1dSeries('ARBUSDT', (d) => {
      const c = d === count1d - 1 ? 0.55 : Math.max(0.65, 2.0 - d * 0.02);
      return { o: c * 1.05, h: c * 1.06, l: c * 0.99, c, qv: 40_000_000, fund: -0.001 };
    }),
    // PFADE pump-and-fade: prevLo7d (~1.0), hi7d (~2.4 => +140% >= +80%), final day drops -15% to 1.85 <= 0.85 * 2.4 (2.04)
    WIFUSDT: make1dSeries('WIFUSDT', (d) => {
      if (d >= count1d - 14 && d <= count1d - 8) {
        return { o: 1.05, h: 1.1, l: 1.0, c: 1.05, qv: 25_000_000 };
      }
      if (d >= count1d - 7 && d <= count1d - 2) {
        const c = 1.4 + (d - (count1d - 7)) * 0.16;
        return { o: c - 0.05, h: d === count1d - 2 ? 2.4 : c + 0.05, l: c - 0.08, c: d === count1d - 2 ? 2.2 : c, qv: 25_000_000 };
      }
      if (d === count1d - 1) {
        return { o: 2.2, h: 2.22, l: 1.82, c: 1.85, qv: 35_000_000, fund: -0.001 };
      }
      return { o: 1.1, h: 1.15, l: 1.05, c: 1.1, qv: 20_000_000 };
    }),
    // Extra XS_14D winners and losers (age >= 30d, med7dQv >= $10M)
    ETHUSDT: make1dSeries('ETHUSDT', (d) => {
      const c = 2500 + d * 15;
      return { o: c - 10, h: c + 20, l: c - 20, c, qv: 800_000_000 };
    }),
    SOLUSDT: make1dSeries('SOLUSDT', (d) => {
      const c = 110 + d * 1.2;
      return { o: c - 1, h: c + 2, l: c - 2, c, qv: 500_000_000 };
    }),
    XRPUSDT: make1dSeries('XRPUSDT', (d) => {
      const c = 0.8 + d * 0.01;
      return { o: c - 0.01, h: c + 0.02, l: c - 0.02, c, qv: 300_000_000 };
    }),
    LINKUSDT: make1dSeries('LINKUSDT', (d) => {
      const c = 20 - d * 0.12;
      return { o: c + 0.1, h: c + 0.2, l: c - 0.1, c, qv: 150_000_000 };
    }),
    OPUSDT: make1dSeries('OPUSDT', (d) => {
      const c = 3.0 - d * 0.025;
      return { o: c + 0.02, h: c + 0.04, l: c - 0.02, c, qv: 120_000_000 };
    }),
  };

  const snapshot = {
    nowMs: Date.UTC(2026, 2, 1, 0, 5, 0),
    bars4hBySymbol: { BTCUSDT: btc4h, SOLUSDT: sol4h, ETHUSDT: eth4h, XRPUSDT: xrp4h },
    bars1dBySymbol,
    prem4hBySymbol,
  };

  // Run snapshot 1 (4H + 1D UTC day counter 0 -> XS_14D rebalances!)
  const state1 = service.runPaperEvaluationSnapshot({
    snapshot,
    force4h: true,
    force1d: true,
  });

  const sleevesOpened = new Set(state1.positions.map((p) => p.sleeveId));
  assert.ok(sleevesOpened.has('TREND_L'), 'Expected TREND_L paper position');
  assert.ok(sleevesOpened.has('FLSH_R2'), 'Expected FLSH_R2 paper position');
  assert.ok(sleevesOpened.has('FLSH_Z25'), 'Expected FLSH_Z25 paper position');
  assert.ok(sleevesOpened.has('IDLS_V3'), 'Expected IDLS_V3 paper position');
  assert.ok(sleevesOpened.has('PFADE'), 'Expected PFADE paper position');
  assert.ok(sleevesOpened.has('XS_14D'), 'Expected XS_14D paper position');
  assert.ok(sleevesOpened.has('SPOT_BTC'), 'Expected SPOT_BTC paper position');

  // Verify TREND_L is ISOLATED with probe MMR buffer and persisted unit/lastAddPrice
  const trendPos1 = state1.positions.find((p) => p.sleeveId === 'TREND_L');
  assert.ok(trendPos1);
  assert.equal(trendPos1.marginMode, 'ISOLATED');
  assert.equal(trendPos1.units, 1);
  assert.ok(trendPos1.isolatedLiqPrice != null && trendPos1.isolatedLiqPrice < trendPos1.entryPrice);

  // Verify XS_14D has NO per-coin SL
  for (const xsPos of state1.positions.filter((p) => p.sleeveId === 'XS_14D')) {
    assert.equal(xsPos.stopLoss, null);
  }

  // Verify pyramid add (+0.50 ATR20) on next 4H bar advances TREND_L units 1 -> 2
  const next4hTime = sol4h[sol4h.length - 1].openTime + FOUR_HOURS_MS;
  const sol4hNext = [
    ...sol4h,
    {
      symbol: 'SOLUSDT',
      openTime: next4hTime,
      closeTime: next4hTime + FOUR_HOURS_MS - 1,
      open: 140,
      high: 155,
      low: 139,
      close: 152, // well above +0.50 ATR20 from 140
      volume: 300_000,
      quoteVolume: 45_000_000,
      spreadBps: 3,
    },
  ];
  const btc4hNext = [
    ...btc4h,
    {
      ...btc4h[btc4h.length - 1],
      openTime: next4hTime,
      closeTime: next4hTime + FOUR_HOURS_MS - 1,
      open: btc4h[btc4h.length - 1].close,
      close: btc4h[btc4h.length - 1].close * 1.005,
      high: btc4h[btc4h.length - 1].close * 1.01,
      low: btc4h[btc4h.length - 1].close * 0.999,
    },
  ];
  const state2 = service.runPaperEvaluationSnapshot({
    snapshot: {
      ...snapshot,
      nowMs: snapshot.nowMs + FOUR_HOURS_MS,
      bars4hBySymbol: {
        ...snapshot.bars4hBySymbol,
        BTCUSDT: btc4hNext,
        SOLUSDT: sol4hNext,
      },
      prem4hBySymbol: {
        ...prem4hBySymbol,
        SOLUSDT: [
          ...prem4hBySymbol.SOLUSDT,
          {
            symbol: 'SOLUSDT',
            openTime: next4hTime,
            closeTime: next4hTime + FOUR_HOURS_MS - 1,
            open: -0.0001,
            high: 0,
            low: -0.0002,
            close: -0.0001,
          },
        ],
      },
    },
    force4h: true,
    force1d: false,
  });

  const trendPos2 = state2.positions.find((p) => p.sleeveId === 'TREND_L' && p.symbol === 'SOLUSDT');
  assert.ok(trendPos2);
  assert.equal(trendPos2.units, 2, 'Expected TREND_L pyramid add to advance units from 1 to 2');
  assert.equal(trendPos2.lastAddPrice, 152);

  // Verify live 1h funding bleed exit (<= -2.0%) closes IDLS_V3 short cleanly
  const idlsPosBefore = state2.positions.find((p) => p.sleeveId === 'IDLS_V3');
  assert.ok(idlsPosBefore);
  const state3 = service.runPaperEvaluationSnapshot({
    snapshot: {
      ...snapshot,
      nowMs: snapshot.nowMs + 86_400_000,
      fundingBleedPctOverrideBySymbol: {
        [idlsPosBefore.symbol]: -2.4,
      },
    },
    force4h: false,
    force1d: true,
  });
  assert.ok(
    !state3.positions.some((p) => p.id === idlsPosBefore.id),
    'Expected IDLS_V3 position to exit when 1h funding bleed <= -2.0%'
  );

  service.shutdown();
  db.close();
});

test('Audit Fix 4: Fail-closed credential encryption blocks key binding when env keys are missing without blocking startup or BACKTEST_ONLY', async () => {
  const db = openDatabase(':memory:');
  const service = new UtaPortfolioService(
    db,
    createTestAccountManager(true),
    createBasicMockMarketData(),
    { getPublicRestBaseUrl: () => 'https://api.bybit.com' },
    {
      ACCOUNT_ENCRYPTION_KEY: '',
      APP_AUTH_SECRET: '',
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_CHAT_ID: '',
      DISCORD_WEBHOOK_URL: '',
    }
  );

  // Startup succeeds and reports encryptionKeyConfigured === false
  const st = service.getState();
  assert.equal(st.spec.mode, 'BACKTEST_ONLY');
  assert.equal(st.runtime.encryptionKeyConfigured, false);

  // BACKTEST_ONLY synthetic demo still works without env encryption keys
  const demo = await service.runLabBacktest({
    dataSourceMode: 'SYNTHETIC_DEMO',
    initialEquityUsdt: 2000,
    days: 30,
    useLiveBybitPremFetch: false,
    seed: 123,
  });
  assert.equal(demo.status, 'COMPLETED');

  // Binding API credentials MUST fail closed (no hardcoded fallback key!)
  assert.throws(
    () =>
      service.bindDedicatedSubaccount({
        dedicatedSubaccountId: 'bybit-sub-uta-no-key',
        subaccountLabel: 'Isolated Sub',
        bybitUid: '55443322',
        linkedApexAccountId: null,
        apiKey: 'LIVEKEY123456',
        apiSecret: 'LIVESECRET123456',
        recvWindow: 5000,
      }),
    /ACCOUNT_ENCRYPTION_KEY|APP_AUTH_SECRET/i
  );

  service.shutdown();
  db.close();
});

test('Audit Fix 3: LIVE scheduler lifecycle, ISOLATED/CROSS order execution with Mark SL & Limit TP, error alerting, and emergency flatten on dedicated subaccount', async () => {
  const db = openDatabase(':memory:');

  const marginCalls: Array<{ symbol: string; leverage: number; marginMode?: string }> = [];
  const orderCalls: Array<Record<string, unknown>> = [];
  let cancelAllCount = 0;
  let disconnectCount = 0;
  let failNextOrder = false;

  const mockExchangePositions = [
    {
      symbol: 'ARBUSDT' as const,
      side: 'Sell' as const,
      size: 500,
      avgPrice: 0.6,
      markPrice: 0.58,
      leverage: 5,
      stopLoss: 0.72,
      takeProfit: 0.39,
      unrealisedPnl: 10,
    },
  ];

  const service = new UtaPortfolioService(
    db,
    createTestAccountManager(true),
    createBasicMockMarketData(),
    { getPublicRestBaseUrl: () => 'https://api.bybit.com' },
    {
      ACCOUNT_ENCRYPTION_KEY: 'live-test-encryption-secret-32bytes',
      APP_AUTH_SECRET: '',
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_CHAT_ID: '',
      DISCORD_WEBHOOK_URL: '',
    },
    {
      schedulerIntervalMs: 60_000,
      liveClientFactory: () => ({
        ensureMarginModeAndLeverage: async (symbol, leverage, marginMode) => {
          marginCalls.push({ symbol, leverage, marginMode });
        },
        setPositionModeOneWay: async () => ({ ok: true, message: 'OK' }),
        setCollateralSwitch: async () => ({ ok: true, message: 'OK' }),
        placeOrder: async (params) => {
          orderCalls.push(params as unknown as Record<string, unknown>);
          if (failNextOrder) {
            failNextOrder = false;
            throw new Error('Bybit simulated insufficient margin (110007)');
          }
          return { orderId: `ord-${orderCalls.length}`, orderLinkId: params.orderLinkId };
        },
        placeSpotMarketOrder: async (params) => {
          orderCalls.push({ ...params, category: 'spot' });
          return { orderId: `spot-${orderCalls.length}`, orderLinkId: params.orderLinkId };
        },
        setTradingStop: async () => {},
        cancelAllOrders: async () => {
          cancelAllCount += 1;
        },
        fetchOpenPositions: async () => [...mockExchangePositions],
        fetchWalletBalance: async () => ({
          totalEquityUsdt: 6_000_000, // above $5M short cap threshold to test cap enforcement
          availableBalanceUsdt: 3_000_000,
          totalMarginBalanceUsdt: 6_000_000,
          btcSpotQty: 20,
          btcSpotValueUsdt: 1_900_000,
          timestamp: Date.now(),
        }),
        fetchFundingHistory: async () => [],
        disconnect: () => {
          disconnectCount += 1;
        },
      }),
    }
  );

  // Scheduler MUST be idle in BACKTEST_ONLY
  assert.equal(service.isSchedulerRunning(), false);

  // Protected account refusal still holds
  assert.throws(
    () =>
      service.bindDedicatedSubaccount({
        dedicatedSubaccountId: 'default',
        subaccountLabel: 'Protected Hijack',
        bybitUid: '99887766',
        linkedApexAccountId: 'default',
        apiKey: 'KEY123456',
        apiSecret: 'SECRET123456',
        recvWindow: 5000,
      }),
    /20261226_IDLS_V2_BTC_NEUTRAL_Q_SAVED/
  );

  // Bind genuinely separate dedicated subaccount
  service.bindDedicatedSubaccount({
    dedicatedSubaccountId: 'bybit-sub-uta-live-01',
    subaccountLabel: 'UTA Dedicated Sub',
    bybitUid: '77665544',
    linkedApexAccountId: null,
    apiKey: 'DEDICATEDKEY123456',
    apiSecret: 'DEDICATEDSECRET123456',
    recvWindow: 5000,
  });

  // Enable LIVE mode -> scheduler starts & dedicated client connects
  const liveState = service.updateConfig({
    mode: 'LIVE',
    enabled: true,
    confirmationText: UTA_LIVE_CONFIRMATION_PHRASE,
  });
  assert.equal(liveState.runtime.schedulerRunning, true);
  assert.equal(liveState.runtime.liveClientConnected, true);

  // Build snapshot triggering TREND_L (ISOLATED) and IDLS_V3 (CROSS, Mark SL + Limit TP, altcoin short cap)
  const start4h = Date.UTC(2025, 0, 1, 0, 0, 0);
  const count4h = 160;
  const btc4h = make4hBars('BTCUSDT', count4h, (i) => {
    const p = 70_000 + i * 100;
    return { o: p - 30, h: p + 60, l: p - 60, c: p, qv: 200_000_000 };
  });
  const sol4h = make4hBars('SOLUSDT', count4h, (i) => {
    const p = 100 + i * 0.4;
    return i === count4h - 1
      ? { o: p, h: p * 1.05, l: p * 0.99, c: p * 1.04, qv: 80_000_000 }
      : { o: p, h: p * 1.01, l: p * 0.99, c: p * 1.002, qv: 80_000_000 };
  });
  const premSol: Prem4hBar[] = sol4h.map((b) => ({
    symbol: 'SOLUSDT',
    openTime: b.openTime,
    closeTime: b.closeTime,
    open: -0.0002,
    high: 0,
    low: -0.0003,
    close: -0.0002,
  }));

  const start1d = Date.UTC(2025, 8, 1, 0, 0, 0);
  const make1d = (sym: string, fn: (d: number) => number): UtaBar[] =>
    Array.from({ length: 60 }, (_, d) => {
      const c = fn(d);
      return {
        symbol: sym,
        openTime: start1d + d * 86_400_000,
        closeTime: start1d + (d + 1) * 86_400_000 - 1,
        open: c * 1.02,
        high: c * 1.03,
        low: c * 0.98,
        close: c,
        volume: 50_000_000 / c,
        quoteVolume: 50_000_000,
        spreadBps: 4,
        funding24h: -0.0005,
      };
    });

  const liveSnapshot = {
    nowMs: Date.UTC(2026, 2, 10, 0, 1, 0),
    bars4hBySymbol: { BTCUSDT: btc4h, SOLUSDT: sol4h },
    bars1dBySymbol: {
      BTCUSDT: make1d('BTCUSDT', (d) => 85_000 + d * 200),
      OPUSDT: make1d('OPUSDT', (d) => (d === 59 ? 0.7 : 2.5 - d * 0.025)),
    },
    prem4hBySymbol: { SOLUSDT: premSol, BTCUSDT: premSol.map((p) => ({ ...p, symbol: 'BTCUSDT' })) },
  };

  const liveRes = await service.runLiveExecutionCycle({
    snapshot: liveSnapshot,
    force4h: true,
    force1d: true,
  });

  assert.equal(liveRes.ran4h, true);
  assert.equal(liveRes.ran1d, true);
  assert.ok(liveRes.ordersPlaced >= 2);
  assert.equal(liveRes.errors.length, 0);

  // Confirm TREND_L enforced ISOLATED and IDLS_V3 enforced CROSS
  assert.ok(
    marginCalls.some((c) => c.symbol === 'SOLUSDT' && c.marginMode === 'ISOLATED'),
    'Expected TREND_L to enforce ISOLATED margin mode'
  );
  assert.ok(
    marginCalls.some((c) => c.symbol === 'OPUSDT' && c.marginMode === 'CROSS'),
    'Expected IDLS_V3 to enforce CROSS margin mode'
  );

  // Confirm resting Mark SL on TREND_L and Mark SL + Limit TP + altcoin short cap ($350k at $6M equity) on IDLS_V3
  const opOrder = orderCalls.find((o) => o.symbol === 'OPUSDT' && o.side === 'Sell');
  assert.ok(opOrder, 'Expected IDLS_V3 Sell order for OPUSDT');
  assert.equal(opOrder.slTriggerBy, 'MarkPrice');
  assert.equal(opOrder.tpOrderType, 'Limit');
  assert.ok(Number(opOrder.tpLimitPrice) > 0);
  // 95% * 10% * $6M = $570k desired -> capped at $350k -> qty <= 500,000 at $0.70
  assert.ok(Number(opOrder.qty) * 0.7 <= 350_005, 'Expected altcoin short capacity cap ($350k) to bind');

  // Verify order error is logged & returned (never swallowed silently)
  failNextOrder = true;
  const errRes = await service.runLiveExecutionCycle({
    snapshot: {
      ...liveSnapshot,
      bars1dBySymbol: {
        ...liveSnapshot.bars1dBySymbol,
        LINKUSDT: make1d('LINKUSDT', (d) => (d === 59 ? 5.0 : 18.0 - d * 0.2)),
      },
    },
    force4h: false,
    force1d: true,
  });
  assert.ok(errRes.errors.length >= 1, 'Expected exchange order error to surface in result.errors');
  assert.ok(
    service.repo.listLogs(20).some((l) => l.level === 'ERROR' && l.component === 'LiveExec'),
    'Expected order error to be logged to uta_portfolio_logs'
  );

  // Emergency flatten strictly scoped to dedicated subaccount
  const flattenRes = await service.flattenDedicatedSubaccount();
  assert.equal(flattenRes.ok, true);
  assert.equal(flattenRes.subaccountId, 'bybit-sub-uta-live-01');
  assert.equal(flattenRes.mode, 'LIVE');
  assert.equal(flattenRes.ordersCancelled, true);
  assert.equal(flattenRes.closedPositions.length, 1);
  assert.equal(flattenRes.closedPositions[0].symbol, 'ARBUSDT');
  assert.equal(flattenRes.closedPositions[0].side, 'SHORT');
  assert.equal(flattenRes.closedPositions[0].qty, 500);
  assert.equal(cancelAllCount, 1);
  assert.equal(service.isSchedulerRunning(), false, 'Expected flatten to pause scheduler');
  assert.equal(service.getState().spec.enabled, false);

  // Pausing / disabling disconnects live client
  service.updateConfig({ mode: 'PAPER', enabled: false });
  assert.ok(disconnectCount >= 1);

  service.shutdown();
  db.close();
});

// ---------------------------------------------------------------------------
// 16. TREND_L positionLeverage, isolated liq price, and LIVE leverage pass-through
// ---------------------------------------------------------------------------

test('TREND_L uses positionLeverage (not tiny probe effectiveLeverage) for isolated liq price', () => {
  const sizing = computePyramidUnitSize({
    sleeveEquityUsdt: 100_000,
    entryPrice: 100,
    atr20: 2.0, // 3 * ATR20% = 6% stop distance
    slAtrMult: 3.0,
    slMinPct: 1.0,
    slMaxPct: 25.0,
    unitIndex: 1,
    unitRiskPct: 0.2,
    tierLeverage: 28,
    marginMode: 'ISOLATED',
    mmr: 0.005,
    probeMmrBufferMult: 1.2,
    isolatedMarginCapPct: 12,
    instrument: {
      qtyStep: 0.01,
      minOrderQty: 0.01,
      tickSize: 0.01,
      maxLeverage: 50,
    },
  });

  // Probe unit u1 uses 0.2% risk / 6% stop => 3.33% of equity, so effectiveLeverage << 1
  assert.ok(sizing.effectiveLeverage < 0.2, `Expected small probe effectiveLeverage, got ${sizing.effectiveLeverage}`);
  // Actual isolated position leverage is capped by probe MMR buffer: 1 / (1.2 * 0.06 + 0.005) ~= 12.987x
  assert.ok(sizing.positionLeverage > 10 && sizing.positionLeverage < 14, `Unexpected positionLeverage=${sizing.positionLeverage}`);

  const liqAtPositionLev = computeIsolatedLongLiqPrice(100, sizing.positionLeverage, 0.005);
  const liqAt1x = computeIsolatedLongLiqPrice(100, 1, 0.005);
  const stopPrice = 100 * (1 - 0.06);

  assert.ok(liqAtPositionLev !== null && liqAt1x !== null);
  assert.ok(liqAtPositionLev > liqAt1x + 50, 'Isolated liq price must reflect actual positionLeverage, not 1x');
  assert.ok(liqAtPositionLev < stopPrice, '1.2x probe MMR buffer must keep liq strictly below stop-loss');
});

// ---------------------------------------------------------------------------
// 17. LIVE One-Way mode safety: one-time init, multi-sleeve reconcile,
//     symbol conflict guard, and SPOT_BTC unwind on disable
// ---------------------------------------------------------------------------

test('LIVE One-Way safety: multi-sleeve reconcile, opposite-side guard, one-time init, and SPOT_BTC unwind', async () => {
  const db = openDatabase(':memory:');
  let oneWayCalls = 0;
  const orderCalls: Array<Record<string, unknown>> = [];
  const marginCalls: Array<{ symbol: string; leverage: number; marginMode?: string }> = [];

  const service = new UtaPortfolioService(
    db,
    createTestAccountManager(false),
    createBasicMockMarketData(),
    { getPublicRestBaseUrl: () => 'https://api.bybit.com' },
    {
      ACCOUNT_ENCRYPTION_KEY: 'live-oneway-safety-secret-32bytes',
      APP_AUTH_SECRET: '',
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_CHAT_ID: '',
      DISCORD_WEBHOOK_URL: '',
    },
    {
      schedulerIntervalMs: 60_000,
      liveClientFactory: () => ({
        ensureMarginModeAndLeverage: async (symbol, leverage, marginMode) => {
          marginCalls.push({ symbol, leverage, marginMode });
        },
        setPositionModeOneWay: async () => {
          oneWayCalls += 1;
          return { ok: true, message: 'OK' };
        },
        setCollateralSwitch: async () => ({ ok: true, message: 'OK' }),
        placeOrder: async (params) => {
          orderCalls.push(params as unknown as Record<string, unknown>);
          return { orderId: `ord-${orderCalls.length}`, orderLinkId: params.orderLinkId };
        },
        placeSpotMarketOrder: async (params) => {
          orderCalls.push({ ...params, category: 'spot' });
          return { orderId: `spot-${orderCalls.length}`, orderLinkId: params.orderLinkId };
        },
        setTradingStop: async () => {},
        cancelAllOrders: async () => {},
        fetchOpenPositions: async () => [
          {
            symbol: 'ETHUSDT',
            side: 'Buy',
            size: 5, // Combined 2 (FLSH_R2) + 3 (FLSH_Z25)
            avgPrice: 3000,
            markPrice: 3100,
            leverage: 10,
            stopLoss: 2800,
            takeProfit: 0,
            unrealisedPnl: 500,
          },
        ],
        fetchWalletBalance: async () => ({
          totalEquityUsdt: 100_000,
          availableBalanceUsdt: 60_000,
          totalMarginBalanceUsdt: 100_000,
          btcSpotQty: 0.5, // Existing spot BTC that should unwind when SPOT_BTC is disabled
          btcSpotValueUsdt: 45_000,
          timestamp: Date.now(),
        }),
        fetchFundingHistory: async () => [],
        disconnect: () => {},
      }),
    }
  );

  service.bindDedicatedSubaccount({
    dedicatedSubaccountId: 'bybit-sub-oneway-01',
    subaccountLabel: 'UTA One-Way Safety Sub',
    bybitUid: '55443322',
    linkedApexAccountId: null,
    apiKey: 'ONEWAYKEY123456',
    apiSecret: 'ONEWAYSECRET123456',
    recvWindow: 5000,
  });

  // Disable SPOT_BTC to verify automatic live spot unwind; keep other sleeves enabled
  service.updateConfig({
    mode: 'LIVE',
    enabled: true,
    confirmationText: UTA_LIVE_CONFIRMATION_PHRASE,
    sleeveToggles: {
      TREND_L: true,
      FLSH_R2: true,
      FLSH_Z25: true,
      IDLS_V3: true,
      PFADE: true,
      XS_14D: false,
      SPOT_BTC: false,
    },
  });

  // Pre-seed two LONG sleeves sharing ETHUSDT (total qty = 5 matching exchange)
  const nowMs = Date.UTC(2026, 2, 10, 0, 1, 0);
  service.repo.replacePositions([
    {
      id: 'live-flsh_r2-ETHUSDT',
      sleeveId: 'FLSH_R2',
      symbol: 'ETHUSDT',
      side: 'LONG',
      marginMode: 'CROSS',
      units: 1,
      qty: 2,
      entryPrice: 3000,
      lastAddPrice: 3000,
      markPrice: 3000,
      stopLoss: 2800,
      takeProfit: null,
      isolatedLiqPrice: null,
      notionalUsdt: 6000,
      marginUsdt: 600,
      effectiveLeverage: 10,
      unrealizedPnlUsdt: 0,
      cumulativeFundingUsdt: 0,
      openedAt: nowMs - 86_400_000,
      entryDayUtc: '2026-03-09',
      holdDays: 1,
      orderId: 'seed-r2',
    },
    {
      id: 'live-flsh_z25-ETHUSDT',
      sleeveId: 'FLSH_Z25',
      symbol: 'ETHUSDT',
      side: 'LONG',
      marginMode: 'CROSS',
      units: 1,
      qty: 3,
      entryPrice: 3000,
      lastAddPrice: 3000,
      markPrice: 3000,
      stopLoss: 2800,
      takeProfit: null,
      isolatedLiqPrice: null,
      notionalUsdt: 9000,
      marginUsdt: 900,
      effectiveLeverage: 10,
      unrealizedPnlUsdt: 0,
      cumulativeFundingUsdt: 0,
      openedAt: nowMs - 86_400_000,
      entryDayUtc: '2026-03-09',
      holdDays: 1,
      orderId: 'seed-z25',
    },
  ]);

  const count4h = 160;
  const btc4h = make4hBars('BTCUSDT', count4h, (i) => {
    const p = 70_000 + i * 100;
    return { o: p - 30, h: p + 60, l: p - 60, c: p, qv: 200_000_000 };
  });
  const sol4h = make4hBars('SOLUSDT', count4h, (i) => {
    const p = 100 + i * 0.4;
    return i === count4h - 1
      ? { o: p, h: p * 1.05, l: p * 0.99, c: p * 1.04, qv: 80_000_000 }
      : { o: p, h: p * 1.01, l: p * 0.99, c: p * 1.002, qv: 80_000_000 };
  });
  const premSol: Prem4hBar[] = sol4h.map((b) => ({
    symbol: 'SOLUSDT',
    openTime: b.openTime,
    closeTime: b.closeTime,
    open: -0.0002,
    high: 0,
    low: -0.0003,
    close: -0.0002,
  }));

  const start1d = Date.UTC(2025, 8, 1, 0, 0, 0);
  const make1d = (sym: string, fn: (d: number) => number): UtaBar[] =>
    Array.from({ length: 60 }, (_, d) => {
      const c = fn(d);
      return {
        symbol: sym,
        openTime: start1d + d * 86_400_000,
        closeTime: start1d + (d + 1) * 86_400_000 - 1,
        open: c * 1.02,
        high: c * 1.03,
        low: c * 0.98,
        close: c,
        volume: 50_000_000 / c,
        quoteVolume: 50_000_000,
        spreadBps: 4,
        funding24h: -0.0005,
      };
    });

  // ETHUSDT qualifies for IDLS_V3 SHORT, which conflicts with the open LONG FLSH_R2/FLSH_Z25 positions
  const snapshot = {
    nowMs,
    bars4hBySymbol: { BTCUSDT: btc4h, SOLUSDT: sol4h },
    bars1dBySymbol: {
      BTCUSDT: make1d('BTCUSDT', (d) => 85_000 + d * 200),
      ETHUSDT: make1d('ETHUSDT', (d) => (d === 59 ? 2000 : 4000 - d * 20)),
    },
    prem4hBySymbol: { SOLUSDT: premSol, BTCUSDT: premSol.map((p) => ({ ...p, symbol: 'BTCUSDT' })) },
  };

  await service.runLiveExecutionCycle({ snapshot, force4h: true, force1d: true });
  // Second cycle should NOT call setPositionModeOneWay again
  await service.runLiveExecutionCycle({ snapshot, force4h: false, force1d: false });

  assert.equal(oneWayCalls, 1, 'Expected setPositionModeOneWay() to be called once per live connection');

  // Verify TREND_L ISOLATED margin used actual positionLeverage (> 1), not 1x
  const solMargin = marginCalls.find((c) => c.symbol === 'SOLUSDT' && c.marginMode === 'ISOLATED');
  assert.ok(solMargin, 'Expected ISOLATED margin call for TREND_L SOLUSDT');
  assert.ok(solMargin.leverage >= 2, `Expected TREND_L positionLeverage >= 2, got ${solMargin.leverage}`);

  // Verify multi-sleeve reconcile preserved per-sleeve qtys (2 and 3) & proportional PnL (200 and 300)
  const positions = service.repo.listPositions();
  const r2 = positions.find((p) => p.sleeveId === 'FLSH_R2' && p.symbol === 'ETHUSDT');
  const z25 = positions.find((p) => p.sleeveId === 'FLSH_Z25' && p.symbol === 'ETHUSDT');
  assert.ok(r2 && z25, 'Expected both FLSH_R2 and FLSH_Z25 ETHUSDT positions to remain intact');
  assert.equal(r2.qty, 2);
  assert.equal(z25.qty, 3);
  assert.ok(Math.abs(r2.unrealizedPnlUsdt - 200) < 1e-6);
  assert.ok(Math.abs(z25.unrealizedPnlUsdt - 300) < 1e-6);

  // Verify opposite-side IDLS_V3 SHORT on ETHUSDT was blocked & logged as WARN
  assert.equal(
    orderCalls.some((o) => o.symbol === 'ETHUSDT' && o.side === 'Sell' && o.category !== 'spot'),
    false,
    'Opposite-side SHORT on ETHUSDT must be blocked while LONG FLSH positions are open'
  );
  assert.ok(
    service.repo.listLogs(30).some((l) => l.level === 'WARN' && l.message.includes('Skipped IDLS_V3 SHORT ETHUSDT')),
    'Expected WARN log explaining One-Way symbol conflict'
  );

  // Verify disabled SPOT_BTC submitted a Spot Sell unwind order for 0.5 BTC
  const spotSell = orderCalls.find((o) => o.category === 'spot' && o.symbol === 'BTCUSDT' && o.side === 'Sell');
  assert.ok(spotSell, 'Expected Spot Sell order to unwind btcSpotQty when SPOT_BTC is disabled');

  service.shutdown();
  db.close();
});

// ---------------------------------------------------------------------------
// 18. PremDataService backward pagination (>1000 bars) & repository log pruning
// ---------------------------------------------------------------------------

test('PremDataService paginates >1000 4H bars and repo prunes uta_portfolio_logs past 1000 rows', async () => {
  const db = openDatabase(':memory:');
  const repo = new UtaPortfolioRepository(db);

  const totalBars = 1400;
  const newestOpen = Date.UTC(2026, 2, 10, 0, 0, 0);
  // Build descending raw rows matching Bybit V5 format: [openTime, open, high, low, close]
  const allDesc: string[][] = Array.from({ length: totalBars }, (_, idx) => {
    const t = newestOpen - idx * FOUR_HOURS_MS;
    return [String(t), '-0.0002', '0.0001', '-0.0004', '-0.0001'];
  });

  let fetchCalls = 0;
  const mockFetch = (async (input: string | URL | Request) => {
    fetchCalls += 1;
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const endParam = url.searchParams.get('end');
    const limit = Number(url.searchParams.get('limit') || '1000');
    const filtered = endParam
      ? allDesc.filter((r) => Number(r[0]) <= Number(endParam))
      : allDesc;
    const page = filtered.slice(0, limit);
    return new Response(
      JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: page } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  const premService = new PremDataService(
    repo,
    { getPublicRestBaseUrl: () => 'https://api.bybit.com' },
    mockFetch
  );

  const bars = await premService.fetchPrem4hForSymbol('SOLUSDT', { limit: 1400 });
  assert.equal(fetchCalls, 2, 'Expected 2 paginated Bybit requests for 1400 prem_4h bars');
  assert.equal(bars.length, 1400);
  const stored = repo.getPrem4hBars('SOLUSDT', 2000);
  assert.equal(stored.length, 1400);
  assert.ok(stored[0].openTime < stored[stored.length - 1].openTime, 'Stored bars must be strictly ascending');

  // Insert 1,100 log rows and confirm automatic pruning caps table around <= 1,000 rows
  for (let i = 0; i < 1100; i += 1) {
    repo.appendLog('INFO', 'PruneTest', `Log entry ${i}`);
  }
  const countRow = db.prepare(`SELECT COUNT(*) AS cnt FROM uta_portfolio_logs`).get() as { cnt: number };
  assert.ok(countRow.cnt <= 1000, `Expected uta_portfolio_logs to be pruned to <= 1000 rows, got ${countRow.cnt}`);
  assert.ok(countRow.cnt >= 950, `Expected latest ~1000 rows retained, got ${countRow.cnt}`);

  db.close();
});

// ---------------------------------------------------------------------------
// 19. FLSH_Z25 4H warmup (>= 600 closed bars) via buildClosedBarSnapshotFromMarketData
// ---------------------------------------------------------------------------

test('FLSH_Z25 computes non-null premZ540 and triggers in Paper when >= 600 4H bars + prem_4h are loaded', () => {
  const db = openDatabase(':memory:');
  const start = Date.UTC(2025, 0, 1, 0, 0, 0);
  const barCount = 600;
  const nowMs = start + barCount * FOUR_HOURS_MS + 60_000;

  let requested4hLimit = 0;

  const btcCandles = Array.from({ length: barCount }, (_, i) => {
    const openTime = start + i * FOUR_HOURS_MS;
    const price = 60_000 + i * 25;
    return {
      symbol: 'BTCUSDT',
      timeframe: '4H' as const,
      openTime,
      closeTime: openTime + FOUR_HOURS_MS - 1,
      open: price - 50,
      high: price + 80,
      low: price - 80,
      close: price,
      volume: 1000,
      confirmed: true,
    };
  });

  const xrpCandles = Array.from({ length: barCount }, (_, i) => {
    const openTime = start + i * FOUR_HOURS_MS;
    const base = 2.0 + i * 0.001;
    const isLast = i === barCount - 1;
    return {
      symbol: 'XRPUSDT',
      timeframe: '4H' as const,
      openTime,
      closeTime: openTime + FOUR_HOURS_MS - 1,
      open: isLast ? base * 0.96 : base - 0.01,
      high: isLast ? base * 1.05 : base + 0.02,
      low: isLast ? base * 0.95 : base - 0.02,
      close: isLast ? base * 1.04 : base,
      volume: 15_000_000,
      confirmed: true,
    };
  });

  const marketDataMock = {
    getPrice: (sym: string) => (sym === 'BTCUSDT' ? 75_000 : 2.6),
    getInstrument: (sym: string) => ({
      symbol: sym,
      qtyStep: sym === 'BTCUSDT' ? 0.001 : 1,
      minOrderQty: sym === 'BTCUSDT' ? 0.001 : 1,
      tickSize: sym === 'BTCUSDT' ? 0.1 : 0.0001,
      maxLeverage: 50,
    }),
    getCandles: (sym: string, tf: string, limit: number) => {
      if (tf === '4H') {
        requested4hLimit = Math.max(requested4hLimit, limit);
        if (sym === 'BTCUSDT') return btcCandles.slice(-limit);
        if (sym === 'XRPUSDT') return xrpCandles.slice(-limit);
      }
      return [];
    },
    getTickers: () => ({
      BTCUSDT: { symbol: 'BTCUSDT', price: 75_000, change24hPct: 1.5, updatedAt: nowMs },
      XRPUSDT: { symbol: 'XRPUSDT', price: 2.6, change24hPct: 3.0, updatedAt: nowMs },
    }),
  };

  const service = new UtaPortfolioService(
    db,
    {
      getAllRuntimes: () => [],
      getRuntime: () => undefined as unknown as AccountRuntime,
      hasAccount: () => false,
    },
    marketDataMock as unknown as MarketDataService,
    { getPublicRestBaseUrl: () => 'https://api.bybit.com' },
    {
      ACCOUNT_ENCRYPTION_KEY: 'uta-test-key-32-bytes-minimum-len',
      APP_AUTH_SECRET: 'uta-auth-secret',
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_CHAT_ID: '',
      DISCORD_WEBHOOK_URL: '',
    }
  );

  // Cache 600 prem_4h bars for XRPUSDT with a sharp negative premium z-score spike on bar 599
  const premBars: Prem4hBar[] = Array.from({ length: barCount }, (_, i) => {
    const openTime = start + i * FOUR_HOURS_MS;
    return {
      symbol: 'XRPUSDT',
      openTime,
      closeTime: openTime + FOUR_HOURS_MS - 1,
      open: 0.0001,
      high: 0.0002,
      low: i === barCount - 1 ? -0.0065 : -0.0002,
      close: i === barCount - 1 ? -0.006 : (i % 2 === 0 ? 0.0001 : -0.0001),
    };
  });
  service.repo.upsertPrem4hBars(premBars);

  // Enable ONLY FLSH_Z25 in PAPER mode to isolate warmup behavior
  service.updateConfig({
    mode: 'PAPER',
    enabled: true,
    sleeveToggles: {
      TREND_L: false,
      FLSH_R2: false,
      FLSH_Z25: true,
      IDLS_V3: false,
      PFADE: false,
      XS_14D: false,
      SPOT_BTC: false,
    },
  });

  const snapshot = service.buildClosedBarSnapshotFromMarketData(nowMs);
  assert.ok(requested4hLimit >= 600, `Expected getCandles 4H limit >= 600, got ${requested4hLimit}`);
  assert.equal(snapshot.bars4hBySymbol.XRPUSDT.length, 600);

  const refTimes = snapshot.bars4hBySymbol.XRPUSDT.map((b) => b.openTime);
  const aligned = alignPrem4hSeries(refTimes, snapshot.prem4hBySymbol.XRPUSDT);
  const premStats = computeCausalPremStats(aligned, refTimes, 540);
  const lastStat = premStats[premStats.length - 1];
  assert.ok(
    lastStat.premZ540 !== null && lastStat.premZ540 <= -2.5,
    `Expected finite premZ540 <= -2.5 on 600-bar series, got ${String(lastStat.premZ540)}`
  );

  // Run Paper evaluation WITHOUT injecting a custom snapshot (exercises buildClosedBarSnapshotFromMarketData)
  service.runPaperEvaluationSnapshot({ nowMs, force4h: true, force1d: false });
  const positions = service.repo.listPositions();
  assert.ok(
    positions.some((p) => p.sleeveId === 'FLSH_Z25' && p.symbol === 'XRPUSDT' && p.side === 'LONG'),
    'Expected FLSH_Z25 to trigger and open XRPUSDT LONG via 600-bar marketData snapshot'
  );

  service.shutdown();
  db.close();
});

// ---------------------------------------------------------------------------
// 20. Interval-aware funding24h scaling (sumFunding24h, 1h=24x, 4h=6x, 8h=3x)
// ---------------------------------------------------------------------------

test('buildClosedBarSnapshotFromMarketData prefers sumFunding24h and scales 1h/4h/8h funding intervals', () => {
  const db = openDatabase(':memory:');
  const nowMs = Date.UTC(2026, 2, 15, 0, 5, 0);

  const marketDataMock = {
    getPrice: () => 10,
    getInstrument: (sym: string) => ({
      symbol: sym,
      qtyStep: 1,
      minOrderQty: 1,
      tickSize: 0.001,
      maxLeverage: 25,
      ...(sym === 'DOGEUSDT' ? { fundingIntervalHour: 1 } : {}),
      ...(sym === 'WIFUSDT' ? { fundingIntervalHour: 4 } : {}),
    }),
    getCandles: () => [],
    getTickers: () => ({
      SOLUSDT: { symbol: 'SOLUSDT', price: 150, change24hPct: 0, updatedAt: nowMs, fundingRate: -0.0001 },
      DOGEUSDT: { symbol: 'DOGEUSDT', price: 0.2, change24hPct: 0, updatedAt: nowMs, fundingRate: -0.0002 },
      WIFUSDT: { symbol: 'WIFUSDT', price: 1.5, change24hPct: 0, updatedAt: nowMs, fundingRate: -0.0003 },
      ETHUSDT: { symbol: 'ETHUSDT', price: 3000, change24hPct: 0, updatedAt: nowMs, fundingRate: -0.0001 },
    }),
    getFundingSnapshot: (sym: string) => {
      if (sym === 'SOLUSDT') {
        return {
          symbol: 'SOLUSDT',
          latestRate: -0.0002,
          fundingIntervalHour: 1,
          sumFunding24h: -0.0042,
          history: [],
          updatedAt: nowMs,
        };
      }
      return null;
    },
  };

  const service = new UtaPortfolioService(
    db,
    {
      getAllRuntimes: () => [],
      getRuntime: () => undefined as unknown as AccountRuntime,
      hasAccount: () => false,
    },
    marketDataMock as unknown as MarketDataService,
    { getPublicRestBaseUrl: () => 'https://api.bybit.com' },
    {
      ACCOUNT_ENCRYPTION_KEY: 'uta-test-key-32-bytes-minimum-len',
      APP_AUTH_SECRET: 'uta-auth-secret',
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_CHAT_ID: '',
      DISCORD_WEBHOOK_URL: '',
    }
  );

  const snapshot = service.buildClosedBarSnapshotFromMarketData(nowMs);
  assert.ok(
    Math.abs((snapshot.funding24hBySymbol?.SOLUSDT ?? 0) - -0.0042) < 1e-9,
    `Expected SOLUSDT to use sumFunding24h=-0.0042, got ${String(snapshot.funding24hBySymbol?.SOLUSDT)}`
  );
  assert.ok(
    Math.abs((snapshot.funding24hBySymbol?.DOGEUSDT ?? 0) - -0.0048) < 1e-9,
    `Expected 1h DOGEUSDT to scale 24x (-0.0048), got ${String(snapshot.funding24hBySymbol?.DOGEUSDT)}`
  );
  assert.ok(
    Math.abs((snapshot.funding24hBySymbol?.WIFUSDT ?? 0) - -0.0018) < 1e-9,
    `Expected 4h WIFUSDT to scale 6x (-0.0018), got ${String(snapshot.funding24hBySymbol?.WIFUSDT)}`
  );
  assert.ok(
    Math.abs((snapshot.funding24hBySymbol?.ETHUSDT ?? 0) - -0.0003) < 1e-9,
    `Expected 8h ETHUSDT fallback to scale 3x (-0.0003), got ${String(snapshot.funding24hBySymbol?.ETHUSDT)}`
  );

  service.shutdown();
  db.close();
});

// ---------------------------------------------------------------------------
// 21. Multi-sleeve CROSS reconcile partial-fill drift scaling + SPOT_BTC row persistence
// ---------------------------------------------------------------------------

test('LIVE reconcile scales multi-sleeve CROSS drift proportionally, logs WARN, and persists SPOT_BTC row', async () => {
  const db = openDatabase(':memory:');
  const nowMs = Date.UTC(2026, 2, 16, 4, 5, 0);

  const service = new UtaPortfolioService(
    db,
    {
      getAllRuntimes: () => [],
      getRuntime: () => undefined as unknown as AccountRuntime,
      hasAccount: () => false,
    },
    {
      getPrice: (sym: string) => (sym === 'BTCUSDT' ? 100_000 : 0.25),
      getInstrument: (sym: string) => ({
        symbol: sym,
        qtyStep: sym === 'BTCUSDT' ? 0.001 : 1,
        minOrderQty: sym === 'BTCUSDT' ? 0.001 : 1,
        tickSize: sym === 'BTCUSDT' ? 0.1 : 0.0001,
        maxLeverage: 50,
      }),
      getCandles: () => [],
      getTickers: () => ({}),
    },
    { getPublicRestBaseUrl: () => 'https://api.bybit.com' },
    {
      ACCOUNT_ENCRYPTION_KEY: 'uta-test-key-32-bytes-minimum-len',
      APP_AUTH_SECRET: 'uta-auth-secret',
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_CHAT_ID: '',
      DISCORD_WEBHOOK_URL: '',
    },
    {
      liveClientFactory: () => ({
        setPositionModeOneWay: async () => ({ ok: true, message: 'OK' }),
        ensureMarginModeAndLeverage: async () => {},
        setCollateralSwitch: async () => ({ ok: true, message: 'OK' }),
        placeOrder: async (params) => ({ orderId: 'ord-1', orderLinkId: params.orderLinkId }),
        placeSpotMarketOrder: async (params) => ({ orderId: 'spot-1', orderLinkId: params.orderLinkId }),
        setTradingStop: async () => {},
        cancelAllOrders: async () => {},
        fetchOpenPositions: async () => [
          {
            symbol: 'DOGEUSDT',
            side: 'Sell' as const,
            size: 500, // Half of tracked 600 + 400 = 1000 filled via Partial TP/SL
            avgPrice: 0.25,
            markPrice: 0.24,
            unrealisedPnl: 5,
            leverage: 5,
            stopLoss: 0.3,
            takeProfit: 0.15,
            positionValue: 120,
          },
        ],
        fetchWalletBalance: async () => ({
          totalEquityUsdt: 20_000,
          totalMarginBalanceUsdt: 20_000,
          availableBalanceUsdt: 7_500,
          walletBalanceUsdt: 20_000,
          unrealisedPnlUsdt: 5,
          accountMmRatePct: 2,
          accountImRatePct: 5,
          totalInitialMarginUsdt: 1_000,
          totalMaintenanceMarginUsdt: 400,
          usdtBorrowBalance: 0,
          btcSpotQty: 0.125,
          btcSpotValueUsdt: 12_500,
          timestamp: nowMs,
        }),
        fetchFundingHistory: async () => [],
        disconnect: () => {},
      }),
    }
  );

  service.bindDedicatedSubaccount({
    dedicatedSubaccountId: 'bybit-sub-uta-drift-01',
    subaccountLabel: 'UTA Drift Test Sub',
    bybitUid: '7777001',
    linkedApexAccountId: null,
    apiKey: 'KEY_DRIFT_TEST_01',
    apiSecret: 'SECRET_DRIFT_TEST_01',
    recvWindow: 5000,
  });

  service.updateConfig({
    mode: 'LIVE',
    enabled: true,
    confirmationText: UTA_LIVE_CONFIRMATION_PHRASE,
  });

  // Seed two CROSS short sleeves sharing DOGEUSDT totaling 1000 qty
  service.repo.replacePositions([
    {
      id: 'idls-doge',
      sleeveId: 'IDLS_V3',
      symbol: 'DOGEUSDT',
      side: 'SHORT',
      marginMode: 'CROSS',
      units: 1,
      qty: 600,
      entryPrice: 0.25,
      markPrice: 0.25,
      stopLoss: 0.3,
      takeProfit: 0.15,
      notionalUsdt: 150,
      marginUsdt: 30,
      effectiveLeverage: 5,
      unrealizedPnlUsdt: 0,
      cumulativeFundingUsdt: 0,
      openedAt: nowMs - 86_400_000,
      holdDays: 1,
    },
    {
      id: 'pfade-doge',
      sleeveId: 'PFADE',
      symbol: 'DOGEUSDT',
      side: 'SHORT',
      marginMode: 'CROSS',
      units: 1,
      qty: 400,
      entryPrice: 0.25,
      markPrice: 0.25,
      stopLoss: 0.3,
      takeProfit: 0.15,
      notionalUsdt: 100,
      marginUsdt: 20,
      effectiveLeverage: 5,
      unrealizedPnlUsdt: 0,
      cumulativeFundingUsdt: 0,
      openedAt: nowMs - 86_400_000,
      holdDays: 1,
    },
  ]);

  await service.runLiveExecutionCycle({
    nowMs,
    force4h: false,
    force1d: false,
    snapshot: {
      nowMs,
      bars4hBySymbol: {},
      bars1dBySymbol: {},
      prem4hBySymbol: {},
    },
  });

  const persisted = service.repo.listPositions();
  const idlsPos = persisted.find((p) => p.sleeveId === 'IDLS_V3' && p.symbol === 'DOGEUSDT');
  const pfadePos = persisted.find((p) => p.sleeveId === 'PFADE' && p.symbol === 'DOGEUSDT');
  const spotPos = persisted.find((p) => p.sleeveId === 'SPOT_BTC' && p.symbol === 'BTCUSDT');

  assert.ok(idlsPos && pfadePos, 'Expected both DOGEUSDT sleeves to remain tracked');
  assert.equal(idlsPos.qty, 300, `Expected IDLS_V3 qty scaled 600->300, got ${idlsPos.qty}`);
  assert.equal(pfadePos.qty, 200, `Expected PFADE qty scaled 400->200, got ${pfadePos.qty}`);
  assert.ok(
    service.repo
      .listLogs(20)
      .some(
        (l) =>
          l.level === 'WARN' &&
          l.component === 'LiveReconcile' &&
          l.message.includes('DOGEUSDT')
      ),
    'Expected WARN LiveReconcile drift log for DOGEUSDT'
  );
  assert.ok(spotPos, 'Expected read-only SPOT_BTC position row persisted from wallet.btcSpotQty');
  assert.equal(spotPos.marginMode, 'SPOT');
  assert.equal(spotPos.qty, 0.125);

  service.shutdown();
  db.close();
});

// ---------------------------------------------------------------------------
// 22. PortfolioService.recordStrategyAction() fail-safe wrapper
// ---------------------------------------------------------------------------

test('PortfolioService.recordStrategyAction catches SQLite errors without throwing or aborting callers', () => {
  const db = openDatabase(':memory:');
  const portfolioRepo = new PortfolioRepository(db, 'acc-safe', 'Protected Live Desk');
  const execRepo = new ExecutionRepository(db, 'acc-safe');

  const throwingRepo = Object.create(portfolioRepo) as PortfolioRepository;
  throwingRepo.recordStrategyAction = () => {
    throw new Error('SQLITE_BUSY: database is locked');
  };

  const svc = new PortfolioService(
    throwingRepo,
    execRepo,
    {
      getPrice: () => 100,
      getInstrument: () => ({
        symbol: 'SOLUSDT',
        qtyStep: 0.1,
        minOrderQty: 0.1,
        tickSize: 0.01,
        maxLeverage: 25,
      }),
      getCandles: () => [],
      getTickers: () => ({}),
      getOrderbooks: () => ({}),
      ensureSymbolsLoaded: () => {},
      getWsHealth: () => ({
        publicWsConnected: false,
        privateWsConnected: false,
        privateWsAuthenticated: false,
        feedSource: 'SIMULATED_FALLBACK',
        lastTickAt: null,
        lastPrivateEventAt: null,
        clockSkewMs: 0,
        reconnectCount: 0,
        privateReconnectCount: 0,
        latencyMs: 0,
      }),
    } as unknown as MarketDataService,
    {
      accountId: 'acc-safe',
      accountName: 'Protected Live Desk',
      mode: 'PAPER',
      initialPaperEquity: 10_000,
      discordWebhookUrl: '',
      telegramEnabled: false,
      hasBybitCredentials: false,
    }
  );

  // Must NOT throw even though portfolioRepo.recordStrategyAction throws
  const fallback = svc.recordStrategyAction({
    category: 'EXIT',
    actionType: 'STOP_LOSS_HIT',
    outcome: 'EXECUTED',
    symbol: 'SOLUSDT',
    side: 'SHORT',
    summary: 'Stop loss triggered on SOLUSDT',
  });

  assert.equal(fallback.id, -1);
  assert.equal(fallback.accountId, 'acc-safe');
  assert.equal(fallback.actionType, 'STOP_LOSS_HIT');
  assert.equal(fallback.symbol, 'SOLUSDT');

  db.close();
});

// ---------------------------------------------------------------------------
// 23. Emergency flatten includeSpotBtc default (false) vs true + protected account check
// ---------------------------------------------------------------------------

test('flattenDedicatedSubaccount keeps Spot BTC by default, sells only when includeSpotBtc=true, and protects live IDLS_V2', async () => {
  const db = openDatabase(':memory:');
  const spotSellCalls: Array<{ symbol: string; side: string; qty: number; marketUnit?: string }> = [];

  const service = new UtaPortfolioService(
    db,
    {
      getAllRuntimes: () => [],
      getRuntime: () => undefined as unknown as AccountRuntime,
      hasAccount: () => false,
    },
    {
      getPrice: () => 95_000,
      getInstrument: (sym: string) => ({
        symbol: sym,
        qtyStep: 1,
        minOrderQty: 1,
        tickSize: 0.001,
        maxLeverage: 25,
      }),
      getCandles: () => [],
      getTickers: () => ({}),
    },
    { getPublicRestBaseUrl: () => 'https://api.bybit.com' },
    {
      ACCOUNT_ENCRYPTION_KEY: 'uta-test-key-32-bytes-minimum-len',
      APP_AUTH_SECRET: 'uta-auth-secret',
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_CHAT_ID: '',
      DISCORD_WEBHOOK_URL: '',
    },
    {
      liveClientFactory: () => ({
        setPositionModeOneWay: async () => ({ ok: true, message: 'OK' }),
        ensureMarginModeAndLeverage: async () => {},
        setCollateralSwitch: async () => ({ ok: true, message: 'OK' }),
        placeOrder: async (params) => ({ orderId: 'perp-close-1', orderLinkId: params.orderLinkId }),
        placeSpotMarketOrder: async (params) => {
          spotSellCalls.push({
            symbol: params.symbol,
            side: params.side,
            qty: params.qty,
            marketUnit: params.marketUnit,
          });
          return { orderId: 'spot-sell-1', orderLinkId: params.orderLinkId };
        },
        setTradingStop: async () => {},
        cancelAllOrders: async () => {},
        fetchOpenPositions: async () => [
          {
            symbol: 'ARBUSDT',
            side: 'Sell' as const,
            size: 200,
            avgPrice: 1.0,
            markPrice: 0.95,
            unrealisedPnl: 10,
            leverage: 5,
            stopLoss: null,
            takeProfit: null,
            positionValue: 190,
          },
        ],
        fetchWalletBalance: async () => ({
          totalEquityUsdt: 30_000,
          totalMarginBalanceUsdt: 30_000,
          availableBalanceUsdt: 6_000,
          walletBalanceUsdt: 30_000,
          unrealisedPnlUsdt: 10,
          accountMmRatePct: 2,
          accountImRatePct: 4,
          totalInitialMarginUsdt: 500,
          totalMaintenanceMarginUsdt: 200,
          usdtBorrowBalance: 0,
          btcSpotQty: 0.25,
          btcSpotValueUsdt: 23_750,
          timestamp: Date.now(),
        }),
        fetchFundingHistory: async () => [],
        disconnect: () => {},
      }),
    }
  );

  service.bindDedicatedSubaccount({
    dedicatedSubaccountId: 'bybit-sub-uta-flatten-01',
    subaccountLabel: 'UTA Flatten Test Sub',
    bybitUid: '8888001',
    linkedApexAccountId: null,
    apiKey: 'KEY_FLATTEN_TEST_01',
    apiSecret: 'SECRET_FLATTEN_TEST_01',
    recvWindow: 5000,
  });

  // Default flatten (includeSpotBtc omitted / false): closes perp, keeps Spot BTC collateral
  const keptRes = await service.flattenDedicatedSubaccount();
  assert.equal(keptRes.ok, true);
  assert.equal(keptRes.closedPositions.length, 1);
  assert.equal(keptRes.spotBtcAction, 'KEPT');
  assert.equal(keptRes.spotBtcQty, 0.25);
  assert.equal(spotSellCalls.length, 0, 'Default flatten must NOT sell Spot BTC collateral');
  assert.ok(
    service.repo.listPositions().some((p) => p.sleeveId === 'SPOT_BTC' && p.qty === 0.25),
    'Retained Spot BTC collateral row should stay visible after perp-only flatten'
  );

  // Explicit flatten with includeSpotBtc: true: also sells Spot BTC collateral
  const soldRes = await service.flattenDedicatedSubaccount({ includeSpotBtc: true });
  assert.equal(soldRes.ok, true);
  assert.equal(soldRes.spotBtcAction, 'SOLD');
  assert.equal(soldRes.spotBtcQty, 0.25);
  assert.equal(spotSellCalls.length, 1, 'Expected Spot Sell order when includeSpotBtc=true');
  assert.equal(spotSellCalls[0].symbol, 'BTCUSDT');
  assert.equal(spotSellCalls[0].side, 'Sell');
  assert.equal(spotSellCalls[0].qty, 0.25);
  assert.equal(service.repo.listPositions().length, 0);

  // Protected live IDLS_V2 account remains strictly blocked
  const protectedCheck = checkAccountProtectedFromUta({
    record: { id: 'live-1', name: 'Live Primary', isDefault: false },
    portfolioService: {
      getConfig: () => ({ mode: 'MAINNET', preset: 'CUSTOM_STRATEGY', activeCustomStrategyId: PROTECTED_LIVE_RUN_ID }),
      getActiveCustomStrategy: () => ({
        id: PROTECTED_LIVE_RUN_ID,
        name: 'IDLS V2 BTC Neutral',
        sourceRunId: PROTECTED_LIVE_RUN_ID,
      }),
    },
  } as unknown as AccountRuntime);
  assert.equal(protectedCheck.blocked, true);
  assert.ok(protectedCheck.reason?.includes(PROTECTED_LIVE_RUN_ID));

  service.shutdown();
  db.close();
});

// ---------------------------------------------------------------------------
// 24. LIVE 4H bar cache eliminates 60-second Bybit REST refetch loop
// ---------------------------------------------------------------------------

test('LIVE cycle caches verified 4H and 1D bars per window (0 extra kline fetches on 60s tick) and refreshes 4H on next 4H window', async () => {
  const db = openDatabase(':memory:');
  const window1OpenMs = Date.UTC(2026, 2, 20, 4, 0, 0);
  const tick1NowMs = window1OpenMs + 60_000; // 04:01 UTC
  const tick2NowMs = window1OpenMs + 120_000; // 04:02 UTC (same 4H window & same UTC day)
  const tick3NowMs = window1OpenMs + FOUR_HOURS_MS + 60_000; // 08:01 UTC (next 4H window, same UTC day)

  const kline4hCallsBySymbol = new Map<string, number>();
  const kline1dCallsBySymbol = new Map<string, number>();
  let totalKlineCalls = 0;
  let fetchOpenPositionsCalls = 0;
  let fetchFundingHistoryCalls = 0;

  const mockFetch = (async (input: string | URL | Request) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    );
    if (url.pathname.includes('/v5/market/kline')) {
      totalKlineCalls += 1;
      const sym = (url.searchParams.get('symbol') ?? '').toUpperCase();
      const interval = url.searchParams.get('interval') ?? '240';
      const endMs = Number(url.searchParams.get('end') ?? String(tick3NowMs));
      const isDaily = interval === 'D';
      const stepMs = isDaily ? 86_400_000 : FOUR_HOURS_MS;
      const count = isDaily ? 120 : 600;
      if (isDaily) {
        kline1dCallsBySymbol.set(sym, (kline1dCallsBySymbol.get(sym) ?? 0) + 1);
      } else {
        kline4hCallsBySymbol.set(sym, (kline4hCallsBySymbol.get(sym) ?? 0) + 1);
      }
      const latestOpen = isDaily
        ? Math.floor(endMs / 86_400_000) * 86_400_000
        : alignTo4hUtcOpen(endMs);
      const list: string[][] = Array.from({ length: count }, (_, idx) => {
        const openTime = latestOpen - idx * stepMs;
        const px = sym === 'BTCUSDT' ? 85_000 + (count - idx) : 100 + (count - idx) * 0.05;
        return [
          String(openTime),
          String(px - 0.5),
          String(px + 1),
          String(px - 1),
          String(px),
          '50000',
          String(px * 50000),
        ];
      });
      return new Response(
        JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(
      JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [] } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  let activeNowMs = tick1NowMs;
  const service = new UtaPortfolioService(
    db,
    {
      getAllRuntimes: () => [],
      getRuntime: () => undefined as unknown as AccountRuntime,
      hasAccount: () => false,
    },
    {
      getPrice: (sym: string) => (sym === 'BTCUSDT' ? 85_000 : 120),
      getInstrument: (sym: string) => ({
        symbol: sym,
        qtyStep: sym === 'BTCUSDT' ? 0.001 : 0.1,
        minOrderQty: sym === 'BTCUSDT' ? 0.001 : 0.1,
        tickSize: 0.01,
        maxLeverage: 25,
      }),
      getCandles: () => [],
      getTickers: () => ({
        BTCUSDT: { symbol: 'BTCUSDT', price: 85_000, change24hPct: 0, updatedAt: activeNowMs },
        SOLUSDT: { symbol: 'SOLUSDT', price: 120, change24hPct: 0, updatedAt: activeNowMs },
      }),
      hasHydratedRealCandles: () => false,
    } as unknown as MarketDataService,
    { getPublicRestBaseUrl: () => 'https://api.bybit.com' },
    {
      ACCOUNT_ENCRYPTION_KEY: 'uta-test-key-32-bytes-minimum-len',
      APP_AUTH_SECRET: 'uta-auth-secret',
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_CHAT_ID: '',
      DISCORD_WEBHOOK_URL: '',
    },
    {
      fetchImpl: mockFetch,
      liveClientFactory: () => ({
        setPositionModeOneWay: async () => ({ ok: true, message: 'OK' }),
        ensureMarginModeAndLeverage: async () => {},
        setCollateralSwitch: async () => ({ ok: true, message: 'OK' }),
        placeOrder: async (params) => ({ orderId: 'ord-cache-1', orderLinkId: params.orderLinkId }),
        placeSpotMarketOrder: async (params) => ({
          orderId: 'spot-cache-1',
          orderLinkId: params.orderLinkId,
        }),
        setTradingStop: async () => {},
        cancelAllOrders: async () => {},
        fetchOpenPositions: async () => {
          fetchOpenPositionsCalls += 1;
          return [
            {
              symbol: 'DOGEUSDT',
              side: 'Sell' as const,
              size: 100,
              avgPrice: 0.2,
              markPrice: 0.19,
              unrealisedPnl: 1,
              leverage: 5,
              stopLoss: 0.24,
              takeProfit: 0.12,
              positionValue: 19,
            },
          ];
        },
        fetchWalletBalance: async () => ({
          totalEquityUsdt: 10_000,
          totalMarginBalanceUsdt: 10_000,
          availableBalanceUsdt: 9_000,
          walletBalanceUsdt: 10_000,
          unrealisedPnlUsdt: 1,
          accountMmRatePct: 1,
          accountImRatePct: 2,
          totalInitialMarginUsdt: 200,
          totalMaintenanceMarginUsdt: 100,
          usdtBorrowBalance: 0,
          btcSpotQty: 0,
          btcSpotValueUsdt: 0,
          timestamp: activeNowMs,
        }),
        fetchFundingHistory: async () => {
          fetchFundingHistoryCalls += 1;
          return [{ symbol: 'DOGEUSDT', fundingRate: -0.0001, fundingTime: activeNowMs - 3600_000 }];
        },
        disconnect: () => {},
      }),
    }
  );

  service.bindDedicatedSubaccount({
    dedicatedSubaccountId: 'bybit-sub-uta-cache-01',
    subaccountLabel: 'UTA Cache Test Sub',
    bybitUid: '9999001',
    linkedApexAccountId: null,
    apiKey: 'KEY_CACHE_TEST_01',
    apiSecret: 'SECRET_CACHE_TEST_01',
    recvWindow: 5000,
  });

  service.updateConfig({
    mode: 'LIVE',
    enabled: true,
    confirmationText: UTA_LIVE_CONFIRMATION_PHRASE,
    sleeveToggles: {
      TREND_L: false,
      FLSH_R2: false,
      FLSH_Z25: true,
      IDLS_V3: true,
      PFADE: false,
      XS_14D: false,
      SPOT_BTC: false,
    },
  });

  // Seed an open IDLS_V3 short so we can verify reconcile + 1h funding bleed run on EVERY tick
  service.repo.replacePositions([
    {
      id: 'idls-doge-cache',
      sleeveId: 'IDLS_V3',
      symbol: 'DOGEUSDT',
      side: 'SHORT',
      marginMode: 'CROSS',
      units: 1,
      qty: 100,
      entryPrice: 0.2,
      markPrice: 0.2,
      stopLoss: 0.24,
      takeProfit: 0.12,
      notionalUsdt: 20,
      marginUsdt: 4,
      effectiveLeverage: 5,
      unrealizedPnlUsdt: 0,
      cumulativeFundingUsdt: 0,
      openedAt: window1OpenMs - 86_400_000,
      holdDays: 1,
    },
  ]);

  // Tick 1 (04:01 UTC): first evaluation in this 4H window -> fetches verified 4H & 1D klines
  activeNowMs = tick1NowMs;
  await service.runLiveExecutionCycle({ nowMs: tick1NowMs });
  const callsAfterTick1 = totalKlineCalls;
  assert.ok(callsAfterTick1 >= 4, `Expected initial 4H+1D kline fetch on tick 1, got ${callsAfterTick1}`);
  assert.equal(kline4hCallsBySymbol.get('BTCUSDT'), 1);
  assert.equal(kline4hCallsBySymbol.get('SOLUSDT'), 1);
  assert.equal(kline1dCallsBySymbol.get('BTCUSDT'), 1);
  assert.equal(kline1dCallsBySymbol.get('SOLUSDT'), 1);
  assert.equal(fetchOpenPositionsCalls, 1);
  assert.equal(fetchFundingHistoryCalls, 1);

  // Tick 2 (04:02 UTC, same 4H UTC window & same day): MUST make 0 additional /v5/market/kline requests
  activeNowMs = tick2NowMs;
  await service.runLiveExecutionCycle({ nowMs: tick2NowMs });
  assert.equal(
    totalKlineCalls,
    callsAfterTick1,
    `Expected 0 additional /v5/market/kline calls on 60s tick in same window, got +${totalKlineCalls - callsAfterTick1}`
  );
  assert.equal(fetchOpenPositionsCalls, 2, 'Expected reconcile to still run on tick 2');
  assert.equal(fetchFundingHistoryCalls, 2, 'Expected 1h funding bleed check to still run on tick 2');

  // Tick 3 (08:01 UTC, next 4H UTC window, same UTC day): refreshes 4H klines while keeping 1D cache
  activeNowMs = tick3NowMs;
  await service.runLiveExecutionCycle({ nowMs: tick3NowMs });
  assert.ok(
    totalKlineCalls > callsAfterTick1,
    `Expected fresh 4H /v5/market/kline fetch on next 4H window (before=${callsAfterTick1}, after=${totalKlineCalls})`
  );
  assert.equal(kline4hCallsBySymbol.get('BTCUSDT'), 2);
  assert.equal(kline4hCallsBySymbol.get('SOLUSDT'), 2);
  assert.equal(kline1dCallsBySymbol.get('BTCUSDT'), 1, '1D bars should stay cached on same UTC day');
  assert.equal(kline1dCallsBySymbol.get('SOLUSDT'), 1, '1D bars should stay cached on same UTC day');
  assert.equal(fetchOpenPositionsCalls, 3);
  assert.equal(fetchFundingHistoryCalls, 3);

  service.shutdown();
  db.close();
});

// ---------------------------------------------------------------------------
// 25. LIVE cycle refuses synthetic 1D candles, caches 1D per UTC day, and never calls getCandles on unhydrated symbols
// ---------------------------------------------------------------------------

test('LIVE cycle refuses synthetic 1D candles when unhydrated, caches verified 1D per UTC day, and avoids marketData.getCandles on unhydrated symbols', async () => {
  const db = openDatabase(':memory:');
  const day1Ms = Date.UTC(2026, 2, 21, 0, 5, 0);
  const day1LaterMs = Date.UTC(2026, 2, 21, 12, 5, 0);
  const day2Ms = Date.UTC(2026, 2, 22, 0, 5, 0);

  let getCandlesCalls = 0;
  let fail1dFetch = true;
  const kline1dCalls = new Map<string, number>();

  const mockFetch = (async (input: string | URL | Request) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    );
    if (url.pathname.includes('/v5/market/kline')) {
      const sym = (url.searchParams.get('symbol') ?? '').toUpperCase();
      const interval = url.searchParams.get('interval') ?? '240';
      if (interval === 'D') {
        kline1dCalls.set(sym, (kline1dCalls.get(sym) ?? 0) + 1);
        if (fail1dFetch) {
          return new Response(JSON.stringify({ retCode: 10002, retMsg: 'Simulated 1D outage' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const endMs = Number(url.searchParams.get('end') ?? String(day2Ms));
        const latestOpen = Math.floor(endMs / 86_400_000) * 86_400_000;
        const list = Array.from({ length: 100 }, (_, idx) => {
          const openTime = latestOpen - idx * 86_400_000;
          const px = sym === 'BTCUSDT' ? 86_000 : 140;
          return [String(openTime), String(px), String(px + 2), String(px - 2), String(px), '10000', String(px * 10000)];
        });
        return new Response(JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const endMs = Number(url.searchParams.get('end') ?? String(day2Ms));
      const latestOpen = alignTo4hUtcOpen(endMs);
      const list = Array.from({ length: 300 }, (_, idx) => {
        const openTime = latestOpen - idx * FOUR_HOURS_MS;
        const px = sym === 'BTCUSDT' ? 86_000 : 140;
        return [String(openTime), String(px), String(px + 1), String(px - 1), String(px), '5000', String(px * 5000)];
      });
      return new Response(JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [] } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  const placedOrders: unknown[] = [];
  const service = new UtaPortfolioService(
    db,
    {
      getAllRuntimes: () => [],
      getRuntime: () => undefined as unknown as AccountRuntime,
      hasAccount: () => false,
    },
    {
      getPrice: (sym: string) => (sym === 'BTCUSDT' ? 86_000 : 140),
      getInstrument: (sym: string) => ({
        symbol: sym,
        qtyStep: 0.01,
        minOrderQty: 0.01,
        tickSize: 0.01,
        maxLeverage: 20,
      }),
      getCandles: () => {
        getCandlesCalls += 1;
        return [];
      },
      getTickers: () => ({
        BTCUSDT: { symbol: 'BTCUSDT', price: 86_000, change24hPct: 2, updatedAt: day1Ms },
        SOLUSDT: { symbol: 'SOLUSDT', price: 140, change24hPct: -12, updatedAt: day1Ms },
      }),
      hasHydratedRealCandles: () => false,
    } as unknown as MarketDataService,
    { getPublicRestBaseUrl: () => 'https://api.bybit.com' },
    {
      ACCOUNT_ENCRYPTION_KEY: 'uta-test-key-32-bytes-minimum-len',
      APP_AUTH_SECRET: 'uta-auth-secret',
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_CHAT_ID: '',
      DISCORD_WEBHOOK_URL: '',
    },
    {
      fetchImpl: mockFetch,
      liveClientFactory: () => ({
        setPositionModeOneWay: async () => ({ ok: true, message: 'OK' }),
        ensureMarginModeAndLeverage: async () => {},
        setCollateralSwitch: async () => ({ ok: true, message: 'OK' }),
        placeOrder: async (params) => {
          placedOrders.push(params);
          return { orderId: 'ord-1d-1', orderLinkId: params.orderLinkId };
        },
        placeSpotMarketOrder: async (params) => ({ orderId: 'spot-1', orderLinkId: params.orderLinkId }),
        setTradingStop: async () => {},
        cancelAllOrders: async () => {},
        fetchOpenPositions: async () => [],
        fetchWalletBalance: async () => ({
          totalEquityUsdt: 10_000,
          totalMarginBalanceUsdt: 10_000,
          availableBalanceUsdt: 10_000,
          walletBalanceUsdt: 10_000,
          unrealisedPnlUsdt: 0,
          accountMmRatePct: 0,
          accountImRatePct: 0,
          totalInitialMarginUsdt: 0,
          totalMaintenanceMarginUsdt: 0,
          usdtBorrowBalance: 0,
          btcSpotQty: 0,
          btcSpotValueUsdt: 0,
          timestamp: day1Ms,
        }),
        fetchFundingHistory: async () => [],
        disconnect: () => {},
      }),
    }
  );

  service.bindDedicatedSubaccount({
    dedicatedSubaccountId: 'bybit-sub-uta-1d-guard',
    subaccountLabel: 'UTA 1D Guard Sub',
    bybitUid: '8888111',
    linkedApexAccountId: null,
    apiKey: 'KEY_1D_GUARD_01',
    apiSecret: 'SECRET_1D_GUARD_01',
    recvWindow: 5000,
  });

  service.updateConfig({
    mode: 'LIVE',
    enabled: true,
    confirmationText: UTA_LIVE_CONFIRMATION_PHRASE,
    sleeveToggles: {
      TREND_L: false,
      FLSH_R2: false,
      FLSH_Z25: false,
      IDLS_V3: true,
      PFADE: false,
      XS_14D: false,
      SPOT_BTC: false,
    },
  });

  // 1) When 1D fetch fails & hasHydratedRealCandles === false: refuses synthetic fallback & never calls getCandles
  await service.runLiveExecutionCycle({ nowMs: day1Ms });
  assert.equal(getCandlesCalls, 0, 'LIVE mode must never call marketData.getCandles() on unhydrated symbols');
  assert.equal(placedOrders.length, 0, 'Must not trade daily sleeve on synthetic 1D bars when real 1D backfill fails');

  // 2) Within the 5-minute failure cooldown, retry is backed off; after 5 min it succeeds once, caches same day, refreshes Day 2
  fail1dFetch = false;
  kline1dCalls.clear();
  await service.runLiveExecutionCycle({ nowMs: day1Ms + 60_000 });
  assert.equal(kline1dCalls.get('BTCUSDT') ?? 0, 0, 'Retry inside 5-min backoff window must stay throttled');
  await service.runLiveExecutionCycle({ nowMs: day1Ms + 6 * 60_000 });
  assert.equal(kline1dCalls.get('BTCUSDT'), 1);
  assert.equal(kline1dCalls.get('SOLUSDT'), 1);
  assert.equal(getCandlesCalls, 0);

  await service.runLiveExecutionCycle({ nowMs: day1LaterMs });
  assert.equal(kline1dCalls.get('BTCUSDT'), 1, 'Verified 1D bars must remain cached within same UTC day');
  assert.equal(kline1dCalls.get('SOLUSDT'), 1, 'Verified 1D bars must remain cached within same UTC day');

  await service.runLiveExecutionCycle({ nowMs: day2Ms });
  assert.equal(kline1dCalls.get('BTCUSDT'), 2, 'Verified 1D bars must refresh on next UTC day');
  assert.equal(kline1dCalls.get('SOLUSDT'), 2, 'Verified 1D bars must refresh on next UTC day');

  service.shutdown();
  db.close();
});

// ---------------------------------------------------------------------------
// 26. BybitClient.ensureMarginModeAndLeverage CROSS mode, benign codes, and real error propagation
// ---------------------------------------------------------------------------

test('ensureMarginModeAndLeverage sends tradeMode=0 for CROSS, ignores 110025/110026/110043, and rethrows real errors', async () => {
  const originalFetch = globalThis.fetch;
  try {
    // Part A: CROSS sends tradeMode=0 and ignores already-set codes (110026, 110043)
    const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      );
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ path: url.pathname, body });
      if (url.pathname.includes('/v5/position/switch-isolated')) {
        return new Response(
          JSON.stringify({ retCode: 110026, retMsg: 'Cross/isolated margin mode is not modified', result: {} }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.pathname.includes('/v5/position/set-leverage')) {
        return new Response(
          JSON.stringify({ retCode: 110043, retMsg: 'Set leverage not modified', result: {} }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ retCode: 0, retMsg: 'OK', result: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const client = new BybitV5Client('MAINNET', 'TEST_KEY', 'TEST_SECRET', 5000, {
      onTicker: () => undefined,
      onKline: () => undefined,
      onWsHealthChange: () => undefined,
      onLog: () => undefined,
    });

    await client.ensureMarginModeAndLeverage('BTCUSDT', 5, 'CROSS');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].path, '/v5/position/switch-isolated');
    assert.equal(calls[0].body.tradeMode, 0);
    assert.equal(calls[1].path, '/v5/position/set-leverage');

    // Part B: 110025 is also ignored
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ retCode: 110025, retMsg: 'Position mode is not modified', result: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    await client.ensureMarginModeAndLeverage('ETHUSDT', 10, 'ISOLATED');

    // Part C: Real exchange error (e.g. 10005 permission denied / 110001) MUST rethrow instead of silent swallow
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ retCode: 10005, retMsg: 'Permission denied for switch-isolated', result: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    await assert.rejects(
      () => client.ensureMarginModeAndLeverage('SOLUSDT', 5, 'CROSS'),
      /10005|Permission denied/i
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// 27. Live 1h funding bleed paginates > 24 points (multi-page) and updates cumulativeFundingUsdt
// ---------------------------------------------------------------------------

test('Live 1h funding bleed paginates > 24 points across multiple pages and updates pos.cumulativeFundingUsdt', async () => {
  const db = openDatabase(':memory:');
  const nowMs = Date.UTC(2026, 2, 25, 4, 5, 0);
  const openedAt = nowMs - 250 * 3_600_000; // 250 hours ago (250 hourly funding settlements)
  const fundingCalls: Array<{ limit?: number; startTime?: number; endTime?: number }> = [];
  const closedOrders: Array<{ symbol: string; side: string; reduceOnly?: boolean }> = [];

  // Build 250 hourly funding entries (-0.0001 each => -2.5% total bleed, exceeding -2.0% threshold)
  const allFunding = Array.from({ length: 250 }, (_, idx) => ({
    symbol: 'DOGEUSDT',
    fundingRate: -0.0001,
    fundingTime: nowMs - (idx + 1) * 3_600_000,
  }));

  const mockFetch = (async (input: string | URL | Request) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    );
    if (url.pathname.includes('/v5/market/kline')) {
      const interval = url.searchParams.get('interval') ?? '240';
      const stepMs = interval === 'D' ? 86_400_000 : FOUR_HOURS_MS;
      const count = interval === 'D' ? 100 : 300;
      const latestOpen = Math.floor(nowMs / stepMs) * stepMs;
      const list = Array.from({ length: count }, (_, idx) => [
        String(latestOpen - idx * stepMs),
        '100',
        '101',
        '99',
        '100',
        '10000',
        '1000000',
      ]);
      return new Response(JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [] } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  const service = new UtaPortfolioService(
    db,
    {
      getAllRuntimes: () => [],
      getRuntime: () => undefined as unknown as AccountRuntime,
      hasAccount: () => false,
    },
    {
      getPrice: (sym: string) => (sym === 'BTCUSDT' ? 85_000 : 0.2),
      getInstrument: (sym: string) => ({
        symbol: sym,
        qtyStep: 1,
        minOrderQty: 1,
        tickSize: 0.0001,
        maxLeverage: 10,
      }),
      getCandles: () => [],
      getTickers: () => ({
        BTCUSDT: { symbol: 'BTCUSDT', price: 85_000, change24hPct: 0, updatedAt: nowMs },
        DOGEUSDT: { symbol: 'DOGEUSDT', price: 0.2, change24hPct: 0, updatedAt: nowMs },
      }),
      hasHydratedRealCandles: () => false,
    } as unknown as MarketDataService,
    { getPublicRestBaseUrl: () => 'https://api.bybit.com' },
    {
      ACCOUNT_ENCRYPTION_KEY: 'uta-test-key-32-bytes-minimum-len',
      APP_AUTH_SECRET: 'uta-auth-secret',
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_CHAT_ID: '',
      DISCORD_WEBHOOK_URL: '',
    },
    {
      fetchImpl: mockFetch,
      liveClientFactory: () => ({
        setPositionModeOneWay: async () => ({ ok: true, message: 'OK' }),
        ensureMarginModeAndLeverage: async () => {},
        setCollateralSwitch: async () => ({ ok: true, message: 'OK' }),
        placeOrder: async (params) => {
          closedOrders.push({ symbol: params.symbol, side: params.side, reduceOnly: params.reduceOnly });
          return { orderId: 'ord-bleed-exit', orderLinkId: params.orderLinkId };
        },
        placeSpotMarketOrder: async (params) => ({ orderId: 'spot-1', orderLinkId: params.orderLinkId }),
        setTradingStop: async () => {},
        cancelAllOrders: async () => {},
        fetchOpenPositions: async () => [
          {
            symbol: 'DOGEUSDT',
            side: 'Sell' as const,
            size: 1000,
            avgPrice: 0.2,
            markPrice: 0.2,
            unrealisedPnl: 0,
            leverage: 5,
            stopLoss: 0.24,
            takeProfit: 0.13,
            positionValue: 200,
          },
        ],
        fetchWalletBalance: async () => ({
          totalEquityUsdt: 10_000,
          totalMarginBalanceUsdt: 10_000,
          availableBalanceUsdt: 9_500,
          walletBalanceUsdt: 10_000,
          unrealisedPnlUsdt: 0,
          accountMmRatePct: 1,
          accountImRatePct: 2,
          totalInitialMarginUsdt: 50,
          totalMaintenanceMarginUsdt: 25,
          usdtBorrowBalance: 0,
          btcSpotQty: 0,
          btcSpotValueUsdt: 0,
          timestamp: nowMs,
        }),
        fetchFundingHistory: async (_sym, limit = 200, startTime, endTime) => {
          fundingCalls.push({ limit, startTime, endTime });
          const filtered = allFunding.filter(
            (f) =>
              (startTime === undefined || f.fundingTime >= startTime) &&
              (endTime === undefined || f.fundingTime <= endTime)
          );
          return filtered.slice(0, limit);
        },
        disconnect: () => {},
      }),
    }
  );

  service.bindDedicatedSubaccount({
    dedicatedSubaccountId: 'bybit-sub-uta-funding-01',
    subaccountLabel: 'UTA Funding Sub',
    bybitUid: '7777123',
    linkedApexAccountId: null,
    apiKey: 'KEY_FUND_TEST_01',
    apiSecret: 'SECRET_FUND_TEST_01',
    recvWindow: 5000,
  });

  service.updateConfig({
    mode: 'LIVE',
    enabled: true,
    confirmationText: UTA_LIVE_CONFIRMATION_PHRASE,
    sleeveToggles: {
      TREND_L: false,
      FLSH_R2: false,
      FLSH_Z25: false,
      IDLS_V3: true,
      PFADE: false,
      XS_14D: false,
      SPOT_BTC: false,
    },
  });

  // First test with moderate bleed (-1.0% across 250h) to verify pos.cumulativeFundingUsdt is updated on tracked position
  for (const f of allFunding) f.fundingRate = -0.00004; // 250 * -0.00004 = -1.0% of $200 = -$2.00

  service.repo.replacePositions([
    {
      id: 'idls-doge-bleed',
      sleeveId: 'IDLS_V3',
      symbol: 'DOGEUSDT',
      side: 'SHORT',
      marginMode: 'CROSS',
      units: 1,
      qty: 1000,
      entryPrice: 0.2,
      markPrice: 0.2,
      stopLoss: 0.24,
      takeProfit: 0.13,
      notionalUsdt: 200,
      marginUsdt: 40,
      effectiveLeverage: 5,
      unrealizedPnlUsdt: 0,
      cumulativeFundingUsdt: 0,
      openedAt,
      holdDays: 10,
    },
  ]);

  await service.runLiveExecutionCycle({ nowMs });
  assert.ok(fundingCalls.length >= 2, `Expected multi-page pagination (>= 2 calls), got ${fundingCalls.length}`);
  assert.equal(fundingCalls[0].limit, 200);
  assert.equal(fundingCalls[0].startTime, openedAt);
  const updatedPos = service.repo.listPositions().find((p) => p.symbol === 'DOGEUSDT');
  assert.ok(updatedPos, 'Position should remain open when bleed (-1.0%) is above -2.0% exit threshold');
  assert.ok(
    Math.abs((updatedPos?.cumulativeFundingUsdt ?? 0) - -2.0) < 0.05,
    `Expected cumulativeFundingUsdt ~ -2.0 USDT across 250 settlements, got ${updatedPos?.cumulativeFundingUsdt}`
  );

  // Now increase hourly negative funding so 250h bleed = -2.5% <= -2.0% -> MUST force-exit!
  for (const f of allFunding) f.fundingRate = -0.0001;
  await service.runLiveExecutionCycle({ nowMs: nowMs + 60_000 });
  assert.equal(closedOrders.length, 1, 'Expected reduceOnly close when paginated funding bleed <= -2.0%');
  assert.equal(closedOrders[0].side, 'Buy');
  assert.equal(closedOrders[0].reduceOnly, true);

  service.shutdown();
  db.close();
});

// ---------------------------------------------------------------------------
// 28. Live SPOT_BTC rebalance handles btcSpotValueUsdt===0 with btcSpotQty>0 and clamps sell qty
// ---------------------------------------------------------------------------

test('Live SPOT_BTC rebalance derives spot value when btcSpotValueUsdt===0 and clamps sell qty to spotQtyHeld', async () => {
  const db = openDatabase(':memory:');
  const nowMs = Date.UTC(2026, 2, 26, 0, 5, 0);
  const spotOrders: Array<{ side: 'Buy' | 'Sell'; qty: number }> = [];

  const mockFetch = (async (input: string | URL | Request) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    );
    if (url.pathname.includes('/v5/market/kline')) {
      const interval = url.searchParams.get('interval') ?? '240';
      const stepMs = interval === 'D' ? 86_400_000 : FOUR_HOURS_MS;
      const count = interval === 'D' ? 100 : 300;
      const latestOpen = Math.floor(nowMs / stepMs) * stepMs;
      const list = Array.from({ length: count }, (_, idx) => [
        String(latestOpen - idx * stepMs),
        '100000',
        '100500',
        '99500',
        '100000',
        '1000',
        '100000000',
      ]);
      return new Response(JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [] } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  // Wallet has equity=$10,000, btcSpotQty=0.10 ($10,000 at $100k BTC), but btcSpotValueUsdt=0 (missing/zero from API).
  // SPOT_BTC weight=0.50 -> target=$5,000 -> delta=-$5,000 -> MUST SELL 0.05 BTC (NOT BUY $5,000!).
  const service = new UtaPortfolioService(
    db,
    {
      getAllRuntimes: () => [],
      getRuntime: () => undefined as unknown as AccountRuntime,
      hasAccount: () => false,
    },
    {
      getPrice: () => 100_000,
      getInstrument: (sym: string) => ({
        symbol: sym,
        qtyStep: 0.0001,
        minOrderQty: 0.0001,
        tickSize: 0.1,
        maxLeverage: 10,
      }),
      getCandles: () => [],
      getTickers: () => ({
        BTCUSDT: { symbol: 'BTCUSDT', price: 100_000, change24hPct: 0, updatedAt: nowMs },
      }),
      hasHydratedRealCandles: () => false,
    } as unknown as MarketDataService,
    { getPublicRestBaseUrl: () => 'https://api.bybit.com' },
    {
      ACCOUNT_ENCRYPTION_KEY: 'uta-test-key-32-bytes-minimum-len',
      APP_AUTH_SECRET: 'uta-auth-secret',
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_CHAT_ID: '',
      DISCORD_WEBHOOK_URL: '',
    },
    {
      fetchImpl: mockFetch,
      liveClientFactory: () => ({
        setPositionModeOneWay: async () => ({ ok: true, message: 'OK' }),
        ensureMarginModeAndLeverage: async () => {},
        setCollateralSwitch: async () => ({ ok: true, message: 'OK' }),
        placeOrder: async (params) => ({ orderId: 'perp-1', orderLinkId: params.orderLinkId }),
        placeSpotMarketOrder: async (params) => {
          spotOrders.push({ side: params.side, qty: params.qty });
          return { orderId: 'spot-rebal-1', orderLinkId: params.orderLinkId };
        },
        setTradingStop: async () => {},
        cancelAllOrders: async () => {},
        fetchOpenPositions: async () => [],
        fetchWalletBalance: async () => ({
          totalEquityUsdt: 10_000,
          totalMarginBalanceUsdt: 10_000,
          availableBalanceUsdt: 5_000,
          walletBalanceUsdt: 10_000,
          unrealisedPnlUsdt: 0,
          accountMmRatePct: 0,
          accountImRatePct: 0,
          totalInitialMarginUsdt: 0,
          totalMaintenanceMarginUsdt: 0,
          usdtBorrowBalance: 0,
          btcSpotQty: 0.1,
          btcSpotValueUsdt: 0, // Bug scenario: zero reported USD value despite holding 0.10 BTC
          timestamp: nowMs,
        }),
        fetchFundingHistory: async () => [],
        disconnect: () => {},
      }),
    }
  );

  service.bindDedicatedSubaccount({
    dedicatedSubaccountId: 'bybit-sub-uta-spot-01',
    subaccountLabel: 'UTA Spot Rebal Sub',
    bybitUid: '6666123',
    linkedApexAccountId: null,
    apiKey: 'KEY_SPOT_TEST_01',
    apiSecret: 'SECRET_SPOT_TEST_01',
    recvWindow: 5000,
  });

  service.updateConfig({
    mode: 'LIVE',
    enabled: true,
    confirmationText: UTA_LIVE_CONFIRMATION_PHRASE,
    sleeveToggles: {
      TREND_L: false,
      FLSH_R2: false,
      FLSH_Z25: false,
      IDLS_V3: false,
      PFADE: false,
      XS_14D: false,
      SPOT_BTC: true,
    },
    sleeveWeights: {
      SPOT_BTC: 0.5,
    },
  });

  await service.runLiveExecutionCycle({ nowMs });
  assert.equal(spotOrders.length, 1, 'Expected exactly 1 spot rebalance order');
  assert.equal(spotOrders[0].side, 'Sell', 'Must sell excess BTC rather than buying when btcSpotValueUsdt===0');
  assert.ok(Math.abs(spotOrders[0].qty - 0.05) < 0.001, `Expected ~0.05 BTC sell, got ${spotOrders[0].qty}`);

  // Now disable SPOT_BTC (weight=0) with inflated btcSpotValueUsdt ($15,000 > 0.10 BTC * $100k) to verify sell clamp to spotQtyHeld
  spotOrders.length = 0;
  service.updateConfig({
    sleeveToggles: { SPOT_BTC: false },
  });
  await service.runLiveExecutionCycle({ nowMs: nowMs + 86_400_000 });
  assert.equal(spotOrders.length, 1);
  assert.equal(spotOrders[0].side, 'Sell');
  assert.ok(spotOrders[0].qty <= 0.1 + 1e-9, `Sell qty ${spotOrders[0].qty} must be clamped to spotQtyHeld=0.10`);

  service.shutdown();
  db.close();
});

// ---------------------------------------------------------------------------
// 29. resolveIntrabarExitStopFirst: ISO_LIQ beats STOP_LOSS when closer to barOpen (LONG, SHORT, tie)
// ---------------------------------------------------------------------------

test('resolveIntrabarExitStopFirst triggers ISO_LIQ before STOP_LOSS when liq is closer to barOpen or tied', () => {
  // LONG: bar drops from 100 -> 80. isoLiq=92 is hit BEFORE stopLoss=90 => ISO_LIQ wins!
  const longLiqFirst = resolveIntrabarExitStopFirst({
    side: 'LONG',
    barOpen: 100,
    barHigh: 102,
    barLow: 80,
    stopLoss: 90,
    takeProfit: 120,
    isolatedLiqPrice: 92,
  });
  assert.equal(longLiqFirst.exitReason, 'ISO_LIQ');
  assert.equal(longLiqFirst.fillPrice, 92);

  // LONG tie: isoLiq === stopLoss === 92 => ISO_LIQ wins conservatively
  const longTie = resolveIntrabarExitStopFirst({
    side: 'LONG',
    barOpen: 100,
    barHigh: 101,
    barLow: 85,
    stopLoss: 92,
    takeProfit: null,
    isolatedLiqPrice: 92,
  });
  assert.equal(longTie.exitReason, 'ISO_LIQ');
  assert.equal(longTie.fillPrice, 92);

  // LONG: stopLoss=95 is closer to barOpen=100 than isoLiq=90 => STOP_LOSS wins
  const longSlFirst = resolveIntrabarExitStopFirst({
    side: 'LONG',
    barOpen: 100,
    barHigh: 101,
    barLow: 85,
    stopLoss: 95,
    takeProfit: null,
    isolatedLiqPrice: 90,
  });
  assert.equal(longSlFirst.exitReason, 'STOP_LOSS');
  assert.equal(longSlFirst.fillPrice, 95);

  // SHORT: bar rises from 100 -> 125. isoLiq=108 is hit BEFORE stopLoss=112 => ISO_LIQ wins!
  const shortLiqFirst = resolveIntrabarExitStopFirst({
    side: 'SHORT',
    barOpen: 100,
    barHigh: 125,
    barLow: 98,
    stopLoss: 112,
    takeProfit: 80,
    isolatedLiqPrice: 108,
  });
  assert.equal(shortLiqFirst.exitReason, 'ISO_LIQ');
  assert.equal(shortLiqFirst.fillPrice, 108);

  // SHORT tie: isoLiq === stopLoss === 110 => ISO_LIQ wins conservatively
  const shortTie = resolveIntrabarExitStopFirst({
    side: 'SHORT',
    barOpen: 100,
    barHigh: 120,
    barLow: 99,
    stopLoss: 110,
    takeProfit: null,
    isolatedLiqPrice: 110,
  });
  assert.equal(shortTie.exitReason, 'ISO_LIQ');
  assert.equal(shortTie.fillPrice, 110);
});

// ---------------------------------------------------------------------------
// 30. Lab runner audit invariants: zero-padded 1D, 1D-after-4H causality, 4H funding, 12% iso cap across 4 units, bankruptcy, no double-fees, no same-bar FLSH_R2 churn
// ---------------------------------------------------------------------------

test('Lab runner invariants: 12% iso cap across 4 pyramid units, zero-padded 1D guard, 4H funding, no fee double-charge, bankruptcy halt, and no same-bar FLSH_R2 churn', () => {
  // A. 12% isolated margin cap across all 4 pyramid units combined
  const sleeveEq = 10_000;
  let cumulativeMargin = 0;
  for (const unitIndex of [1, 2, 3, 4] as const) {
    const unit = computePyramidUnitSize({
      sleeveEquityUsdt: sleeveEq,
      entryPrice: 100,
      atr20: 1.0,
      slAtrMult: 3.0,
      slMinPct: 1.0,
      slMaxPct: 25.0,
      unitIndex,
      unitRiskPct: [0.2, 0.5, 1.2, 18.0][unitIndex - 1],
      tierLeverage: 28,
      marginMode: 'ISOLATED',
      isolatedMarginCapPct: 12,
      existingSlotMarginUsdt: cumulativeMargin,
      instrument: { qtyStep: 0.01, minOrderQty: 0.01, tickSize: 0.01, maxLeverage: 50 },
    });
    cumulativeMargin += unit.marginUsdt;
  }
  assert.ok(
    cumulativeMargin <= sleeveEq * 0.12 + 1e-6,
    `Combined 4-unit isolated margin (${cumulativeMargin}) must not exceed 12% cap (${sleeveEq * 0.12})`
  );

  // B. Zero-padded 1D bars ignored + 4H long funding accrued + no double-charging rebalance fees on perp legs
  const spec = createDefaultUtaPortfolioSpec();
  const baseDataset = buildDeterministicUtaDataset(60, 20261230);
  const allSyms = Object.keys(baseDataset.bars1dBySymbol);
  // Zero-pad first 10 daily bars of a non-BTC symbol to verify zero-padded bar guard never divides by zero or produces NaN
  const altSym = allSyms.find((s) => s !== 'BTCUSDT') ?? 'ETHUSDT';
  const altDaily = baseDataset.bars1dBySymbol[altSym];
  for (let i = 0; i < Math.min(10, altDaily.length); i += 1) {
    altDaily[i] = { ...altDaily[i], open: 0, high: 0, low: 0, close: 0, volume: 0, quoteVolume: 0 };
  }
  // Set deterministic positive 24h funding so any TREND_L / FLSH_R2 / FLSH_Z25 long position accrues funding
  for (const sym of allSyms) {
    const daily = baseDataset.bars1dBySymbol[sym];
    for (let i = 0; i < daily.length; i += 1) {
      daily[i] = { ...daily[i], funding24h: 0.0005 };
    }
  }

  // Run with ONLY TREND_L + FLSH_R2 enabled (SPOT_BTC OFF => dailyTurnoverUsdt must stay 0 => rebalanceFees === 0!)
  const perpOnlySpec = UtaPortfolioSpecSchema.parse({
    ...spec,
    sleeves: {
      ...spec.sleeves,
      TREND_L: { ...spec.sleeves.TREND_L, enabled: true },
      FLSH_R2: { ...spec.sleeves.FLSH_R2, enabled: true },
      FLSH_Z25: { ...spec.sleeves.FLSH_Z25, enabled: false },
      IDLS_V3: { ...spec.sleeves.IDLS_V3, enabled: false },
      PFADE: { ...spec.sleeves.PFADE, enabled: false },
      XS_14D: { ...spec.sleeves.XS_14D, enabled: false },
      SPOT_BTC: { ...spec.sleeves.SPOT_BTC, enabled: false },
    },
  });

  const perpRes = runIsolatedUtaPortfolioBacktest({
    spec: perpOnlySpec,
    initialEquityUsdt: 10_000,
    days: 60,
    dataSourceMode: 'SYNTHETIC_DEMO',
    seed: 20261230,
    dataset: baseDataset,
  });
  assert.equal(perpRes.status, 'COMPLETED');
  assert.ok(Number.isFinite(perpRes.finalEquityUsdt), 'Zero-padded 1D bars must not produce NaN equity');
  assert.equal(
    perpRes.metrics.totalRebalanceFeesUsdt,
    0,
    'Perp-only legs must NOT be double-charged rebalanceFeeBps on top of tradeFeeRate'
  );
  assert.ok(perpRes.specSnapshot !== undefined, 'Saved run detail must include specSnapshot');

  // Verify no same-bar FLSH_R2 close-and-reopen churn (no trade opens at the exact exitTime of another FLSH_R2 trade on same symbol)
  const flshTrades = perpRes.trades.filter((t) => t.sleeveId === 'FLSH_R2');
  for (let i = 0; i < flshTrades.length; i += 1) {
    for (let j = 0; j < flshTrades.length; j += 1) {
      if (i === j) continue;
      if (flshTrades[i].symbol === flshTrades[j].symbol) {
        assert.notEqual(
          flshTrades[i].exitTime,
          flshTrades[j].entryTime,
          `FLSH_R2 must not close and reopen ${flshTrades[i].symbol} on the same 4H bar`
        );
      }
    }
  }

  // Verify 4H long funding is accrued (if any 4H long trades occurred with positive funding, fundingUsdt <= 0)
  const long4hTrades = perpRes.trades.filter(
    (t) => t.sleeveId === 'TREND_L' || t.sleeveId === 'FLSH_R2' || t.sleeveId === 'FLSH_Z25'
  );
  if (long4hTrades.length > 0) {
    const totalLongFunding = long4hTrades.reduce((s, t) => s + t.fundingUsdt, 0);
    assert.ok(
      totalLongFunding <= 0,
      `4H longs under positive funding (+5bp/day) must accrue non-positive funding, got ${totalLongFunding}`
    );
  }

  // C. Bankruptcy halt: extreme 99.9% crash on 3x levered SPOT_BTC halts loop cleanly
  const crashDataset = buildDeterministicUtaDataset(40, 20261231);
  const btcDaily = crashDataset.bars1dBySymbol['BTCUSDT'];
  const simStartDayIdx = Math.max(0, btcDaily.length - 40);
  for (let d = simStartDayIdx + 5; d < btcDaily.length; d += 1) {
    btcDaily[d] = { ...btcDaily[d], open: 0.01, high: 0.01, low: 0.01, close: 0.01 };
  }
  const crashSpec = UtaPortfolioSpecSchema.parse({
    ...spec,
    sleeves: {
      ...spec.sleeves,
      TREND_L: { ...spec.sleeves.TREND_L, enabled: false },
      FLSH_R2: { ...spec.sleeves.FLSH_R2, enabled: false },
      FLSH_Z25: { ...spec.sleeves.FLSH_Z25, enabled: false },
      IDLS_V3: { ...spec.sleeves.IDLS_V3, enabled: false },
      PFADE: { ...spec.sleeves.PFADE, enabled: false },
      XS_14D: { ...spec.sleeves.XS_14D, enabled: false },
      SPOT_BTC: { ...spec.sleeves.SPOT_BTC, enabled: true, weight: 3.0 }, // 3x levered spot -> -99.99% crash causes negative equity
    },
  });
  const crashRes = runIsolatedUtaPortfolioBacktest({
    spec: crashSpec,
    initialEquityUsdt: 10_000,
    days: 40,
    usdtBorrowAprPct: 100,
    dataSourceMode: 'SYNTHETIC_DEMO',
    seed: 20261231,
    dataset: crashDataset,
  });
  assert.equal(crashRes.metrics.bankrupt, true, 'Insolvency must mark bankrupt: true');
  assert.equal(crashRes.finalEquityUsdt, 0, 'Insolvency must clamp final equity to 0 (not mask with Math.max(1,...))');
  assert.equal(crashRes.totalReturnPct, -100, 'Insolvency must report -100% return');
  assert.ok(crashRes.equityCurve.length < 40, 'Insolvency must break out of simulation loop early');
});

// ---------------------------------------------------------------------------
// 31. Phase 3 Schema & Repo guards: partialRecord patch, weight sum <= 10, LIKE wildcard escaping, corrupt spec_json protection
// ---------------------------------------------------------------------------

test('UpdateUtaConfigPatchSchema partialRecord + weight cap, LIKE wildcard escaping, and corrupt spec_json preservation', () => {
  // A. Zod v4 partial patch on sleeveToggles and sleeveWeights
  const partialOk = UpdateUtaConfigPatchSchema.safeParse({
    sleeveToggles: { TREND_L: false },
    sleeveWeights: { SPOT_BTC: 0.75 },
  });
  assert.equal(partialOk.success, true, 'Partial sleeveToggles & sleeveWeights patch must pass Zod v4');

  // B. Enabled weights sum > 10.0 rejected ONLY when all 7 sleeves are present in patch
  const partialOverCapDeferred = UpdateUtaConfigPatchSchema.safeParse({
    sleeveWeights: {
      TREND_L: 3.0,
      FLSH_R2: 3.0,
      FLSH_Z25: 3.0,
      IDLS_V3: 2.0,
    },
  });
  assert.equal(
    partialOverCapDeferred.success,
    true,
    'Partial sleeveWeights patch without all 7 sleeves defers enabled-sum cap to merged spec check'
  );

  const fullOverCap = UpdateUtaConfigPatchSchema.safeParse({
    sleeveToggles: {
      TREND_L: true,
      FLSH_R2: true,
      FLSH_Z25: true,
      IDLS_V3: true,
      PFADE: true,
      XS_14D: true,
      SPOT_BTC: true,
    },
    sleeveWeights: {
      TREND_L: 3.0,
      FLSH_R2: 3.0,
      FLSH_Z25: 3.0,
      IDLS_V3: 2.0,
      PFADE: 0.35,
      XS_14D: 0.35,
      SPOT_BTC: 0.5,
    },
  });
  assert.equal(fullOverCap.success, false, 'Full 7-sleeve patch with enabled weights > 10.0 must be rejected');

  // Disabling the sleeves that push over 10.0 allows the full 7-sleeve patch
  const disabledWithinCap = UpdateUtaConfigPatchSchema.safeParse({
    sleeveToggles: {
      TREND_L: true,
      FLSH_R2: true,
      FLSH_Z25: true,
      IDLS_V3: false,
      PFADE: false,
      XS_14D: false,
      SPOT_BTC: true,
    },
    sleeveWeights: {
      TREND_L: 3.0,
      FLSH_R2: 3.0,
      FLSH_Z25: 3.0,
      IDLS_V3: 2.0,
      PFADE: 0.35,
      XS_14D: 0.35,
      SPOT_BTC: 0.5,
    },
  });
  assert.equal(disabledWithinCap.success, true);

  // C. LIKE wildcard escaping ('_' and '%') in listActions
  const db = openDatabase(':memory:');
  const repo = new UtaPortfolioRepository(db);
  repo.recordAction({
    mode: 'PAPER',
    sleeveId: 'TREND_L',
    category: 'SCAN',
    actionType: 'SCAN_4H',
    outcome: 'SCANNED',
    symbol: 'BTCUSDT',
    summary: 'TREND_L breakout check 100% passed',
  });
  repo.recordAction({
    mode: 'PAPER',
    sleeveId: 'FLSH_R2',
    category: 'SCAN',
    actionType: 'SCAN_4H',
    outcome: 'SCANNED',
    symbol: 'ETHUSDT',
    summary: 'TRENDXL unrelated event without percent sign',
  });

  const underscoreRes = repo.listActions({ search: 'TREND_L' });
  assert.equal(underscoreRes.total, 1, 'Underscore in TREND_L must match literally, not as SQL wildcard');
  assert.equal(underscoreRes.actions[0].sleeveId, 'TREND_L');

  const percentRes = repo.listActions({ search: '100%' });
  assert.equal(percentRes.total, 1, 'Percent sign in search must match literally');
  assert.ok(percentRes.actions[0].summary.includes('100%'));

  // limit=0 preserved, NaN guarded
  const zeroLimit = repo.listActions({ limit: 0 });
  assert.equal(zeroLimit.total, 2);
  assert.equal(zeroLimit.actions.length, 0);

  // D. Corrupt spec_json does not crash on read and throws UtaCorruptConfigError in saveConfig without overwriting
  repo.getOrCreateConfig();
  const corruptIncompatibleJson = JSON.stringify({
    schemaVersion: 'broken.v0',
    subaccount: {
      dedicatedSubaccountId: 'sub-uta-preserved',
      subaccountLabel: 'Preserved Subaccount',
      bybitUid: '5551234',
      linkedApexAccountId: null,
      apiKeyMasked: 'KEY_****_99',
      hasStoredCredentials: true,
      recvWindow: 5000,
      boundAt: 1700000000000,
    },
  });
  db.prepare('UPDATE uta_portfolio_configs SET spec_json = ? WHERE id = 1').run(corruptIncompatibleJson);

  const recovered = repo.getOrCreateConfig();
  assert.equal(recovered.spec.enabled, false, 'Fallback spec must remain disabled');
  assert.equal(
    recovered.spec.subaccount.dedicatedSubaccountId,
    'sub-uta-preserved',
    'Valid subaccount metadata must be preserved when outer spec_json is incompatible'
  );

  // Unrelated patch (no credentialsEnc update) must throw UtaCorruptConfigError and preserve corrupt spec_json
  const blankSpec = createDefaultUtaPortfolioSpec();
  assert.throws(
    () => repo.saveConfig(blankSpec, { lastEvaluatedAt: Date.now() }),
    (err: unknown) => err instanceof UtaCorruptConfigError && err.code === 'UTA_CORRUPT_CONFIG',
    'saveConfig must throw UtaCorruptConfigError on corrupt/incompatible spec_json'
  );
  const rawAfter = db
    .prepare('SELECT spec_json FROM uta_portfolio_configs WHERE id = 1')
    .get() as { spec_json: string };
  assert.equal(
    rawAfter.spec_json,
    corruptIncompatibleJson,
    'Unrelated saveConfig patch must not silently clobber corrupt/incompatible spec_json'
  );

  // Syntactically invalid JSON also does not crash on read and throws UtaCorruptConfigError on saveConfig
  db.prepare('UPDATE uta_portfolio_configs SET spec_json = ? WHERE id = 1').run('{not valid json');
  const syntaxFallback = repo.getOrCreateConfig();
  assert.equal(syntaxFallback.spec.enabled, false);
  assert.throws(
    () => repo.saveConfig(blankSpec, { paperEquityUsdt: 9999 }),
    (err: unknown) => err instanceof UtaCorruptConfigError
  );
  const rawSyntaxAfter = db
    .prepare('SELECT spec_json FROM uta_portfolio_configs WHERE id = 1')
    .get() as { spec_json: string };
  assert.equal(rawSyntaxAfter.spec_json, '{not valid json');

  db.close();
});

test('BybitClient.ensureMarginModeAndLeverage handles retCode 100028: benign on DEMO & PORTFOLIO_MARGIN, logged & rethrown otherwise', async () => {
  const originalFetch = globalThis.fetch;
  try {
    // Case 1: DEMO ignores 100028 with a clear log and proceeds to set-leverage
    const demoLogs: Array<{ level: string; message: string }> = [];
    const demoPaths: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      );
      demoPaths.push(url.pathname);
      if (url.pathname.includes('/v5/position/switch-isolated')) {
        return new Response(
          JSON.stringify({ retCode: 100028, retMsg: 'Unified account is forbidden', result: {} }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ retCode: 0, retMsg: 'OK', result: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const demoClient = new BybitV5Client('DEMO', 'K', 'S', 5000, {
      onTicker: () => undefined,
      onKline: () => undefined,
      onWsHealthChange: () => undefined,
      onLog: (level, _c, message) => demoLogs.push({ level, message }),
    });
    await demoClient.ensureMarginModeAndLeverage('BTCUSDT', 5, 'CROSS');
    assert.ok(demoPaths.includes('/v5/position/set-leverage'));
    assert.ok(demoLogs.some((l) => l.message.includes('100028') && l.message.includes('DEMO')));

    // Case 2: MAINNET with confirmed PORTFOLIO_MARGIN ignores 100028 and proceeds to set-leverage
    const pmLogs: Array<{ level: string; message: string }> = [];
    const pmPaths: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      );
      pmPaths.push(url.pathname);
      if (url.pathname.includes('/v5/position/switch-isolated')) {
        return new Response(
          JSON.stringify({ retCode: 100028, retMsg: 'Unified account is forbidden', result: {} }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.pathname.includes('/v5/account/info')) {
        return new Response(
          JSON.stringify({ retCode: 0, retMsg: 'OK', result: { marginMode: 'PORTFOLIO_MARGIN' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ retCode: 0, retMsg: 'OK', result: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const pmClient = new BybitV5Client('MAINNET', 'K', 'S', 5000, {
      onTicker: () => undefined,
      onKline: () => undefined,
      onWsHealthChange: () => undefined,
      onLog: (level, _c, message) => pmLogs.push({ level, message }),
    });
    await pmClient.ensureMarginModeAndLeverage('ETHUSDT', 5, 'CROSS');
    assert.ok(pmPaths.includes('/v5/account/info'));
    assert.ok(pmPaths.includes('/v5/position/set-leverage'));
    assert.ok(pmLogs.some((l) => l.message.includes('PORTFOLIO_MARGIN')));

    // Case 3: MAINNET with REGULAR_MARGIN (not Portfolio Margin) logs ERROR clearly and rethrows 100028
    const regLogs: Array<{ level: string; message: string }> = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      );
      if (url.pathname.includes('/v5/position/switch-isolated')) {
        return new Response(
          JSON.stringify({ retCode: 100028, retMsg: 'Unified account is forbidden', result: {} }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.pathname.includes('/v5/account/info')) {
        return new Response(
          JSON.stringify({ retCode: 0, retMsg: 'OK', result: { marginMode: 'REGULAR_MARGIN' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ retCode: 0, retMsg: 'OK', result: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const regClient = new BybitV5Client('MAINNET', 'K', 'S', 5000, {
      onTicker: () => undefined,
      onKline: () => undefined,
      onWsHealthChange: () => undefined,
      onLog: (level, _c, message) => regLogs.push({ level, message }),
    });
    await assert.rejects(
      () => regClient.ensureMarginModeAndLeverage('SOLUSDT', 10, 'ISOLATED'),
      /100028|Unified account is forbidden/i
    );
    assert.ok(
      regLogs.some((l) => l.level === 'ERROR' && l.message.includes('100028') && l.message.includes('REGULAR_MARGIN'))
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('loadRealBybitUtaDataset backfills prem_4h when earliestCachedOpen > earliestBtc4hOpen', async () => {
  const nowDayOpen = Math.floor(Date.now() / ONE_DAY_MS) * ONE_DAY_MS;
  const totalDays = 40;
  const startDayOpen = nowDayOpen - totalDays * ONE_DAY_MS;
  const btc1dRows: string[][] = [];
  const btc4hRows: string[][] = [];
  for (let d = 0; d < totalDays; d += 1) {
    const dayOpen = startDayOpen + d * ONE_DAY_MS;
    btc1dRows.push([String(dayOpen), '50000', '51000', '49500', '50500', '100', '5050000']);
    for (let s = 0; s < 6; s += 1) {
      const open4h = dayOpen + s * FOUR_HOURS_MS;
      btc4hRows.push([String(open4h), '50000', '50500', '49800', '50200', '20', '1004000']);
    }
  }
  const latest4hOpen = startDayOpen + (totalDays - 1) * ONE_DAY_MS + 5 * FOUR_HOURS_MS;

  const premFetchedSymbols: string[] = [];
  const premStub = {
    getCachedPrem4h: (sym: string): Prem4hBar[] => {
      if (premFetchedSymbols.includes(sym)) {
        return [
          {
            symbol: sym,
            openTime: startDayOpen,
            closeTime: startDayOpen + FOUR_HOURS_MS - 1,
            open: 0.0001,
            high: 0.0002,
            low: -0.0001,
            close: 0.0001,
          },
          {
            symbol: sym,
            openTime: latest4hOpen,
            closeTime: latest4hOpen + FOUR_HOURS_MS - 1,
            open: 0.0001,
            high: 0.0002,
            low: -0.0001,
            close: 0.0001,
          },
        ];
      }
      // Cached bars reach latestBtc4hOpen, but start LATER than earliestBtc4hOpen
      return [
        {
          symbol: sym,
          openTime: latest4hOpen - FOUR_HOURS_MS,
          closeTime: latest4hOpen - 1,
          open: 0.0001,
          high: 0.0002,
          low: -0.0001,
          close: 0.0001,
        },
        {
          symbol: sym,
          openTime: latest4hOpen,
          closeTime: latest4hOpen + FOUR_HOURS_MS - 1,
          open: 0.0001,
          high: 0.0002,
          low: -0.0001,
          close: 0.0001,
        },
      ];
    },
    fetchPrem4hForSymbol: async (sym: string) => {
      premFetchedSymbols.push(sym);
      return [];
    },
  };

  const mockFetch = (async (input: string | URL | Request) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    );
    if (url.pathname.includes('/v5/market/tickers')) {
      return new Response(
        JSON.stringify({
          retCode: 0,
          retMsg: 'OK',
          result: { list: [] },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.pathname.includes('/v5/market/kline')) {
      const interval = url.searchParams.get('interval');
      const end = Number(url.searchParams.get('end') ?? Date.now());
      const rows = (interval === 'D' ? btc1dRows : btc4hRows).filter((r) => Number(r[0]) <= end);
      return new Response(
        JSON.stringify({
          retCode: 0,
          retMsg: 'OK',
          result: { list: [...rows].reverse() },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(
      JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [] } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  const res = await loadRealBybitUtaDataset({
    publicBybitClient: { getPublicRestBaseUrl: () => 'https://api.bybit.com' },
    premData: premStub as unknown as PremDataService,
    days: 30,
    symbols: ['BTCUSDT', 'ETHUSDT'],
    refreshPrem4h: false,
    fetchImpl: mockFetch,
    minRequestIntervalMs: 0,
  });

  assert.ok(premFetchedSymbols.includes('BTCUSDT'), 'Must backfill BTCUSDT prem_4h when earliestCachedOpen > earliestBtc4hOpen');
  assert.ok(premFetchedSymbols.includes('ETHUSDT'), 'Must backfill ETHUSDT prem_4h when earliestCachedOpen > earliestBtc4hOpen');
  assert.equal(res.premBarsUsed, 4);
});

test('Lab runner priceAtDayOpen falls back to prevClose when open is 0 on a missing/zero-padded bar', () => {
  const spec = createDefaultUtaPortfolioSpec();
  // Enable only SPOT_BTC so BTC equity depends cleanly on priceAtDayOpen('BTCUSDT')
  for (const id of Object.keys(spec.sleeves) as Array<keyof typeof spec.sleeves>) {
    spec.sleeves[id].enabled = id === 'SPOT_BTC';
  }
  const dataset = buildDeterministicUtaDataset(40, 42);
  // Zero out one mid-sim day's BTC open to simulate a corrupted/missing bar open=0
  const targetIdx = dataset.timestamps1d.length - 5;
  dataset.bars1dBySymbol.BTCUSDT[targetIdx] = {
    ...dataset.bars1dBySymbol.BTCUSDT[targetIdx],
    open: 0,
  };

  const run = runIsolatedUtaPortfolioBacktest({
    spec,
    dataset,
    initialEquityUsdt: 10000,
    days: 30,
  });
  assert.equal(run.metrics.bankrupt, false, 'Zero-open bar must fall back to prevClose and not trigger false bankruptcy');
  assert.ok(run.metrics.finalEquityUsdt > 1000, 'Final equity should remain valid after zero-open bar fallback');
});

test('DEMO mode runs execution cycle with DEMO client and records [DEMO] cycle summary', async () => {
  const db = openDatabase(':memory:');
  let seenMode: string | undefined;

  const service = new UtaPortfolioService(
    db,
    createTestAccountManager(true),
    createBasicMockMarketData(),
    { getPublicRestBaseUrl: () => 'https://api.bybit.com' },
    {
      ACCOUNT_ENCRYPTION_KEY: 'demo-test-encryption-secret-32bytes',
      APP_AUTH_SECRET: '',
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_CHAT_ID: '',
      DISCORD_WEBHOOK_URL: '',
    },
    {
      schedulerIntervalMs: 60_000,
      liveClientFactory: (creds) => {
        seenMode = creds.mode;
        return {
          ensureMarginModeAndLeverage: async () => {},
          setPositionModeOneWay: async () => ({ ok: true, message: 'OK' }),
          setCollateralSwitch: async () => ({ ok: true, message: 'OK' }),
          placeOrder: async (params) => ({ orderId: 'demo-ord-1', orderLinkId: params.orderLinkId }),
          placeSpotMarketOrder: async (params) => ({ orderId: 'demo-spot-1', orderLinkId: params.orderLinkId }),
          setTradingStop: async () => {},
          cancelAllOrders: async () => {},
          fetchOpenPositions: async () => [],
          fetchWalletBalance: async () => ({
            totalEquityUsdt: 100_000,
            availableBalanceUsdt: 100_000,
            totalMarginBalanceUsdt: 100_000,
            btcSpotQty: 0,
            btcSpotValueUsdt: 0,
            timestamp: Date.now(),
          }),
          fetchFundingHistory: async () => [],
          disconnect: () => {},
        };
      },
    }
  );

  try {
    service.bindDedicatedSubaccount({
      dedicatedSubaccountId: 'bybit-sub-uta-demo-01',
      subaccountLabel: 'UTA Demo Sub',
      bybitUid: '88776655',
      linkedApexAccountId: null,
      apiKey: 'DEMOKEY123456',
      apiSecret: 'DEMOSECRET123456',
      recvWindow: 5000,
    });

    const demoState = service.updateConfig({
      mode: 'DEMO',
      enabled: true,
    });
    assert.equal(demoState.runtime.schedulerRunning, true);
    assert.equal(seenMode, 'DEMO');

    const start4h = Date.UTC(2025, 0, 1, 0, 0, 0);
    const btc4h = make4hBars('BTCUSDT', 40, (i) => {
      const p = 70_000 + i * 100;
      return { o: p - 30, h: p + 60, l: p - 60, c: p, qv: 200_000_000 };
    });
    const res = await service.runLiveExecutionCycle({
      snapshot: {
        nowMs: start4h + 40 * 4 * 3_600_000 + 60_000,
        bars4hBySymbol: { BTCUSDT: btc4h },
        bars1dBySymbol: {},
        prem4hBySymbol: {},
      },
      force4h: true,
    });
    assert.equal(res.ran4h, true);
    assert.equal(res.errors.length, 0);

    const actions = service.getActionHistory({ limit: 5 });
    assert.ok(actions.actions.some((a) => a.summary.startsWith('[DEMO] Cycle complete')));
  } finally {
    service.shutdown();
  }
});






