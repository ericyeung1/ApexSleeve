import assert from 'node:assert/strict';
import test from 'node:test';
import { BotConfigSchema } from '../../../shared/schemas/trading';
import {
  buildPortableUtaPortfolioExport,
  computeEnabledGrossTarget,
  createDefaultUtaPortfolioSpec,
  formatUtaExportFilename,
  PROTECTED_LIVE_RUN_ID,
  UTA_PORTFOLIO_SCHEMA_VERSION,
  UtaPortfolioSpecSchema,
} from '../../../shared/schemas/utaPortfolioSpec';
import { openDatabase } from '../../db/database';
import type { AccountRuntime } from '../accounts/accountManager';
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
import { UtaPortfolioRepository, type Prem4hBar } from './utaPortfolioRepo';
import {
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
  const runZeroFee = runIsolatedUtaPortfolioBacktest({
    spec,
    initialEquityUsdt: 2000,
    days: 60,
    rebalanceFeeBps: 0,
    usdtBorrowAprPct: 0,
    dataset,
  });
  assert.equal(runZeroFee.metrics.totalRebalanceFeesUsdt, 0);
  assert.equal(runZeroFee.metrics.totalBorrowInterestUsdt, 0);
  assert.ok(runZeroFee.finalEquityUsdt >= run.finalEquityUsdt);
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

