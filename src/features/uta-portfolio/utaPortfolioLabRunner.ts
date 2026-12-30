import crypto from 'crypto';
import type { InstrumentInfo } from '../../../shared/schemas/trading';
import {
  computeEnabledGrossTarget,
  type UtaLabEquityPoint,
  type UtaLabMetrics,
  type UtaLabRunDetail,
  type UtaLabTradeRecord,
  type UtaMarginMode,
  type UtaPortfolioSleeveAttribution,
  type UtaPortfolioSpec,
  type UtaSleeveId,
} from '../../../shared/schemas/utaPortfolioSpec';
import { alignPrem4hSeries, computeCausalPremStats, FOUR_HOURS_MS } from './premDataService';
import type { Prem4hBar } from './utaPortfolioRepo';
import {
  applyAltcoinShortCapacityCap,
  computeCausalDonchianHigh,
  computeCausalQvMed20_4h,
  computeCausalQvMed7_1d,
  computeDailyRebalanceAndBorrowCosts,
  computeEma,
  computePyramidUnitSize,
  computeSuperTrendWilder,
  computeWilderAtr,
  evaluateDailyShortForceExit,
  evaluateFlshR2Candidates,
  evaluateFlshR2Exit,
  evaluateFlshZ25Candidates,
  evaluateFlshZ25Exit,
  evaluateIdlsV3Candidates,
  evaluatePfadeCandidates,
  evaluateTrendLCandidates,
  evaluateTrendLExit,
  evaluateXs14dRebalance,
  isXs14dRebalanceDay,
  resolveIntrabarExitStopFirst,
  resolveUtaTierLeverage,
  shouldTriggerPyramidAdd,
  type UtaBar,
} from './utaPortfolioEngine';

export interface UtaBacktestDataset {
  /** Aligned 4H UTC open timestamps (chronological) */
  timestamps4h: number[];
  /** Aligned 1D 00:00 UTC open timestamps (chronological) */
  timestamps1d: number[];
  bars4hBySymbol: Record<string, UtaBar[]>;
  bars1dBySymbol: Record<string, UtaBar[]>;
  prem4hBySymbol: Record<string, Prem4hBar[]>;
  instrumentsBySymbol?: Record<string, Pick<InstrumentInfo, 'qtyStep' | 'minOrderQty' | 'tickSize' | 'maxLeverage'>>;
}

export interface RunUtaLabBacktestInput {
  spec: UtaPortfolioSpec;
  name?: string;
  initialEquityUsdt?: number;
  days?: number;
  rebalanceFeeBps?: number;
  usdtBorrowAprPct?: number;
  seed?: number;
  dataset?: UtaBacktestDataset;
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

const DEFAULT_SAMPLE_SYMBOLS: Array<{
  symbol: string;
  basePrice: number;
  vol4h: number;
  drift4h: number;
  dailyQvUsdt: number;
  spreadBps: number;
}> = [
  { symbol: 'BTCUSDT', basePrice: 62000, vol4h: 0.011, drift4h: 0.00055, dailyQvUsdt: 4_200_000_000, spreadBps: 1.5 },
  { symbol: 'ETHUSDT', basePrice: 3100, vol4h: 0.014, drift4h: 0.0005, dailyQvUsdt: 2_600_000_000, spreadBps: 2.0 },
  { symbol: 'SOLUSDT', basePrice: 145, vol4h: 0.021, drift4h: 0.00075, dailyQvUsdt: 1_450_000_000, spreadBps: 2.8 },
  { symbol: 'XRPUSDT', basePrice: 0.62, vol4h: 0.019, drift4h: 0.0004, dailyQvUsdt: 820_000_000, spreadBps: 3.2 },
  { symbol: 'DOGEUSDT', basePrice: 0.145, vol4h: 0.024, drift4h: 0.00045, dailyQvUsdt: 780_000_000, spreadBps: 3.5 },
  { symbol: 'BNBUSDT', basePrice: 580, vol4h: 0.013, drift4h: 0.0004, dailyQvUsdt: 420_000_000, spreadBps: 2.6 },
  { symbol: 'AVAXUSDT', basePrice: 34, vol4h: 0.022, drift4h: 0.0002, dailyQvUsdt: 290_000_000, spreadBps: 4.1 },
  { symbol: 'LINKUSDT', basePrice: 16.5, vol4h: 0.021, drift4h: 0.00025, dailyQvUsdt: 260_000_000, spreadBps: 4.2 },
  { symbol: 'ADAUSDT', basePrice: 0.48, vol4h: 0.020, drift4h: -0.00015, dailyQvUsdt: 210_000_000, spreadBps: 4.5 },
  { symbol: 'SUIUSDT', basePrice: 1.45, vol4h: 0.028, drift4h: 0.00055, dailyQvUsdt: 340_000_000, spreadBps: 4.8 },
  { symbol: 'ARBUSDT', basePrice: 1.15, vol4h: 0.024, drift4h: -0.00045, dailyQvUsdt: 165_000_000, spreadBps: 5.5 },
  { symbol: 'OPUSDT', basePrice: 2.35, vol4h: 0.025, drift4h: -0.0004, dailyQvUsdt: 145_000_000, spreadBps: 5.6 },
  { symbol: 'NEARUSDT', basePrice: 5.8, vol4h: 0.025, drift4h: 0.0001, dailyQvUsdt: 130_000_000, spreadBps: 5.8 },
  { symbol: 'APTUSDT', basePrice: 9.2, vol4h: 0.026, drift4h: -0.00035, dailyQvUsdt: 120_000_000, spreadBps: 6.2 },
  { symbol: 'WIFUSDT', basePrice: 2.1, vol4h: 0.036, drift4h: -0.0005, dailyQvUsdt: 240_000_000, spreadBps: 7.4 },
  { symbol: 'PEPEUSDT', basePrice: 0.000012, vol4h: 0.038, drift4h: -0.00025, dailyQvUsdt: 310_000_000, spreadBps: 7.0 },
];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function defaultInstrumentForPrice(
  price: number
): Pick<InstrumentInfo, 'qtyStep' | 'minOrderQty' | 'tickSize' | 'maxLeverage'> {
  if (price >= 10_000) {
    return { qtyStep: 0.001, minOrderQty: 0.001, tickSize: 0.1, maxLeverage: 100 };
  }
  if (price >= 500) {
    return { qtyStep: 0.01, minOrderQty: 0.01, tickSize: 0.01, maxLeverage: 50 };
  }
  if (price >= 10) {
    return { qtyStep: 0.1, minOrderQty: 0.1, tickSize: 0.001, maxLeverage: 50 };
  }
  if (price >= 0.1) {
    return { qtyStep: 1, minOrderQty: 1, tickSize: 0.0001, maxLeverage: 25 };
  }
  return { qtyStep: 1000, minOrderQty: 1000, tickSize: 0.00000001, maxLeverage: 25 };
}

/**
 * Generates a deterministic, Bybit-calibrated 4H + 1D synchronized multi-asset dataset
 * with warmup history (>= 600 4H bars for prem_z540 & EMA200) plus `days` of active
 * simulation days, including realistic trend breakouts, premium flushes, altcoin bleeders,
 * and parabolic pump-and-fade episodes.
 */
export function buildDeterministicUtaDataset(
  days: number = 180,
  seed: number = 20261229,
  endUtcDateMs?: number
): UtaBacktestDataset {
  const warmupDays = 100; // 600 4H bars so prem_z540 (540) and EMA(200) are fully warmed up
  const totalDays = warmupDays + Math.max(30, days);
  const totalBars4h = totalDays * 6;
  const endDayUtc =
    endUtcDateMs !== undefined
      ? Math.floor(endUtcDateMs / ONE_DAY_MS) * ONE_DAY_MS
      : Date.UTC(2026, 11, 25, 0, 0, 0);
  const startDayUtc = endDayUtc - totalDays * ONE_DAY_MS;

  const timestamps4h: number[] = [];
  for (let i = 0; i < totalBars4h; i += 1) {
    timestamps4h.push(startDayUtc + i * FOUR_HOURS_MS);
  }
  const timestamps1d: number[] = [];
  for (let d = 0; d < totalDays; d += 1) {
    timestamps1d.push(startDayUtc + d * ONE_DAY_MS);
  }

  const rand = mulberry32(seed);
  // Shared BTC macro factor so altcoins exhibit realistic correlation + dispersion
  const btcReturns4h: number[] = new Array(totalBars4h);
  for (let i = 0; i < totalBars4h; i += 1) {
    const cycle = Math.sin((i / 180) * Math.PI * 2) * 0.0022;
    const u1 = Math.max(1e-7, rand());
    const u2 = rand();
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    btcReturns4h[i] = 0.00055 + cycle + z * 0.0095;
  }

  const bars4hBySymbol: Record<string, UtaBar[]> = {};
  const bars1dBySymbol: Record<string, UtaBar[]> = {};
  const prem4hBySymbol: Record<string, Prem4hBar[]> = {};
  const instrumentsBySymbol: Record<
    string,
    Pick<InstrumentInfo, 'qtyStep' | 'minOrderQty' | 'tickSize' | 'maxLeverage'>
  > = {};

  for (let sIdx = 0; sIdx < DEFAULT_SAMPLE_SYMBOLS.length; sIdx += 1) {
    const cfg = DEFAULT_SAMPLE_SYMBOLS[sIdx];
    const bars4h: UtaBar[] = [];
    const prem4h: Prem4hBar[] = [];
    let price = cfg.basePrice;
    let prem = -0.00015;

    for (let i = 0; i < totalBars4h; i += 1) {
      const dayIdx = Math.floor(i / 6);
      const u1 = Math.max(1e-7, rand());
      const u2 = rand();
      const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);

      let ret =
        cfg.symbol === 'BTCUSDT'
          ? btcReturns4h[i]
          : 0.65 * btcReturns4h[i] + cfg.drift4h + z * cfg.vol4h;

      // Inject realistic parabolic pump + fade episodes on mid/low caps so PFADE triggers cleanly
      if (sIdx >= 10 && dayIdx >= warmupDays) {
        const phase = (dayIdx + sIdx * 17) % 65;
        if (phase >= 10 && phase <= 14) {
          ret += 0.032; // +100% style 5-day pump
        } else if (phase === 15) {
          ret -= 0.055; // sharp rejection > 5% down day and <= 0.85 * hi_7d
        } else if (phase >= 16 && phase <= 24) {
          ret -= 0.012; // post-pump fade
        }
      }

      const open = price;
      const close = Math.max(cfg.basePrice * 0.05, open * (1 + ret));
      const wickScale = Math.abs(z) * cfg.vol4h * 0.65 + 0.002;
      const high = Math.max(open, close) * (1 + wickScale);
      const low = Math.max(cfg.basePrice * 0.01, Math.min(open, close) * (1 - wickScale));
      const barQv = (cfg.dailyQvUsdt / 6) * (0.7 + rand() * 0.6);
      const volume = barQv / Math.max(1e-9, close);

      // Premium index tracks short-term dislocations + mean reversion
      const premShock =
        (i + sIdx * 13) % 97 === 0
          ? -0.0024 // flush dislocation triggers FLSH_R2 / FLSH_Z25
          : (i + sIdx * 23) % 131 === 0
            ? 0.0018 // overheat
            : z * 0.00035;
      prem = Math.max(-0.006, Math.min(0.006, prem * 0.55 + premShock));
      const premLow = prem - Math.abs(z) * 0.0004 - ((i + sIdx * 13) % 97 === 0 ? 0.0012 : 0);
      const premHigh = prem + Math.abs(z) * 0.0004;

      const openTime = timestamps4h[i];
      bars4h.push({
        symbol: cfg.symbol,
        openTime,
        closeTime: openTime + FOUR_HOURS_MS - 1,
        open,
        high,
        low,
        close,
        volume,
        quoteVolume: barQv,
        spreadBps: cfg.spreadBps,
      });

      prem4h.push({
        symbol: cfg.symbol,
        openTime,
        closeTime: openTime + FOUR_HOURS_MS - 1,
        open: prem * 0.9,
        high: Math.max(prem, premHigh),
        low: Math.min(prem, premLow),
        close: prem,
      });

      price = close;
    }

    // Aggregate 6x 4H bars into exact 1D 00:00 UTC bars
    const bars1d: UtaBar[] = [];
    for (let d = 0; d < totalDays; d += 1) {
      const slice = bars4h.slice(d * 6, d * 6 + 6);
      const open = slice[0].open;
      const close = slice[5].close;
      let high = -Infinity;
      let low = Infinity;
      let vol = 0;
      let qv = 0;
      for (const b of slice) {
        if (b.high > high) high = b.high;
        if (b.low < low) low = b.low;
        vol += b.volume;
        qv += b.quoteVolume;
      }
      const dailyRet = close / open - 1;
      // Realistic 24h funding rate (slightly positive in uptrends, mildly negative on dumps)
      const funding24h = Math.max(-0.008, Math.min(0.004, 0.0003 + dailyRet * 0.015));
      bars1d.push({
        symbol: cfg.symbol,
        openTime: timestamps1d[d],
        closeTime: timestamps1d[d] + ONE_DAY_MS - 1,
        open,
        high,
        low,
        close,
        volume: vol,
        quoteVolume: qv,
        spreadBps: cfg.spreadBps,
        funding24h,
      });
    }

    bars4hBySymbol[cfg.symbol] = bars4h;
    bars1dBySymbol[cfg.symbol] = bars1d;
    prem4hBySymbol[cfg.symbol] = prem4h;
    instrumentsBySymbol[cfg.symbol] = defaultInstrumentForPrice(cfg.basePrice);
  }

  return {
    timestamps4h,
    timestamps1d,
    bars4hBySymbol,
    bars1dBySymbol,
    prem4hBySymbol,
    instrumentsBySymbol,
  };
}

interface ActivePositionSim {
  id: string;
  sleeveId: UtaSleeveId;
  symbol: string;
  side: 'LONG' | 'SHORT';
  marginMode: UtaMarginMode;
  units: number;
  qty: number;
  avgEntryPrice: number;
  lastAddPrice: number;
  stopLoss: number | null;
  takeProfit: number | null;
  isolatedLiqPrice: number | null;
  marginUsdt: number;
  effectiveLeverage: number;
  entryTime: number;
  entryDayIndex: number;
  cumulativeFundingUsdt: number;
  entryFeesUsdt: number;
}

const ALL_SLEEVE_IDS: UtaSleeveId[] = [
  'TREND_L',
  'FLSH_R2',
  'FLSH_Z25',
  'IDLS_V3',
  'PFADE',
  'XS_14D',
  'SPOT_BTC',
];

/**
 * Isolated 7-sleeve UTA Portfolio backtest runner.
 * - Strictly causal (`close[t-1] -> open[t]`)
 * - Stop-first intrabar fills
 * - Daily 00:00 UTC rebalance fee (`rebalanceFeeBps`, default 10 bps)
 * - Daily USDT borrow APR (`usdtBorrowAprPct`, default 12%)
 * - Zero writes to live ApexSleeve tables
 */
export function runIsolatedUtaPortfolioBacktest(
  input: RunUtaLabBacktestInput
): UtaLabRunDetail {
  const createdAt = Date.now();
  const runId = `uta-run-${crypto.randomBytes(4).toString('hex')}`;
  const spec = input.spec;
  const initialEquity = input.initialEquityUsdt ?? 2000;
  const days = input.days ?? 180;
  const rebalFeeBps = input.rebalanceFeeBps ?? spec.rebalanceFeeBps;
  const borrowAprPct = input.usdtBorrowAprPct ?? spec.usdtBorrowAprPct;
  const tradeFeeRate = 0.00055; // Bybit taker 5.5 bps per perp execution leg
  const dataset =
    input.dataset ?? buildDeterministicUtaDataset(days, input.seed ?? 20261229);

  const symbols = Object.keys(dataset.bars4hBySymbol);
  const btc4h = dataset.bars4hBySymbol['BTCUSDT'];
  const btc1d = dataset.bars1dBySymbol['BTCUSDT'];
  if (!btc4h || !btc1d || btc4h.length < 10 || btc1d.length < 5) {
    throw new Error('Dataset must include BTCUSDT 4H and 1D bar series');
  }

  // Precompute strictly causal indicator series per symbol
  const btc4hCloses = btc4h.map((b) => b.close);
  const btcEma100_4h = computeEma(btc4hCloses, spec.sleeves.TREND_L.btcEmaPeriod);
  const btcEma200_4h = computeEma(btc4hCloses, spec.sleeves.FLSH_R2.btcEmaPeriod);

  const indicators4h: Record<
    string,
    {
      ema20: Array<number | null>;
      ema100: Array<number | null>;
      atr20: Array<number | null>;
      dh34: Array<number | null>;
      qvMed20: Array<number | null>;
      st20_34: ReturnType<typeof computeSuperTrendWilder>;
      premStats: ReturnType<typeof computeCausalPremStats>;
    }
  > = {};

  for (const sym of symbols) {
    const bars = dataset.bars4hBySymbol[sym];
    const closes = bars.map((b) => b.close);
    const alignedPrem = alignPrem4hSeries(
      dataset.timestamps4h,
      dataset.prem4hBySymbol[sym] ?? []
    );
    indicators4h[sym] = {
      ema20: computeEma(closes, 20),
      ema100: computeEma(closes, spec.sleeves.TREND_L.coinEmaPeriod),
      atr20: computeWilderAtr(bars, 20),
      dh34: computeCausalDonchianHigh(bars, spec.sleeves.TREND_L.donchianPeriod),
      qvMed20: computeCausalQvMed20_4h(bars),
      st20_34: computeSuperTrendWilder(
        bars,
        spec.sleeves.TREND_L.superTrendAtrPeriod,
        spec.sleeves.TREND_L.superTrendMultiplier
      ),
      premStats: computeCausalPremStats(
        alignedPrem,
        dataset.timestamps4h,
        spec.sleeves.FLSH_Z25.premZLookbackBars
      ),
    };
  }

  const indicators1d: Record<
    string,
    {
      ema20: Array<number | null>;
      ema50: Array<number | null>;
      med7dQv: Array<number | null>;
      hi7d: Array<number | null>;
      prevLo7d: Array<number | null>;
      ret14d: Array<number | null>;
      std14d: Array<number | null>;
    }
  > = {};

  for (const sym of symbols) {
    const bars = dataset.bars1dBySymbol[sym] ?? [];
    const n = bars.length;
    const closes = bars.map((b) => b.close);
    const hi7d: Array<number | null> = new Array(n).fill(null);
    const prevLo7d: Array<number | null> = new Array(n).fill(null);
    const ret14d: Array<number | null> = new Array(n).fill(null);
    const std14d: Array<number | null> = new Array(n).fill(null);

    for (let d = 0; d < n; d += 1) {
      if (d >= 6) {
        let mh = -Infinity;
        for (let j = d - 6; j <= d; j += 1) {
          if (bars[j].high > mh) mh = bars[j].high;
        }
        hi7d[d] = mh;
      }
      if (d >= 13) {
        let ml = Infinity;
        for (let j = d - 13; j <= d - 7; j += 1) {
          if (bars[j].low < ml) ml = bars[j].low;
        }
        prevLo7d[d] = ml;
      }
      if (d >= 14 && closes[d - 14] > 0) {
        ret14d[d] = closes[d] / closes[d - 14] - 1;
        const rets: number[] = [];
        for (let j = d - 13; j <= d; j += 1) {
          if (closes[j - 1] > 0) {
            rets.push(closes[j] / closes[j - 1] - 1);
          }
        }
        if (rets.length > 1) {
          const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
          const variance =
            rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
          std14d[d] = Math.sqrt(variance);
        }
      }
    }

    indicators1d[sym] = {
      ema20: computeEma(closes, spec.sleeves.IDLS_V3.emaFastPeriod),
      ema50: computeEma(closes, spec.sleeves.IDLS_V3.emaSlowPeriod),
      med7dQv: computeCausalQvMed7_1d(bars),
      hi7d,
      prevLo7d,
      ret14d,
      std14d,
    };
  }

  // Determine simulation start day index (after warmup if longer than requested days)
  const simStartDay = Math.max(1, dataset.timestamps1d.length - days);
  const simStartMs = dataset.timestamps1d[simStartDay];

  // Portfolio accounting state
  let usdtCash = initialEquity;
  let spotBtcQty = 0;
  let spotBtcCostBasis = 0;
  let totalRebalFees = 0;
  let totalTradingFees = 0;
  let totalBorrowInterest = 0;
  let totalFunding = 0;
  let rebalanceCount = 0;
  let shortCapTriggers = 0;

  const activePositions: ActivePositionSim[] = [];
  const closedTrades: UtaLabTradeRecord[] = [];
  const equityCurve: UtaLabEquityPoint[] = [];

  const sleeveStats: Record<
    UtaSleeveId,
    { trades: number; wins: number; grossPnl: number; fees: number; funding: number; netPnl: number }
  > = {
    TREND_L: { trades: 0, wins: 0, grossPnl: 0, fees: 0, funding: 0, netPnl: 0 },
    FLSH_R2: { trades: 0, wins: 0, grossPnl: 0, fees: 0, funding: 0, netPnl: 0 },
    FLSH_Z25: { trades: 0, wins: 0, grossPnl: 0, fees: 0, funding: 0, netPnl: 0 },
    IDLS_V3: { trades: 0, wins: 0, grossPnl: 0, fees: 0, funding: 0, netPnl: 0 },
    PFADE: { trades: 0, wins: 0, grossPnl: 0, fees: 0, funding: 0, netPnl: 0 },
    XS_14D: { trades: 0, wins: 0, grossPnl: 0, fees: 0, funding: 0, netPnl: 0 },
    SPOT_BTC: { trades: 0, wins: 0, grossPnl: 0, fees: 0, funding: 0, netPnl: 0 },
  };

  const getInstrument = (sym: string, refPrice: number) =>
    dataset.instrumentsBySymbol?.[sym] ?? defaultInstrumentForPrice(refPrice);

  const computeCurrentEquity = (priceLookup: (sym: string) => number): number => {
    const btcPx = priceLookup('BTCUSDT');
    let unreal = 0;
    for (const pos of activePositions) {
      const px = priceLookup(pos.symbol);
      const pnl =
        pos.side === 'LONG'
          ? (px - pos.avgEntryPrice) * pos.qty
          : (pos.avgEntryPrice - px) * pos.qty;
      unreal += pnl;
    }
    return usdtCash + spotBtcQty * btcPx + unreal;
  };

  const closePosition = (
    posIndex: number,
    exitPrice: number,
    exitTime: number,
    exitReason: string
  ): void => {
    const pos = activePositions[posIndex];
    const grossPnlRaw =
      pos.side === 'LONG'
        ? (exitPrice - pos.avgEntryPrice) * pos.qty
        : (pos.avgEntryPrice - exitPrice) * pos.qty;

    // Isolated liquidation caps loss at margin
    const grossPnl =
      exitReason === 'ISO_LIQ' && pos.marginMode === 'ISOLATED'
        ? Math.max(-pos.marginUsdt, grossPnlRaw)
        : grossPnlRaw;

    const exitFee = Math.abs(pos.qty * exitPrice) * tradeFeeRate;
    const totalFees = pos.entryFeesUsdt + exitFee;
    const netPnl = grossPnl - totalFees + pos.cumulativeFundingUsdt;

    // Credit realized PnL and subtract exit fee (entry fee & funding were already booked to usdtCash)
    usdtCash += grossPnl - exitFee;
    totalTradingFees += exitFee;

    const st = sleeveStats[pos.sleeveId];
    st.trades += 1;
    if (netPnl > 0) st.wins += 1;
    st.grossPnl += grossPnl;
    st.fees += totalFees;
    st.funding += pos.cumulativeFundingUsdt;
    st.netPnl += netPnl;

    closedTrades.push({
      id: pos.id,
      sleeveId: pos.sleeveId,
      symbol: pos.symbol,
      side: pos.side,
      marginMode: pos.marginMode,
      units: pos.units,
      entryTime: pos.entryTime,
      exitTime,
      entryPrice: Number(pos.avgEntryPrice.toPrecision(6)),
      exitPrice: Number(exitPrice.toPrecision(6)),
      notionalUsdt: Number((pos.qty * pos.avgEntryPrice).toFixed(2)),
      effectiveLeverage: Number(pos.effectiveLeverage.toFixed(2)),
      grossPnlUsdt: Number(grossPnl.toFixed(2)),
      feesUsdt: Number(totalFees.toFixed(4)),
      fundingUsdt: Number(pos.cumulativeFundingUsdt.toFixed(4)),
      netPnlUsdt: Number(netPnl.toFixed(2)),
      exitReason,
    });

    activePositions.splice(posIndex, 1);
  };

  // Map 4H timestamp -> index for fast stepping
  const dayTo4hStart = new Map<number, number>();
  for (let i = 0; i < dataset.timestamps4h.length; i += 1) {
    const t = dataset.timestamps4h[i];
    if (t % ONE_DAY_MS === 0) {
      dayTo4hStart.set(t, i);
    }
  }

  let peakEquity = initialEquity;
  let maxDrawdownPct = 0;
  let grossLevSum = 0;
  let maxGrossLev = 0;
  let dailyPointCount = 0;
  let lastEquity = initialEquity;
  const dailyReturns: number[] = [];
  const yearlyStartEquity = new Map<number, number>();
  const yearlyEndEquity = new Map<number, number>();

  for (let d = simStartDay; d < dataset.timestamps1d.length; d += 1) {
    const dayOpenMs = dataset.timestamps1d[d];
    const prevDayIdx = d - 1;
    const dateUtc = new Date(dayOpenMs).toISOString().slice(0, 10);
    const utcYear = new Date(dayOpenMs).getUTCFullYear();

    const priceAtDayOpen = (sym: string): number =>
      dataset.bars1dBySymbol[sym]?.[d]?.open ?? dataset.bars1dBySymbol[sym]?.[prevDayIdx]?.close ?? 0;

    // =========================================================================
    // A. DAILY 00:00 UTC REBALANCE & SIGNAL EXECUTION (strictly causal: prevDayIdx -> open[d])
    // =========================================================================
    const equityAtOpen = Math.max(1, computeCurrentEquity(priceAtDayOpen));

    // 1. Apply daily 24h funding & force exits on existing 1D short/L-S positions
    for (let p = activePositions.length - 1; p >= 0; p -= 1) {
      const pos = activePositions[p];
      if (pos.sleeveId === 'IDLS_V3' || pos.sleeveId === 'PFADE') {
        const prevBar = dataset.bars1dBySymbol[pos.symbol]?.[prevDayIdx];
        const openPx = priceAtDayOpen(pos.symbol);
        const fund24h = prevBar?.funding24h ?? 0;
        const notional = pos.qty * openPx;
        // Short receives positive funding, pays negative funding
        const fundingCash = notional * fund24h;
        pos.cumulativeFundingUsdt += fundingCash;
        usdtCash += fundingCash;
        totalFunding += fundingCash;

        const holdDays = d - pos.entryDayIndex;
        const bleedPct = notional > 0 ? (pos.cumulativeFundingUsdt / notional) * 100 : 0;
        const cfg =
          pos.sleeveId === 'IDLS_V3' ? spec.sleeves.IDLS_V3 : spec.sleeves.PFADE;

        const exitCheck = evaluateDailyShortForceExit({
          holdDays,
          maxHoldDays: cfg.maxHoldDays,
          funding24h: fund24h,
          forceExitFunding24hRate: cfg.forceExitFunding24hRate,
          cumulativeFundingBleedPct: bleedPct,
          live1hFundingBleedExitPct: cfg.live1hFundingBleedExitPct,
        });
        if (exitCheck.shouldExit && openPx > 0) {
          closePosition(p, openPx, dayOpenMs, exitCheck.reason ?? 'FORCE_EXIT');
        }
      } else if (pos.sleeveId === 'XS_14D') {
        const prevBar = dataset.bars1dBySymbol[pos.symbol]?.[prevDayIdx];
        const openPx = priceAtDayOpen(pos.symbol);
        const fund24h = prevBar?.funding24h ?? 0;
        const notional = pos.qty * openPx;
        const fundingCash = pos.side === 'LONG' ? -notional * fund24h : notional * fund24h;
        pos.cumulativeFundingUsdt += fundingCash;
        usdtCash += fundingCash;
        totalFunding += fundingCash;
      }
    }

    let dailyTurnoverUsdt = 0;

    // 2. Spot BTC Collateral sleeve rebalance (0.50x weight, 0% perp funding, no SL)
    const btcOpenPx = priceAtDayOpen('BTCUSDT');
    if (btcOpenPx > 0) {
      const targetSpotValue = spec.sleeves.SPOT_BTC.enabled
        ? equityAtOpen * spec.sleeves.SPOT_BTC.weight
        : 0;
      const currentSpotValue = spotBtcQty * btcOpenPx;
      const deltaValue = targetSpotValue - currentSpotValue;
      if (Math.abs(deltaValue) > 10) {
        const deltaQty = deltaValue / btcOpenPx;
        const prevSpotValue = currentSpotValue;
        spotBtcQty = Math.max(0, spotBtcQty + deltaQty);
        usdtCash -= deltaValue;
        dailyTurnoverUsdt += Math.abs(deltaValue);
        if (deltaQty > 0) {
          spotBtcCostBasis += deltaValue;
        } else if (prevSpotValue > 0) {
          const soldFrac = Math.min(1, Math.abs(deltaValue) / prevSpotValue);
          const realizedSpotPnl = Math.abs(deltaValue) - spotBtcCostBasis * soldFrac;
          spotBtcCostBasis *= 1 - soldFrac;
          sleeveStats.SPOT_BTC.grossPnl += realizedSpotPnl;
          sleeveStats.SPOT_BTC.netPnl += realizedSpotPnl;
        }
      }
    }

    // 3. IDLS-v3 (tp35) daily 00:00 UTC short entries (from prevDayIdx closed bars -> open[d])
    const btcPrevBar = dataset.bars1dBySymbol['BTCUSDT']?.[prevDayIdx];
    const btcPrev2Bar = dataset.bars1dBySymbol['BTCUSDT']?.[prevDayIdx - 1];
    const btcRet24h =
      btcPrevBar && btcPrev2Bar && btcPrev2Bar.close > 0
        ? btcPrevBar.close / btcPrev2Bar.close - 1
        : 0;

    if (spec.sleeves.IDLS_V3.enabled && prevDayIdx >= 50) {
      const idlsCfg = spec.sleeves.IDLS_V3;
      const openIdlsSymbols = new Set(
        activePositions.filter((p) => p.sleeveId === 'IDLS_V3').map((p) => p.symbol)
      );
      const openSlots = idlsCfg.maxSlots - openIdlsSymbols.size;
      if (openSlots > 0) {
        const cands = evaluateIdlsV3Candidates({
          config: idlsCfg,
          btcRet24h,
          symbols: symbols.map((sym) => ({
            symbol: sym,
            bar: dataset.bars1dBySymbol[sym][prevDayIdx],
            prevClose: dataset.bars1dBySymbol[sym][prevDayIdx - 1]?.close ?? null,
            ageDays: prevDayIdx + 1,
            ema20: indicators1d[sym].ema20[prevDayIdx],
            ema50: indicators1d[sym].ema50[prevDayIdx],
          })),
        });
        const sleeveBudget = equityAtOpen * idlsCfg.weight;
        let filled = 0;
        for (const c of cands) {
          if (filled >= openSlots) break;
          if (openIdlsSymbols.has(c.symbol)) continue;
          const openPx = priceAtDayOpen(c.symbol);
          if (openPx <= 0) continue;

          const desiredNotional = sleeveBudget * (idlsCfg.slotWeightPct / 100);
          const capRes = applyAltcoinShortCapacityCap({
            symbol: c.symbol,
            desiredNotionalUsdt: desiredNotional,
            totalPortfolioEquityUsdt: equityAtOpen,
            capConfig: spec.altcoinShortCapacityCap,
          });
          if (capRes.capped) shortCapTriggers += 1;
          const qty = capRes.notionalUsdt / openPx;
          if (qty <= 0) continue;

          const entryFee = capRes.notionalUsdt * tradeFeeRate;
          usdtCash -= entryFee;
          totalTradingFees += entryFee;
          dailyTurnoverUsdt += capRes.notionalUsdt;

          activePositions.push({
            id: `idls-${c.symbol}-${d}`,
            sleeveId: 'IDLS_V3',
            symbol: c.symbol,
            side: 'SHORT',
            marginMode: 'CROSS',
            units: 1,
            qty,
            avgEntryPrice: openPx,
            lastAddPrice: openPx,
            stopLoss: openPx * (1 + idlsCfg.slPct / 100),
            takeProfit: openPx * (1 - idlsCfg.tpPct / 100),
            isolatedLiqPrice: null,
            marginUsdt: capRes.notionalUsdt / 5,
            effectiveLeverage: capRes.notionalUsdt / Math.max(1, sleeveBudget),
            entryTime: dayOpenMs,
            entryDayIndex: d,
            cumulativeFundingUsdt: 0,
            entryFeesUsdt: entryFee,
          });
          openIdlsSymbols.add(c.symbol);
          filled += 1;
        }
      }
    }

    // 4. PFADE (80_bg0) daily 00:00 UTC short entries
    if (spec.sleeves.PFADE.enabled && prevDayIdx >= 14) {
      const pfadeCfg = spec.sleeves.PFADE;
      const openPfadeSymbols = new Set(
        activePositions.filter((p) => p.sleeveId === 'PFADE').map((p) => p.symbol)
      );
      const openSlots = pfadeCfg.maxSlots - openPfadeSymbols.size;
      if (openSlots > 0) {
        const cands = evaluatePfadeCandidates({
          config: pfadeCfg,
          btcRet24h,
          symbols: symbols.map((sym) => ({
            symbol: sym,
            bar: dataset.bars1dBySymbol[sym][prevDayIdx],
            prevClose: dataset.bars1dBySymbol[sym][prevDayIdx - 1]?.close ?? null,
            ageDays: prevDayIdx + 1,
            hi7d: indicators1d[sym].hi7d[prevDayIdx],
            prevLo7d: indicators1d[sym].prevLo7d[prevDayIdx],
          })),
        });
        const sleeveBudget = equityAtOpen * pfadeCfg.weight;
        let filled = 0;
        for (const c of cands) {
          if (filled >= openSlots) break;
          if (openPfadeSymbols.has(c.symbol)) continue;
          const openPx = priceAtDayOpen(c.symbol);
          if (openPx <= 0) continue;

          const desiredNotional = sleeveBudget * (pfadeCfg.slotWeightPct / 100);
          const capRes = applyAltcoinShortCapacityCap({
            symbol: c.symbol,
            desiredNotionalUsdt: desiredNotional,
            totalPortfolioEquityUsdt: equityAtOpen,
            capConfig: spec.altcoinShortCapacityCap,
          });
          if (capRes.capped) shortCapTriggers += 1;
          const qty = capRes.notionalUsdt / openPx;
          if (qty <= 0) continue;

          const entryFee = capRes.notionalUsdt * tradeFeeRate;
          usdtCash -= entryFee;
          totalTradingFees += entryFee;
          dailyTurnoverUsdt += capRes.notionalUsdt;

          activePositions.push({
            id: `pfade-${c.symbol}-${d}`,
            sleeveId: 'PFADE',
            symbol: c.symbol,
            side: 'SHORT',
            marginMode: 'CROSS',
            units: 1,
            qty,
            avgEntryPrice: openPx,
            lastAddPrice: openPx,
            stopLoss: openPx * (1 + pfadeCfg.slPct / 100),
            takeProfit: openPx * (1 - pfadeCfg.tpPct / 100),
            isolatedLiqPrice: null,
            marginUsdt: capRes.notionalUsdt / 5,
            effectiveLeverage: capRes.notionalUsdt / Math.max(1, sleeveBudget),
            entryTime: dayOpenMs,
            entryDayIndex: d,
            cumulativeFundingUsdt: 0,
            entryFeesUsdt: entryFee,
          });
          openPfadeSymbols.add(c.symbol);
          filled += 1;
        }
      }
    }

    // 5. XS_14d cross-sectional L/S rebalance strictly every 3 UTC days
    const relativeDay = d - simStartDay;
    if (
      spec.sleeves.XS_14D.enabled &&
      prevDayIdx >= 30 &&
      isXs14dRebalanceDay(relativeDay, spec.sleeves.XS_14D.rebalanceEveryDays)
    ) {
      // Close prior XS_14D basket at dayOpenMs
      for (let p = activePositions.length - 1; p >= 0; p -= 1) {
        if (activePositions[p].sleeveId === 'XS_14D') {
          const openPx = priceAtDayOpen(activePositions[p].symbol);
          if (openPx > 0) {
            dailyTurnoverUsdt += activePositions[p].qty * openPx;
            closePosition(p, openPx, dayOpenMs, 'XS_3D_REBALANCE');
          }
        }
      }

      const xsNotional = equityAtOpen * spec.sleeves.XS_14D.weight;
      const plan = evaluateXs14dRebalance({
        config: spec.sleeves.XS_14D,
        sleeveNotionalUsdt: xsNotional,
        totalPortfolioEquityUsdt: equityAtOpen,
        shortCapConfig: spec.altcoinShortCapacityCap,
        symbols: symbols.map((sym) => ({
          symbol: sym,
          ageDays: prevDayIdx + 1,
          med7dQv: indicators1d[sym].med7dQv[prevDayIdx],
          ret14d: indicators1d[sym].ret14d[prevDayIdx],
          std14d: indicators1d[sym].std14d[prevDayIdx],
          funding24h: dataset.bars1dBySymbol[sym][prevDayIdx]?.funding24h ?? 0,
        })),
      });
      shortCapTriggers += plan.shortCapTriggers;

      for (const leg of plan.longs) {
        const openPx = priceAtDayOpen(leg.symbol);
        if (openPx <= 0 || leg.targetNotionalUsdt <= 0) continue;
        const entryFee = leg.targetNotionalUsdt * tradeFeeRate;
        usdtCash -= entryFee;
        totalTradingFees += entryFee;
        dailyTurnoverUsdt += leg.targetNotionalUsdt;
        activePositions.push({
          id: `xs-L-${leg.symbol}-${d}`,
          sleeveId: 'XS_14D',
          symbol: leg.symbol,
          side: 'LONG',
          marginMode: 'CROSS',
          units: 1,
          qty: leg.targetNotionalUsdt / openPx,
          avgEntryPrice: openPx,
          lastAddPrice: openPx,
          stopLoss: null, // Explicitly NO per-coin SL
          takeProfit: null,
          isolatedLiqPrice: null,
          marginUsdt: leg.targetNotionalUsdt / 5,
          effectiveLeverage: 1,
          entryTime: dayOpenMs,
          entryDayIndex: d,
          cumulativeFundingUsdt: 0,
          entryFeesUsdt: entryFee,
        });
      }

      for (const leg of plan.shorts) {
        const openPx = priceAtDayOpen(leg.symbol);
        if (openPx <= 0 || leg.targetNotionalUsdt <= 0) continue;
        const entryFee = leg.targetNotionalUsdt * tradeFeeRate;
        usdtCash -= entryFee;
        totalTradingFees += entryFee;
        dailyTurnoverUsdt += leg.targetNotionalUsdt;
        activePositions.push({
          id: `xs-S-${leg.symbol}-${d}`,
          sleeveId: 'XS_14D',
          symbol: leg.symbol,
          side: 'SHORT',
          marginMode: 'CROSS',
          units: 1,
          qty: leg.targetNotionalUsdt / openPx,
          avgEntryPrice: openPx,
          lastAddPrice: openPx,
          stopLoss: null, // Explicitly NO per-coin SL
          takeProfit: null,
          isolatedLiqPrice: null,
          marginUsdt: leg.targetNotionalUsdt / 5,
          effectiveLeverage: 1,
          entryTime: dayOpenMs,
          entryDayIndex: d,
          cumulativeFundingUsdt: 0,
          entryFeesUsdt: entryFee,
        });
      }
    }

    // 6. Daily 00:00 UTC rebalance fee (10 bps) & 12% USDT borrow APR accrual
    const dailyCosts = computeDailyRebalanceAndBorrowCosts({
      rebalanceTurnoverUsdt: dailyTurnoverUsdt,
      rebalanceFeeBps: rebalFeeBps,
      usdtCashBalance: usdtCash,
      usdtBorrowAprPct: borrowAprPct,
    });
    if (dailyCosts.rebalanceFeeUsdt > 0) {
      usdtCash -= dailyCosts.rebalanceFeeUsdt;
      totalRebalFees += dailyCosts.rebalanceFeeUsdt;
      rebalanceCount += 1;
    }
    if (dailyCosts.dailyBorrowInterestUsdt > 0) {
      usdtCash -= dailyCosts.dailyBorrowInterestUsdt;
      totalBorrowInterest += dailyCosts.dailyBorrowInterestUsdt;
    }

    // =========================================================================
    // B. INTRABAR STOP-FIRST CHECKS ON 1D SHORT POSITIONS + 6x 4H SLEEVE BARS
    // =========================================================================
    // Check 1D intrabar SL/TP (strictly stop-first)
    for (let p = activePositions.length - 1; p >= 0; p -= 1) {
      const pos = activePositions[p];
      if (pos.sleeveId !== 'IDLS_V3' && pos.sleeveId !== 'PFADE') continue;
      const bar = dataset.bars1dBySymbol[pos.symbol]?.[d];
      if (!bar) continue;
      const res = resolveIntrabarExitStopFirst({
        side: pos.side,
        barOpen: bar.open,
        barHigh: bar.high,
        barLow: bar.low,
        stopLoss: pos.stopLoss,
        takeProfit: pos.takeProfit,
      });
      if (res.triggered && res.fillPrice !== null && res.exitReason) {
        closePosition(p, res.fillPrice, bar.closeTime, res.exitReason);
      }
    }

    // Process the 6x 4H bars belonging to day `d`
    const start4h = dayTo4hStart.get(dayOpenMs);
    if (start4h !== undefined) {
      for (let step = 0; step < 6; step += 1) {
        const idx4h = start4h + step;
        const prev4h = idx4h - 1;
        if (idx4h >= dataset.timestamps4h.length || prev4h < 5) continue;

        const barOpenTime = dataset.timestamps4h[idx4h];
        const priceAt4hOpen = (sym: string): number =>
          dataset.bars4hBySymbol[sym]?.[idx4h]?.open ?? 0;

        // B1. Causal signal exits & pyramid adds evaluated on closed bar `prev4h`, executed at `open[idx4h]`
        for (let p = activePositions.length - 1; p >= 0; p -= 1) {
          const pos = activePositions[p];
          if (
            pos.sleeveId !== 'TREND_L' &&
            pos.sleeveId !== 'FLSH_R2' &&
            pos.sleeveId !== 'FLSH_Z25'
          ) {
            continue;
          }
          const ind = indicators4h[pos.symbol];
          const prevBar = dataset.bars4hBySymbol[pos.symbol]?.[prev4h];
          const currBar = dataset.bars4hBySymbol[pos.symbol]?.[idx4h];
          if (!ind || !prevBar || !currBar) continue;

          const stDir = ind.st20_34[prev4h]?.direction ?? 0;
          const premAvg6 = ind.premStats[prev4h]?.premAvg6 ?? null;
          const premZ540 = ind.premStats[prev4h]?.premZ540 ?? null;
          const ema20 = ind.ema20[prev4h];

          let exitDecision: { shouldExit: boolean; reason: string | null } = {
            shouldExit: false,
            reason: null,
          };
          if (pos.sleeveId === 'TREND_L') {
            exitDecision = evaluateTrendLExit({
              config: spec.sleeves.TREND_L,
              close: prevBar.close,
              ema20,
              superTrendDir: stDir,
              premAvg6,
            });
          } else if (pos.sleeveId === 'FLSH_R2') {
            exitDecision = evaluateFlshR2Exit({
              config: spec.sleeves.FLSH_R2,
              superTrendDir: stDir,
              premAvg6,
            });
          } else if (pos.sleeveId === 'FLSH_Z25') {
            exitDecision = evaluateFlshZ25Exit({
              config: spec.sleeves.FLSH_Z25,
              close: prevBar.close,
              ema20,
              superTrendDir: stDir,
              premZ540,
            });
          }

          if (exitDecision.shouldExit) {
            closePosition(p, currBar.open, barOpenTime, exitDecision.reason ?? 'SIGNAL_EXIT');
            continue;
          }

          // Check 4-unit pyramid add (+0.50 ATR20) strictly causally on prevBar.close -> currBar.open
          const atr20 = ind.atr20[prev4h];
          if (
            atr20 !== null &&
            shouldTriggerPyramidAdd({
              currentUnits: pos.units,
              lastAddPrice: pos.lastAddPrice,
              currentClose: prevBar.close,
              atr20,
              addAtrStep:
                pos.sleeveId === 'TREND_L'
                  ? spec.sleeves.TREND_L.pyramidAddAtrStep
                  : pos.sleeveId === 'FLSH_R2'
                    ? spec.sleeves.FLSH_R2.pyramidAddAtrStep
                    : spec.sleeves.FLSH_Z25.pyramidAddAtrStep,
            })
          ) {
            const nextUnit = (pos.units + 1) as 2 | 3 | 4;
            const eqNow = Math.max(1, computeCurrentEquity(priceAt4hOpen));
            const sleeveCfg =
              pos.sleeveId === 'TREND_L'
                ? spec.sleeves.TREND_L
                : pos.sleeveId === 'FLSH_R2'
                  ? spec.sleeves.FLSH_R2
                  : spec.sleeves.FLSH_Z25;
            const sleeveEq = eqNow * sleeveCfg.weight;
            const tierLev = resolveUtaTierLeverage(
              pos.symbol,
              sleeveCfg.leverageTierPrimary,
              sleeveCfg.leverageTierSecondary
            );
            const sizing = computePyramidUnitSize({
              sleeveEquityUsdt: sleeveEq,
              entryPrice: currBar.open,
              atr20,
              slAtrMult: sleeveCfg.slAtrMult,
              slMinPct: sleeveCfg.slMinPct,
              slMaxPct: sleeveCfg.slMaxPct,
              unitIndex: nextUnit,
              unitRiskPct: sleeveCfg.pyramidUnitRiskPcts[nextUnit - 1],
              tierLeverage: tierLev,
              marginMode: sleeveCfg.marginMode === 'ISOLATED' ? 'ISOLATED' : 'CROSS',
              isolatedMarginCapPct:
                pos.sleeveId === 'TREND_L' ? spec.sleeves.TREND_L.isolatedMarginCapPct : undefined,
              mmr: pos.sleeveId === 'TREND_L' ? spec.sleeves.TREND_L.mmr : 0.005,
              probeMmrBufferMult:
                pos.sleeveId === 'TREND_L' ? spec.sleeves.TREND_L.probeMmrBufferMult : undefined,
              instrument: getInstrument(pos.symbol, currBar.open),
            });

            if (!sizing.rejectedReason && sizing.qty > 0) {
              const totalQty = pos.qty + sizing.qty;
              pos.avgEntryPrice =
                (pos.avgEntryPrice * pos.qty + currBar.open * sizing.qty) / totalQty;
              pos.qty = totalQty;
              pos.units = nextUnit;
              pos.lastAddPrice = currBar.open;
              pos.marginUsdt += sizing.marginUsdt;
              pos.stopLoss = Math.max(pos.stopLoss ?? 0, sizing.stopLoss);
              const fee = sizing.notionalUsdt * tradeFeeRate;
              pos.entryFeesUsdt += fee;
              usdtCash -= fee;
              totalTradingFees += fee;
            }
          }
        }

        // B2. New 4H entries strictly from closed bar `prev4h` -> `open[idx4h]`
        const eq4h = Math.max(1, computeCurrentEquity(priceAt4hOpen));
        const btcPrevClose = btc4h[prev4h].close;

        // Trend_L
        if (spec.sleeves.TREND_L.enabled) {
          const cfg = spec.sleeves.TREND_L;
          const openSyms = new Set(
            activePositions.filter((p) => p.sleeveId === 'TREND_L').map((p) => p.symbol)
          );
          const slotsFree = cfg.maxSlots - openSyms.size;
          if (slotsFree > 0) {
            const cands = evaluateTrendLCandidates({
              config: cfg,
              idx: prev4h,
              btcClose: btcPrevClose,
              btcEma100Curr: btcEma100_4h[prev4h],
              btcEma100Prev5:
                prev4h >= cfg.btcEmaRisingLookbackBars
                  ? btcEma100_4h[prev4h - cfg.btcEmaRisingLookbackBars]
                  : null,
              symbols: symbols.map((sym) => ({
                symbol: sym,
                bar: dataset.bars4hBySymbol[sym][prev4h],
                ageBars: prev4h + 1,
                qvMed20: indicators4h[sym].qvMed20[prev4h],
                dh34: indicators4h[sym].dh34[prev4h],
                ema100: indicators4h[sym].ema100[prev4h],
                atr20: indicators4h[sym].atr20[prev4h],
                premStat: indicators4h[sym].premStats[prev4h],
              })),
            });

            let opened = 0;
            for (const c of cands) {
              if (opened >= slotsFree) break;
              if (openSyms.has(c.symbol)) continue;
              const openPx = priceAt4hOpen(c.symbol);
              if (openPx <= 0) continue;

              const tierLev = resolveUtaTierLeverage(
                c.symbol,
                cfg.leverageTierPrimary,
                cfg.leverageTierSecondary
              );
              const sizing = computePyramidUnitSize({
                sleeveEquityUsdt: eq4h * cfg.weight,
                entryPrice: openPx,
                atr20: c.atr20,
                slAtrMult: cfg.slAtrMult,
                slMinPct: cfg.slMinPct,
                slMaxPct: cfg.slMaxPct,
                unitIndex: 1,
                unitRiskPct: cfg.pyramidUnitRiskPcts[0],
                tierLeverage: tierLev,
                marginMode: 'ISOLATED',
                isolatedMarginCapPct: cfg.isolatedMarginCapPct,
                mmr: cfg.mmr,
                probeMmrBufferMult: cfg.probeMmrBufferMult,
                instrument: getInstrument(c.symbol, openPx),
              });
              if (sizing.rejectedReason || sizing.qty <= 0) continue;

              const fee = sizing.notionalUsdt * tradeFeeRate;
              usdtCash -= fee;
              totalTradingFees += fee;
              const liqDist = 1 / Math.max(1, sizing.effectiveLeverage) - cfg.mmr;
              const isoLiq = openPx * Math.max(0.01, 1 - liqDist);

              activePositions.push({
                id: `trendl-${c.symbol}-${idx4h}`,
                sleeveId: 'TREND_L',
                symbol: c.symbol,
                side: 'LONG',
                marginMode: 'ISOLATED',
                units: 1,
                qty: sizing.qty,
                avgEntryPrice: openPx,
                lastAddPrice: openPx,
                stopLoss: sizing.stopLoss,
                takeProfit: null,
                isolatedLiqPrice: isoLiq,
                marginUsdt: sizing.marginUsdt,
                effectiveLeverage: sizing.effectiveLeverage,
                entryTime: barOpenTime,
                entryDayIndex: d,
                cumulativeFundingUsdt: 0,
                entryFeesUsdt: fee,
              });
              openSyms.add(c.symbol);
              opened += 1;
            }
          }
        }

        // FLSH_R2
        if (spec.sleeves.FLSH_R2.enabled) {
          const cfg = spec.sleeves.FLSH_R2;
          const openSyms = new Set(
            activePositions.filter((p) => p.sleeveId === 'FLSH_R2').map((p) => p.symbol)
          );
          const slotsFree = cfg.maxSlots - openSyms.size;
          if (slotsFree > 0) {
            const cands = evaluateFlshR2Candidates({
              config: cfg,
              btcClose: btcPrevClose,
              btcEma200: btcEma200_4h[prev4h],
              symbols: symbols.map((sym) => ({
                symbol: sym,
                bar: dataset.bars4hBySymbol[sym][prev4h],
                ageBars: prev4h + 1,
                qvMed20: indicators4h[sym].qvMed20[prev4h],
                ema20: indicators4h[sym].ema20[prev4h],
                atr20: indicators4h[sym].atr20[prev4h],
                premStat: indicators4h[sym].premStats[prev4h],
              })),
            });

            let opened = 0;
            for (const c of cands) {
              if (opened >= slotsFree) break;
              if (openSyms.has(c.symbol)) continue;
              const openPx = priceAt4hOpen(c.symbol);
              if (openPx <= 0) continue;

              const tierLev = resolveUtaTierLeverage(
                c.symbol,
                cfg.leverageTierPrimary,
                cfg.leverageTierSecondary
              );
              const sizing = computePyramidUnitSize({
                sleeveEquityUsdt: eq4h * cfg.weight,
                entryPrice: openPx,
                atr20: c.atr20,
                slAtrMult: cfg.slAtrMult,
                slMinPct: cfg.slMinPct,
                slMaxPct: cfg.slMaxPct,
                unitIndex: 1,
                unitRiskPct: cfg.pyramidUnitRiskPcts[0],
                tierLeverage: tierLev,
                marginMode: 'CROSS',
                instrument: getInstrument(c.symbol, openPx),
              });
              if (sizing.rejectedReason || sizing.qty <= 0) continue;

              const fee = sizing.notionalUsdt * tradeFeeRate;
              usdtCash -= fee;
              totalTradingFees += fee;
              activePositions.push({
                id: `flshr2-${c.symbol}-${idx4h}`,
                sleeveId: 'FLSH_R2',
                symbol: c.symbol,
                side: 'LONG',
                marginMode: 'CROSS',
                units: 1,
                qty: sizing.qty,
                avgEntryPrice: openPx,
                lastAddPrice: openPx,
                stopLoss: sizing.stopLoss,
                takeProfit: null,
                isolatedLiqPrice: null,
                marginUsdt: sizing.marginUsdt,
                effectiveLeverage: sizing.effectiveLeverage,
                entryTime: barOpenTime,
                entryDayIndex: d,
                cumulativeFundingUsdt: 0,
                entryFeesUsdt: fee,
              });
              openSyms.add(c.symbol);
              opened += 1;
            }
          }
        }

        // FLSH_Z25
        if (spec.sleeves.FLSH_Z25.enabled) {
          const cfg = spec.sleeves.FLSH_Z25;
          const openSyms = new Set(
            activePositions.filter((p) => p.sleeveId === 'FLSH_Z25').map((p) => p.symbol)
          );
          const slotsFree = cfg.maxSlots - openSyms.size;
          if (slotsFree > 0) {
            const cands = evaluateFlshZ25Candidates({
              config: cfg,
              btcClose: btcPrevClose,
              btcEma200: btcEma200_4h[prev4h],
              symbols: symbols.map((sym) => ({
                symbol: sym,
                bar: dataset.bars4hBySymbol[sym][prev4h],
                ageBars: prev4h + 1,
                qvMed20: indicators4h[sym].qvMed20[prev4h],
                ema20: indicators4h[sym].ema20[prev4h],
                atr20: indicators4h[sym].atr20[prev4h],
                premStat: indicators4h[sym].premStats[prev4h],
              })),
            });

            let opened = 0;
            for (const c of cands) {
              if (opened >= slotsFree) break;
              if (openSyms.has(c.symbol)) continue;
              const openPx = priceAt4hOpen(c.symbol);
              if (openPx <= 0) continue;

              const tierLev = resolveUtaTierLeverage(
                c.symbol,
                cfg.leverageTierPrimary,
                cfg.leverageTierSecondary
              );
              const sizing = computePyramidUnitSize({
                sleeveEquityUsdt: eq4h * cfg.weight,
                entryPrice: openPx,
                atr20: c.atr20,
                slAtrMult: cfg.slAtrMult,
                slMinPct: cfg.slMinPct,
                slMaxPct: cfg.slMaxPct,
                unitIndex: 1,
                unitRiskPct: cfg.pyramidUnitRiskPcts[0],
                tierLeverage: tierLev,
                marginMode: 'CROSS',
                instrument: getInstrument(c.symbol, openPx),
              });
              if (sizing.rejectedReason || sizing.qty <= 0) continue;

              const fee = sizing.notionalUsdt * tradeFeeRate;
              usdtCash -= fee;
              totalTradingFees += fee;
              activePositions.push({
                id: `flshz25-${c.symbol}-${idx4h}`,
                sleeveId: 'FLSH_Z25',
                symbol: c.symbol,
                side: 'LONG',
                marginMode: 'CROSS',
                units: 1,
                qty: sizing.qty,
                avgEntryPrice: openPx,
                lastAddPrice: openPx,
                stopLoss: sizing.stopLoss,
                takeProfit: null,
                isolatedLiqPrice: null,
                marginUsdt: sizing.marginUsdt,
                effectiveLeverage: sizing.effectiveLeverage,
                entryTime: barOpenTime,
                entryDayIndex: d,
                cumulativeFundingUsdt: 0,
                entryFeesUsdt: fee,
              });
              openSyms.add(c.symbol);
              opened += 1;
            }
          }
        }

        // B3. Stop-first intrabar checks on 4H bar `idx4h`
        for (let p = activePositions.length - 1; p >= 0; p -= 1) {
          const pos = activePositions[p];
          if (
            pos.sleeveId !== 'TREND_L' &&
            pos.sleeveId !== 'FLSH_R2' &&
            pos.sleeveId !== 'FLSH_Z25'
          ) {
            continue;
          }
          const bar = dataset.bars4hBySymbol[pos.symbol]?.[idx4h];
          if (!bar) continue;
          const res = resolveIntrabarExitStopFirst({
            side: pos.side,
            barOpen: bar.open,
            barHigh: bar.high,
            barLow: bar.low,
            stopLoss: pos.stopLoss,
            takeProfit: pos.takeProfit,
            isolatedLiqPrice: pos.isolatedLiqPrice,
          });
          if (res.triggered && res.fillPrice !== null && res.exitReason) {
            closePosition(p, res.fillPrice, bar.closeTime, res.exitReason);
          }
        }
      }
    }

    // =========================================================================
    // C. END-OF-DAY EQUITY MARK-TO-MARKET
    // =========================================================================
    const priceAtDayClose = (sym: string): number =>
      dataset.bars1dBySymbol[sym]?.[d]?.close ?? 0;
    const eodEquity = Math.max(1, computeCurrentEquity(priceAtDayClose));
    const eodBtcPx = priceAtDayClose('BTCUSDT');
    const spotVal = spotBtcQty * eodBtcPx;
    const perpGross = activePositions.reduce(
      (acc, pos) => acc + pos.qty * priceAtDayClose(pos.symbol),
      0
    );
    const grossRatio = (spotVal + perpGross) / eodEquity;
    grossLevSum += grossRatio;
    if (grossRatio > maxGrossLev) maxGrossLev = grossRatio;
    dailyPointCount += 1;

    if (eodEquity > peakEquity) peakEquity = eodEquity;
    const ddPct = peakEquity > 0 ? ((eodEquity - peakEquity) / peakEquity) * 100 : 0;
    if (ddPct < maxDrawdownPct) maxDrawdownPct = ddPct;

    if (lastEquity > 0) {
      dailyReturns.push(eodEquity / lastEquity - 1);
    }
    lastEquity = eodEquity;

    if (!yearlyStartEquity.has(utcYear)) {
      yearlyStartEquity.set(utcYear, eodEquity);
    }
    yearlyEndEquity.set(utcYear, eodEquity);

    equityCurve.push({
      timestamp: dayOpenMs,
      dateUtc,
      equityUsdt: Number(eodEquity.toFixed(2)),
      usdtCashUsdt: Number(usdtCash.toFixed(2)),
      spotBtcValueUsdt: Number(spotVal.toFixed(2)),
      grossExposureRatio: Number(grossRatio.toFixed(3)),
      drawdownPct: Number(ddPct.toFixed(2)),
      dailyBorrowInterestUsdt: dailyCosts.dailyBorrowInterestUsdt,
      dailyRebalFeeUsdt: dailyCosts.rebalanceFeeUsdt,
    });
  }

  // Mark remaining open positions at final close for unrealized attribution
  const lastDayIdx = dataset.timestamps1d.length - 1;
  const finalBtcClose = dataset.bars1dBySymbol['BTCUSDT'][lastDayIdx].close;
  const finalEquity = Math.max(
    1,
    computeCurrentEquity((sym) => dataset.bars1dBySymbol[sym]?.[lastDayIdx]?.close ?? 0)
  );

  // Include unrealized Spot BTC MtM in SPOT_BTC attribution
  const unrealizedSpotPnl = spotBtcQty * finalBtcClose - spotBtcCostBasis;
  sleeveStats.SPOT_BTC.grossPnl += unrealizedSpotPnl;
  sleeveStats.SPOT_BTC.netPnl += unrealizedSpotPnl;

  const totalReturnPct = ((finalEquity - initialEquity) / initialEquity) * 100;
  const elapsedYears = Math.max(1 / 365, (dataset.timestamps1d[lastDayIdx] - simStartMs) / (365 * ONE_DAY_MS));
  const cagrPct =
    finalEquity > 0 && initialEquity > 0
      ? (Math.pow(finalEquity / initialEquity, 1 / elapsedYears) - 1) * 100
      : -100;

  let sharpe = 0;
  if (dailyReturns.length > 2) {
    const mean = dailyReturns.reduce((a, b) => a + b, 0) / dailyReturns.length;
    const variance =
      dailyReturns.reduce((a, b) => a + (b - mean) * (b - mean), 0) / dailyReturns.length;
    const std = Math.sqrt(variance);
    sharpe = std > 1e-9 ? (mean / std) * Math.sqrt(365) : 0;
  }

  let positiveYears = 0;
  for (const [yr, startEq] of yearlyStartEquity.entries()) {
    const endEq = yearlyEndEquity.get(yr) ?? startEq;
    if (endEq >= startEq) positiveYears += 1;
  }

  const winsTotal = closedTrades.filter((t) => t.netPnlUsdt > 0).length;
  const winRatePct = closedTrades.length > 0 ? (winsTotal / closedTrades.length) * 100 : 0;

  const sleeveAttribution: UtaPortfolioSleeveAttribution[] = ALL_SLEEVE_IDS.map((id) => {
    const cfg = spec.sleeves[id];
    const st = sleeveStats[id];
    return {
      sleeveId: id,
      code: cfg.code,
      weight: cfg.weight,
      enabled: cfg.enabled,
      tradeCount: st.trades,
      winRatePct: st.trades > 0 ? Number(((st.wins / st.trades) * 100).toFixed(1)) : 0,
      grossPnlUsdt: Number(st.grossPnl.toFixed(2)),
      feesUsdt: Number(st.fees.toFixed(2)),
      fundingUsdt: Number(st.funding.toFixed(2)),
      netPnlUsdt: Number(st.netPnl.toFixed(2)),
      contributionPct: Number(((st.netPnl / initialEquity) * 100).toFixed(2)),
    };
  });

  const enabledSleeves = ALL_SLEEVE_IDS.filter((id) => spec.sleeves[id].enabled);
  const metrics: UtaLabMetrics = {
    initialEquityUsdt: Number(initialEquity.toFixed(2)),
    finalEquityUsdt: Number(finalEquity.toFixed(2)),
    totalReturnPct: Number(totalReturnPct.toFixed(2)),
    cagrPct: Number(cagrPct.toFixed(2)),
    sharpe: Number(sharpe.toFixed(2)),
    maxDrawdownPct: Number(maxDrawdownPct.toFixed(2)),
    totalTrades: closedTrades.length,
    winRatePct: Number(winRatePct.toFixed(1)),
    totalRebalanceFeesUsdt: Number(totalRebalFees.toFixed(2)),
    totalTradingFeesUsdt: Number(totalTradingFees.toFixed(2)),
    totalBorrowInterestUsdt: Number(totalBorrowInterest.toFixed(2)),
    totalFundingUsdt: Number(totalFunding.toFixed(2)),
    avgGrossLeverage:
      dailyPointCount > 0 ? Number((grossLevSum / dailyPointCount).toFixed(2)) : 0,
    maxGrossLeverage: Number(maxGrossLev.toFixed(2)),
    rebalanceCount,
    shortCapTriggers,
    positiveYears,
    totalYears: yearlyStartEquity.size,
  };

  const completedAt = Date.now();
  return {
    id: runId,
    name:
      input.name?.trim() ||
      `BY_FULL_INV_D (${computeEnabledGrossTarget(spec).toFixed(2)}x · ${days}d)`,
    status: 'COMPLETED',
    createdAt,
    completedAt,
    days,
    initialEquityUsdt: metrics.initialEquityUsdt,
    finalEquityUsdt: metrics.finalEquityUsdt,
    totalReturnPct: metrics.totalReturnPct,
    cagrPct: metrics.cagrPct,
    sharpe: metrics.sharpe,
    maxDrawdownPct: metrics.maxDrawdownPct,
    totalTrades: metrics.totalTrades,
    enabledSleeves,
    metrics,
    sleeveAttribution,
    equityCurve,
    trades: closedTrades.slice(-250).reverse(),
    errorText: null,
  };
}
