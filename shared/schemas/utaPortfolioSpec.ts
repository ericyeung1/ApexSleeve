import { z } from 'zod';

export const UTA_PORTFOLIO_SCHEMA_VERSION = 'apexsleeve.portfolio.v1' as const;
export const UTA_DEFAULT_STRATEGY_SLUG = 'bybit_uta_full7' as const;
export const UTA_DEFAULT_STRATEGY_NAME =
  'Bybit UTA 7-Engine L+S Portfolio (BY_FULL_INV_D)' as const;
export const UTA_DEFAULT_RUN_ID = '20261229_BYBIT_UTA_FULL7_DAILY_SAVED' as const;
export const PROTECTED_LIVE_RUN_ID = '20261226_IDLS_V2_BTC_NEUTRAL_Q_SAVED' as const;

export const UtaPortfolioModeSchema = z.enum(['BACKTEST_ONLY', 'PAPER', 'TESTNET', 'DEMO', 'LIVE']);
export type UtaPortfolioMode = z.infer<typeof UtaPortfolioModeSchema>;

export const UtaLabDataSourceModeSchema = z.enum(['BYBIT_REAL', 'SYNTHETIC_DEMO']);
export type UtaLabDataSourceMode = z.infer<typeof UtaLabDataSourceModeSchema>;

export const UtaSleeveIdSchema = z.enum([
  'TREND_L',
  'FLSH_R2',
  'FLSH_Z25',
  'IDLS_V3',
  'PFADE',
  'XS_14D',
  'SPOT_BTC',
]);
export type UtaSleeveId = z.infer<typeof UtaSleeveIdSchema>;

export const UtaMarginModeSchema = z.enum(['ISOLATED', 'CROSS', 'SPOT']);
export type UtaMarginMode = z.infer<typeof UtaMarginModeSchema>;

export const UtaSleeveDirectionSchema = z.enum(['LONG', 'SHORT', 'LONG_SHORT', 'SPOT_LONG']);
export type UtaSleeveDirection = z.infer<typeof UtaSleeveDirectionSchema>;

export const UtaTimeframeSchema = z.enum(['4H', '1D']);
export type UtaTimeframe = z.infer<typeof UtaTimeframeSchema>;

export const UtaSleeveWarningSchema = z
  .object({
    severity: z.enum(['WARNING', 'CRITICAL']),
    code: z.string().min(1).max(64),
    label: z.string().min(1).max(160),
    detail: z.string().min(1).max(400),
  })
  .strict();
export type UtaSleeveWarning = z.infer<typeof UtaSleeveWarningSchema>;

const UtaSleeveBaseSchema = z.object({
  id: UtaSleeveIdSchema,
  code: z.string().min(1).max(40),
  displayName: z.string().min(1).max(100),
  enabled: z.boolean(),
  weight: z.number().min(0).max(3.0),
  timeframe: UtaTimeframeSchema,
  direction: UtaSleeveDirectionSchema,
  marginMode: UtaMarginModeSchema,
  hasPerCoinSl: z.boolean(),
  warnings: z.array(UtaSleeveWarningSchema).default([]),
});

export const TrendLSleeveConfigSchema = UtaSleeveBaseSchema.extend({
  id: z.literal('TREND_L'),
  topNByQvMed20: z.number().int().min(1).max(50).default(5),
  minQvMed20Usdt: z.number().min(0).default(10_000_000),
  minAgeBars: z.number().int().min(1).default(120),
  maxSlots: z.number().int().min(1).max(10).default(2),
  btcEmaPeriod: z.number().int().min(10).max(400).default(100),
  btcEmaRisingLookbackBars: z.number().int().min(1).max(50).default(5),
  donchianPeriod: z.number().int().min(5).max(200).default(34),
  coinEmaPeriod: z.number().int().min(10).max(400).default(100),
  entryPremAvg6Max: z.number().default(0),
  pyramidUnitRiskPcts: z
    .tuple([z.number().positive(), z.number().positive(), z.number().positive(), z.number().positive()])
    .default([0.2, 0.5, 1.2, 18.0]),
  pyramidAddAtrStep: z.number().positive().default(0.5),
  /** Local to UTA portfolio engine ONLY; never alters global BotConfigSchema maxLeverage: 25 */
  leverageTierPrimary: z.number().min(1).max(50).default(28),
  leverageTierSecondary: z.number().min(1).max(50).default(22),
  isolatedMarginCapPct: z.number().min(1).max(100).default(12),
  mmr: z.number().min(0.001).max(0.1).default(0.005),
  probeMmrBufferMult: z.number().min(1.0).max(5.0).default(1.2),
  slAtrMult: z.number().positive().default(3.0),
  slMinPct: z.number().min(0.1).max(50).default(1.0),
  slMaxPct: z.number().min(1).max(80).default(25.0),
  superTrendAtrPeriod: z.number().int().min(5).max(100).default(20),
  superTrendMultiplier: z.number().positive().default(3.4),
  exitPremAvg6Min: z.number().default(0.0012), // +12 bps
  exitCoinEmaPeriod: z.number().int().min(5).max(100).default(20),
})
  .strict()
  .refine((v) => v.slMinPct <= v.slMaxPct, {
    message: 'slMinPct must be <= slMaxPct',
    path: ['slMinPct'],
  });
export type TrendLSleeveConfig = z.infer<typeof TrendLSleeveConfigSchema>;

export const FlshR2SleeveConfigSchema = UtaSleeveBaseSchema.extend({
  id: z.literal('FLSH_R2'),
  topNByQvMed20: z.number().int().min(1).max(50).default(10),
  minQvMed20Usdt: z.number().min(0).default(10_000_000),
  minAgeBars: z.number().int().min(1).default(120),
  maxSlots: z.number().int().min(1).max(10).default(3),
  premLowThreshold: z.number().default(-0.0015), // -0.15%
  premLowWindowBars: z.number().int().min(1).max(12).default(3),
  minClosePositionInBar: z.number().min(0).max(1).default(0.55),
  coinEmaPeriod: z.number().int().min(5).max(100).default(20),
  btcEmaPeriod: z.number().int().min(20).max(400).default(200),
  pyramidUnitRiskPcts: z
    .tuple([z.number().positive(), z.number().positive(), z.number().positive(), z.number().positive()])
    .default([1.5, 2.2, 3.0, 3.8]),
  pyramidAddAtrStep: z.number().positive().default(0.5),
  leverageTierPrimary: z.number().min(1).max(25).default(10),
  leverageTierSecondary: z.number().min(1).max(25).default(8),
  slAtrMult: z.number().positive().default(3.0),
  slMinPct: z.number().min(0.1).max(50).default(1.0),
  slMaxPct: z.number().min(1).max(80).default(25.0),
  superTrendAtrPeriod: z.number().int().min(5).max(100).default(20),
  superTrendMultiplier: z.number().positive().default(3.4),
  exitPremAvg6Min: z.number().default(0.001), // +0.10%
})
  .strict()
  .refine((v) => v.slMinPct <= v.slMaxPct, {
    message: 'slMinPct must be <= slMaxPct',
    path: ['slMinPct'],
  });
export type FlshR2SleeveConfig = z.infer<typeof FlshR2SleeveConfigSchema>;

export const FlshZ25SleeveConfigSchema = UtaSleeveBaseSchema.extend({
  id: z.literal('FLSH_Z25'),
  topNByQvMed20: z.number().int().min(1).max(50).default(10),
  minQvMed20Usdt: z.number().min(0).default(10_000_000),
  minAgeBars: z.number().int().min(1).default(120),
  maxSlots: z.number().int().min(1).max(10).default(3),
  premZ540EntryThreshold: z.number().default(-2.5),
  premZ540WindowBars: z.number().int().min(1).max(12).default(3),
  premZLookbackBars: z.number().int().min(30).max(1000).default(540),
  minClosePositionInBar: z.number().min(0).max(1).default(0.55),
  coinEmaPeriod: z.number().int().min(5).max(100).default(20),
  btcEmaPeriod: z.number().int().min(20).max(400).default(200),
  pyramidUnitRiskPcts: z
    .tuple([z.number().positive(), z.number().positive(), z.number().positive(), z.number().positive()])
    .default([3.0, 4.4, 6.0, 7.6]),
  pyramidAddAtrStep: z.number().positive().default(0.5),
  leverageTierPrimary: z.number().min(1).max(25).default(18),
  leverageTierSecondary: z.number().min(1).max(25).default(14),
  slAtrMult: z.number().positive().default(3.0),
  slMinPct: z.number().min(0.1).max(50).default(1.0),
  slMaxPct: z.number().min(1).max(80).default(25.0),
  superTrendAtrPeriod: z.number().int().min(5).max(100).default(20),
  superTrendMultiplier: z.number().positive().default(3.4),
  exitPremZ540Min: z.number().default(2.0),
  exitCoinEmaPeriod: z.number().int().min(5).max(100).default(20),
})
  .strict()
  .refine((v) => v.slMinPct <= v.slMaxPct, {
    message: 'slMinPct must be <= slMaxPct',
    path: ['slMinPct'],
  });
export type FlshZ25SleeveConfig = z.infer<typeof FlshZ25SleeveConfigSchema>;

export const IdlsV3SleeveConfigSchema = UtaSleeveBaseSchema.extend({
  id: z.literal('IDLS_V3'),
  minDailyQvUsdt: z.number().min(0).default(10_000_000),
  minAgeDays: z.number().int().min(1).default(5),
  maxSpreadBps: z.number().positive().default(10),
  excludeBtc: z.boolean().default(true),
  maxSlots: z.number().int().min(1).max(30).default(10),
  slotWeightPct: z.number().min(1).max(100).default(10),
  btcRet24hMin: z.number().default(0),
  emaFastPeriod: z.number().int().min(5).max(100).default(20),
  emaSlowPeriod: z.number().int().min(10).max(200).default(50),
  minFunding24hRate: z.number().default(-0.0025), // -0.25%/d
  slPct: z.number().positive().default(20), // +20% adverse for short
  tpPct: z.number().positive().default(35), // -35% favorable for short
  maxHoldDays: z.number().int().min(1).max(90).default(21),
  forceExitFunding24hRate: z.number().default(-0.005), // < -0.50%/d
  live1hFundingBleedExitPct: z.number().default(-2.0), // <= -2.0%
}).strict();
export type IdlsV3SleeveConfig = z.infer<typeof IdlsV3SleeveConfigSchema>;

export const PfadeSleeveConfigSchema = UtaSleeveBaseSchema.extend({
  id: z.literal('PFADE'),
  minDailyQvUsdt: z.number().min(0).default(5_000_000),
  minAgeDays: z.number().int().min(1).default(5),
  excludeBtc: z.boolean().default(true),
  maxSlots: z.number().int().min(1).max(30).default(10),
  slotWeightPct: z.number().min(1).max(100).default(10),
  pumpRatioMin: z.number().positive().default(0.8), // hi_7d / prev_lo_7d - 1 >= +80%
  ret1dMax: z.number().default(-0.05), // ret_1d < -5%
  closeMaxOfHi7d: z.number().min(0.1).max(1).default(0.85), // cl <= 0.85 * hi_7d
  btcRet24hMin: z.number().default(0),
  minFunding24hRate: z.number().default(-0.0025),
  slPct: z.number().positive().default(25), // +25%
  tpPct: z.number().positive().default(40), // -40%
  maxHoldDays: z.number().int().min(1).max(90).default(21),
  forceExitFunding24hRate: z.number().default(-0.005),
  live1hFundingBleedExitPct: z.number().default(-2.0),
}).strict();
export type PfadeSleeveConfig = z.infer<typeof PfadeSleeveConfigSchema>;

export const Xs14dSleeveConfigSchema = UtaSleeveBaseSchema.extend({
  id: z.literal('XS_14D'),
  minMed7dQvUsdt: z.number().min(0).default(10_000_000),
  minAgeDays: z.number().int().min(1).default(30),
  rebalanceEveryDays: z.number().int().min(1).max(30).default(3),
  rankLookbackDays: z.number().int().min(2).max(90).default(14),
  stdFloor: z.number().positive().default(0.01),
  longTopN: z.number().int().min(1).max(20).default(5),
  shortBottomN: z.number().int().min(1).max(20).default(5),
  longLegShare: z.number().min(0).max(1).default(0.5),
  shortLegShare: z.number().min(0).max(1).default(0.5),
  excludeBtcFromShort: z.boolean().default(true),
  skipShortFunding24hBelow: z.number().default(-0.004), // < -0.40%/d
}).strict();
export type Xs14dSleeveConfig = z.infer<typeof Xs14dSleeveConfigSchema>;

export const SpotBtcSleeveConfigSchema = UtaSleeveBaseSchema.extend({
  id: z.literal('SPOT_BTC'),
  symbol: z.literal('BTCUSDT').default('BTCUSDT'),
  perpFundingRate: z.number().default(0),
}).strict();
export type SpotBtcSleeveConfig = z.infer<typeof SpotBtcSleeveConfigSchema>;

export const UtaAltcoinShortCapConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    activateAboveEquityUsdt: z.number().min(0).default(5_000_000),
    maxNotionalPerSlotUsdt: z.number().min(1_000).default(350_000),
  })
  .strict();
export type UtaAltcoinShortCapConfig = z.infer<typeof UtaAltcoinShortCapConfigSchema>;

export const UtaSubaccountBindingSchema = z
  .object({
    dedicatedSubaccountId: z.string().trim().max(120).default(''),
    subaccountLabel: z.string().trim().max(120).default(''),
    bybitUid: z.string().trim().max(80).default(''),
    linkedApexAccountId: z.string().trim().max(120).nullable().default(null),
    apiKeyMasked: z.string().trim().max(80).default(''),
    hasStoredCredentials: z.boolean().default(false),
    recvWindow: z.number().int().min(1000).max(60000).default(5000),
    boundAt: z.number().int().nullable().default(null),
  })
  .strict();
export type UtaSubaccountBinding = z.infer<typeof UtaSubaccountBindingSchema>;

export const UtaBenchmarkMetadataSchema = z
  .object({
    dataSource: z.string(),
    startDate: z.string(),
    endDate: z.string(),
    startEquityUsdt: z.number().positive(),
    finalEquityUsdt: z.number().positive(),
    cagrPct: z.number(),
    sharpe: z.number(),
    maxDrawdownPct: z.number(),
    positiveYearsLabel: z.string(),
    referenceBundlePath: z.string(),
  })
  .strict();
export type UtaBenchmarkMetadata = z.infer<typeof UtaBenchmarkMetadataSchema>;

export const UtaPortfolioSpecSchema = z
  .object({
    schemaVersion: z.literal(UTA_PORTFOLIO_SCHEMA_VERSION),
    strategySlug: z.string().min(1).max(80),
    strategyName: z.string().min(1).max(160),
    runId: z.string().min(1).max(120),
    mode: UtaPortfolioModeSchema.default('BACKTEST_ONLY'),
    enabled: z.boolean().default(false),
    rebalanceScheduleUtc: z.literal('00:00').default('00:00'),
    grossTargetLeverage: z.number().min(0).max(10).default(3.3),
    rebalanceFeeBps: z.number().min(0).max(100).default(10),
    usdtBorrowAprPct: z.number().min(0).max(100).default(12),
    altcoinShortCapacityCap: UtaAltcoinShortCapConfigSchema,
    subaccount: UtaSubaccountBindingSchema,
    sleeves: z
      .object({
        TREND_L: TrendLSleeveConfigSchema,
        FLSH_R2: FlshR2SleeveConfigSchema,
        FLSH_Z25: FlshZ25SleeveConfigSchema,
        IDLS_V3: IdlsV3SleeveConfigSchema,
        PFADE: PfadeSleeveConfigSchema,
        XS_14D: Xs14dSleeveConfigSchema,
        SPOT_BTC: SpotBtcSleeveConfigSchema,
      })
      .strict(),
    benchmark: UtaBenchmarkMetadataSchema,
  })
  .strict()
  .refine(
    (spec) => {
      const enabledSum = Object.values(spec.sleeves).reduce(
        (acc, sleeve) => acc + (sleeve.enabled ? sleeve.weight : 0),
        0
      );
      return enabledSum <= 10.0 + 1e-9;
    },
    {
      message: 'Sum of enabled sleeve weights must not exceed 10.0',
      path: ['sleeves'],
    }
  );
export type UtaPortfolioSpec = z.infer<typeof UtaPortfolioSpecSchema>;

export const UpdateUtaConfigPatchSchema = z
  .object({
    mode: UtaPortfolioModeSchema.optional(),
    enabled: z.boolean().optional(),
    rebalanceFeeBps: z.number().min(0).max(100).optional(),
    usdtBorrowAprPct: z.number().min(0).max(100).optional(),
    probeMmrBufferMult: z.number().min(1.0).max(5.0).optional(),
    altcoinShortCapacityCap: UtaAltcoinShortCapConfigSchema.partial().optional(),
    sleeveToggles: z.partialRecord(UtaSleeveIdSchema, z.boolean()).optional(),
    sleeveWeights: z.partialRecord(UtaSleeveIdSchema, z.number().min(0).max(3.0)).optional(),
    confirmationText: z.string().max(120).optional(),
  })
  .strict()
  .refine(
    (patch) => {
      if (!patch.sleeveWeights || !patch.sleeveToggles) return true;
      const allSevenPresent = UtaSleeveIdSchema.options.every(
        (id) =>
          typeof patch.sleeveWeights?.[id] === 'number' &&
          typeof patch.sleeveToggles?.[id] === 'boolean'
      );
      if (!allSevenPresent) return true;
      let enabledSum = 0;
      for (const id of UtaSleeveIdSchema.options) {
        if (!patch.sleeveToggles[id]) continue;
        enabledSum += patch.sleeveWeights[id] ?? 0;
      }
      return enabledSum <= 10.0 + 1e-9;
    },
    {
      message: 'Sum of enabled sleeve weights must not exceed 10.0',
      path: ['sleeveWeights'],
    }
  );
export type UpdateUtaConfigPatch = z.infer<typeof UpdateUtaConfigPatchSchema>;

export const BindUtaSubaccountInputSchema = z
  .object({
    dedicatedSubaccountId: z.string().trim().max(120).optional().default(''),
    subaccountLabel: z.string().trim().max(120).optional().default(''),
    bybitUid: z.string().trim().max(80).optional().default(''),
    linkedApexAccountId: z.string().trim().max(120).nullable().optional().default(null),
    useLinkedAccountCredentials: z.boolean().optional().default(false),
    apiKey: z.string().trim().min(6).max(200).optional(),
    apiSecret: z.string().trim().min(6).max(200).optional(),
    recvWindow: z.number().int().min(1000).max(60000).optional().default(5000),
  })
  .strict()
  .refine((v) => Boolean(v.apiKey) === Boolean(v.apiSecret), {
    message: 'apiKey and apiSecret must both be provided together or both omitted',
    path: ['apiSecret'],
  })
  .refine(
    (v) => Boolean(v.linkedApexAccountId) || (v.dedicatedSubaccountId.length >= 2 && v.subaccountLabel.length >= 2),
    {
      message:
        'Provide dedicatedSubaccountId and subaccountLabel (min 2 chars each), or select an eligible existing account',
      path: ['dedicatedSubaccountId'],
    }
  );
export type BindUtaSubaccountInput = z.input<typeof BindUtaSubaccountInputSchema>;

export const UtaLabRunRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    initialEquityUsdt: z.number().min(100).max(100_000_000).default(2000),
    days: z.number().int().min(30).max(730).default(180),
    rebalanceFeeBps: z.number().min(0).max(100).optional(),
    usdtBorrowAprPct: z.number().min(0).max(100).optional(),
    dataSourceMode: UtaLabDataSourceModeSchema.default('BYBIT_REAL'),
    symbols: z
      .array(
        z
          .string()
          .trim()
          .regex(/^[A-Z0-9]{2,20}USDT$/i, 'Symbol must be a valid USDT perpetual symbol')
      )
      .max(30)
      .optional(),
    useLiveBybitPremFetch: z.boolean().default(false),
    seed: z.number().int().min(1).max(2_147_483_647).default(20261229),
  })
  .strict();
export type UtaLabRunRequest = z.infer<typeof UtaLabRunRequestSchema>;

export const UtaFlattenRequestSchema = z
  .object({
    includeSpotBtc: z.boolean().optional().default(false),
  })
  .strict();
export type UtaFlattenRequest = z.infer<typeof UtaFlattenRequestSchema>;

export interface UtaPortfolioSleeveAttribution {
  sleeveId: UtaSleeveId;
  code: string;
  weight: number;
  enabled: boolean;
  tradeCount: number;
  winRatePct: number;
  grossPnlUsdt: number;
  feesUsdt: number;
  fundingUsdt: number;
  netPnlUsdt: number;
  contributionPct: number;
}

export interface UtaLabEquityPoint {
  timestamp: number;
  dateUtc: string;
  equityUsdt: number;
  usdtCashUsdt: number;
  spotBtcValueUsdt: number;
  grossExposureRatio: number;
  drawdownPct: number;
  dailyBorrowInterestUsdt: number;
  dailyRebalFeeUsdt: number;
}

export interface UtaLabTradeRecord {
  id: string;
  sleeveId: UtaSleeveId;
  symbol: string;
  side: 'LONG' | 'SHORT';
  marginMode: UtaMarginMode;
  units: number;
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  notionalUsdt: number;
  effectiveLeverage: number;
  grossPnlUsdt: number;
  feesUsdt: number;
  fundingUsdt: number;
  netPnlUsdt: number;
  exitReason: string;
}

export interface UtaLabMetrics {
  initialEquityUsdt: number;
  finalEquityUsdt: number;
  totalReturnPct: number;
  cagrPct: number;
  sharpe: number;
  maxDrawdownPct: number;
  totalTrades: number;
  winRatePct: number;
  totalRebalanceFeesUsdt: number;
  totalTradingFeesUsdt: number;
  totalBorrowInterestUsdt: number;
  totalFundingUsdt: number;
  avgGrossLeverage: number;
  maxGrossLeverage: number;
  rebalanceCount: number;
  shortCapTriggers: number;
  positiveYears: number;
  totalYears: number;
  bankrupt?: boolean;
}

export interface UtaLabRunSummary {
  id: string;
  name: string;
  status: 'COMPLETED' | 'FAILED';
  dataSourceMode: UtaLabDataSourceMode;
  dataSourceNote: string;
  createdAt: number;
  completedAt: number;
  days: number;
  initialEquityUsdt: number;
  finalEquityUsdt: number;
  totalReturnPct: number;
  cagrPct: number;
  sharpe: number;
  maxDrawdownPct: number;
  totalTrades: number;
  enabledSleeves: UtaSleeveId[];
}

export interface UtaLabRunDetail extends UtaLabRunSummary {
  metrics: UtaLabMetrics;
  sleeveAttribution: UtaPortfolioSleeveAttribution[];
  equityCurve: UtaLabEquityPoint[];
  trades: UtaLabTradeRecord[];
  errorText: string | null;
  specSnapshot?: UtaPortfolioSpec;
}

export interface UtaPortfolioPosition {
  id: string;
  sleeveId: UtaSleeveId;
  symbol: string;
  side: 'LONG' | 'SHORT';
  marginMode: UtaMarginMode;
  units: number;
  qty: number;
  entryPrice: number;
  lastAddPrice?: number;
  markPrice: number;
  stopLoss: number | null;
  takeProfit: number | null;
  isolatedLiqPrice?: number | null;
  notionalUsdt: number;
  marginUsdt: number;
  effectiveLeverage: number;
  unrealizedPnlUsdt: number;
  cumulativeFundingUsdt: number;
  openedAt: number;
  entryDayUtc?: string;
  holdDays?: number;
  orderId?: string | null;
}

export interface UtaPortfolioLogEntry {
  id: number;
  timestamp: number;
  level: 'INFO' | 'WARN' | 'ERROR' | 'RISK';
  component: string;
  message: string;
}

export interface UtaFlattenResult {
  ok: boolean;
  mode: UtaPortfolioMode;
  subaccountId: string;
  ordersCancelled: boolean;
  closedPositions: Array<{
    symbol: string;
    side: 'LONG' | 'SHORT';
    qty: number;
    orderId: string | null;
  }>;
  spotBtcAction: 'KEPT' | 'SOLD' | 'NONE';
  spotBtcQty: number;
  errors: string[];
  timestamp: number;
}

export interface UtaPortfolioStateResponse {
  spec: UtaPortfolioSpec;
  computedGrossTarget: number;
  runtime: {
    active: boolean;
    mode: UtaPortfolioMode;
    schedulerRunning: boolean;
    liveClientConnected: boolean;
    encryptionKeyConfigured: boolean;
    lastEvaluatedAt: number | null;
    lastRebalanceDateUtc: string | null;
    last4hClosedBarMs: number | null;
    last1dClosedBarMs: number | null;
    lastLiveReconcileAt: number | null;
    paperEquityUsdt: number;
    paperUsdtCashUsdt: number;
    paperSpotBtcQty: number;
    premCacheSymbols: number;
    premCacheBars: number;
    premServiceIdle: boolean;
    lastTickAt?: number | null;
    lastSuccessTickAt?: number | null;
    lastTickStatus?: 'OK' | 'ERROR' | 'SKIPPED' | null;
    lastTickError?: string | null;
    consecutiveTickErrors?: number;
    recentErrorCount1h?: number;
    hasUsableCredentials?: boolean;
  };
  safetyWarnings: Array<{
    severity: 'WARNING' | 'CRITICAL';
    title: string;
    message: string;
  }>;
  positions: UtaPortfolioPosition[];
  recentRuns: UtaLabRunSummary[];
  recentLogs: UtaPortfolioLogEntry[];
  actionCount?: number;
  availableSubaccounts: Array<{
    id: string;
    name: string;
    mode: string;
    bybitUid: string;
    blockedReason: string | null;
    hasCredentials?: boolean;
    apiKeyMasked?: string;
  }>;
}

export type UtaActionCategory =
  | 'SCAN'
  | 'ENTRY'
  | 'PYRAMID_ADD'
  | 'EXIT'
  | 'SKIPPED'
  | 'REBALANCE'
  | 'RISK'
  | 'CONFIG';

export type UtaActionOutcome =
  | 'EXECUTED'
  | 'SCANNED'
  | 'SKIPPED'
  | 'HOLD'
  | 'BLOCKED'
  | 'FAILED';

export interface UtaScannedCoinItem {
  symbol: string;
  sleeveId?: UtaSleeveId | null;
  rank?: number | null;
  price?: number | null;
  metricLabel?: string | null;
  turnoverUsdt?: number | null;
  decision: string;
  reason?: string;
}

export interface UtaActionRecord {
  id: number;
  timestamp: number;
  mode: UtaPortfolioMode;
  sleeveId: UtaSleeveId | 'PORTFOLIO';
  timeframe: '4H' | '1D' | '1H' | 'INTRABAR' | null;
  category: UtaActionCategory;
  actionType: string;
  outcome: UtaActionOutcome;
  symbol: string | null;
  side: 'LONG' | 'SHORT' | null;
  summary: string;
  scannedCount: number;
  passedCount: number;
  symbolsScanned: string[];
  scannedCoins: UtaScannedCoinItem[];
  details: Record<string, unknown> | null;
}

export interface UtaActionStats {
  totalEvents: number;
  scansCount: number;
  entriesCount: number;
  exitsCount: number;
  skippedCount: number;
  rebalancesCount: number;
  riskCount: number;
  uniqueCoinsScanned: number;
  lastActionAt: number | null;
}

export interface UtaActionHistoryResponse {
  total: number;
  stats: UtaActionStats;
  actions: UtaActionRecord[];
}

export function computeEnabledGrossTarget(spec: UtaPortfolioSpec): number {
  const sum = Object.values(spec.sleeves).reduce(
    (acc, sleeve) => (sleeve.enabled ? acc + sleeve.weight : acc),
    0
  );
  return Number(sum.toFixed(4));
}

export function createDefaultUtaPortfolioSpec(): UtaPortfolioSpec {
  return UtaPortfolioSpecSchema.parse({
    schemaVersion: UTA_PORTFOLIO_SCHEMA_VERSION,
    strategySlug: UTA_DEFAULT_STRATEGY_SLUG,
    strategyName: UTA_DEFAULT_STRATEGY_NAME,
    runId: UTA_DEFAULT_RUN_ID,
    mode: 'BACKTEST_ONLY',
    enabled: false,
    rebalanceScheduleUtc: '00:00',
    grossTargetLeverage: 3.3,
    rebalanceFeeBps: 10,
    usdtBorrowAprPct: 12,
    altcoinShortCapacityCap: {
      enabled: true,
      activateAboveEquityUsdt: 5_000_000,
      maxNotionalPerSlotUsdt: 350_000,
    },
    subaccount: {
      dedicatedSubaccountId: '',
      subaccountLabel: '',
      bybitUid: '',
      linkedApexAccountId: null,
      apiKeyMasked: '',
      hasStoredCredentials: false,
      recvWindow: 5000,
      boundAt: null,
    },
    sleeves: {
      TREND_L: {
        id: 'TREND_L',
        code: 'I12_180p',
        displayName: 'Trend_L (I12_180p)',
        enabled: true,
        weight: 0.85,
        timeframe: '4H',
        direction: 'LONG',
        marginMode: 'ISOLATED',
        hasPerCoinSl: true,
        warnings: [],
        topNByQvMed20: 5,
        minQvMed20Usdt: 10_000_000,
        minAgeBars: 120,
        maxSlots: 2,
        btcEmaPeriod: 100,
        btcEmaRisingLookbackBars: 5,
        donchianPeriod: 34,
        coinEmaPeriod: 100,
        entryPremAvg6Max: 0,
        pyramidUnitRiskPcts: [0.2, 0.5, 1.2, 18.0],
        pyramidAddAtrStep: 0.5,
        leverageTierPrimary: 28,
        leverageTierSecondary: 22,
        isolatedMarginCapPct: 12,
        mmr: 0.005,
        probeMmrBufferMult: 1.2,
        slAtrMult: 3.0,
        slMinPct: 1.0,
        slMaxPct: 25.0,
        superTrendAtrPeriod: 20,
        superTrendMultiplier: 3.4,
        exitPremAvg6Min: 0.0012,
        exitCoinEmaPeriod: 20,
      },
      FLSH_R2: {
        id: 'FLSH_R2',
        code: 'FLSH_R2',
        displayName: 'FLSH_R2 (Premium Flush)',
        enabled: true,
        weight: 0.15,
        timeframe: '4H',
        direction: 'LONG',
        marginMode: 'CROSS',
        hasPerCoinSl: true,
        warnings: [
          {
            severity: 'WARNING',
            code: 'CROSS_MARGIN',
            label: 'CROSS margin sleeve',
            detail: 'Uses shared UTA cross margin collateral with 4-unit pyramiding (10x/8x).',
          },
        ],
        topNByQvMed20: 10,
        minQvMed20Usdt: 10_000_000,
        minAgeBars: 120,
        maxSlots: 3,
        premLowThreshold: -0.0015,
        premLowWindowBars: 3,
        minClosePositionInBar: 0.55,
        coinEmaPeriod: 20,
        btcEmaPeriod: 200,
        pyramidUnitRiskPcts: [1.5, 2.2, 3.0, 3.8],
        pyramidAddAtrStep: 0.5,
        leverageTierPrimary: 10,
        leverageTierSecondary: 8,
        slAtrMult: 3.0,
        slMinPct: 1.0,
        slMaxPct: 25.0,
        superTrendAtrPeriod: 20,
        superTrendMultiplier: 3.4,
        exitPremAvg6Min: 0.001,
      },
      FLSH_Z25: {
        id: 'FLSH_Z25',
        code: 'FLSH_Z25',
        displayName: 'FLSH_Z25 (Premium Z-Score Flush)',
        enabled: true,
        weight: 0.15,
        timeframe: '4H',
        direction: 'LONG',
        marginMode: 'CROSS',
        hasPerCoinSl: true,
        warnings: [
          {
            severity: 'CRITICAL',
            code: 'SMALL_SAMPLE_NEGATIVE_IS',
            label: 'Small sample (n=37, negative IS -8.6%)',
            detail:
              'Historical sample size is small (n=37) with negative in-sample return (-8.6%); monitor weight or toggle off if desired.',
          },
        ],
        topNByQvMed20: 10,
        minQvMed20Usdt: 10_000_000,
        minAgeBars: 120,
        maxSlots: 3,
        premZ540EntryThreshold: -2.5,
        premZ540WindowBars: 3,
        premZLookbackBars: 540,
        minClosePositionInBar: 0.55,
        coinEmaPeriod: 20,
        btcEmaPeriod: 200,
        pyramidUnitRiskPcts: [3.0, 4.4, 6.0, 7.6],
        pyramidAddAtrStep: 0.5,
        leverageTierPrimary: 18,
        leverageTierSecondary: 14,
        slAtrMult: 3.0,
        slMinPct: 1.0,
        slMaxPct: 25.0,
        superTrendAtrPeriod: 20,
        superTrendMultiplier: 3.4,
        exitPremZ540Min: 2.0,
        exitCoinEmaPeriod: 20,
      },
      IDLS_V3: {
        id: 'IDLS_V3',
        code: 'tp35',
        displayName: 'IDLS-v3 (tp35)',
        enabled: true,
        weight: 0.95,
        timeframe: '1D',
        direction: 'SHORT',
        marginMode: 'CROSS',
        hasPerCoinSl: true,
        warnings: [
          {
            severity: 'WARNING',
            code: 'CROSS_MARGIN',
            label: 'CROSS margin short sleeve',
            detail: 'Uses CROSS margin across up to 10 altcoin short slots (10% each, SL +20% / TP -35%).',
          },
        ],
        minDailyQvUsdt: 10_000_000,
        minAgeDays: 5,
        maxSpreadBps: 10,
        excludeBtc: true,
        maxSlots: 10,
        slotWeightPct: 10,
        btcRet24hMin: 0,
        emaFastPeriod: 20,
        emaSlowPeriod: 50,
        minFunding24hRate: -0.0025,
        slPct: 20,
        tpPct: 35,
        maxHoldDays: 21,
        forceExitFunding24hRate: -0.005,
        live1hFundingBleedExitPct: -2.0,
      },
      PFADE: {
        id: 'PFADE',
        code: '80_bg0',
        displayName: 'PFADE (80_bg0)',
        enabled: true,
        weight: 0.35,
        timeframe: '1D',
        direction: 'SHORT',
        marginMode: 'CROSS',
        hasPerCoinSl: true,
        warnings: [
          {
            severity: 'CRITICAL',
            code: 'BINANCE_2021_DRAWDOWN',
            label: 'Lost -84.4% in 2021 on Binance proxy',
            detail:
              'Extreme parabolic short-squeeze regimes caused a -84.4% drawdown in 2021 on the Binance proxy dataset. Uses CROSS margin.',
          },
        ],
        minDailyQvUsdt: 5_000_000,
        minAgeDays: 5,
        excludeBtc: true,
        maxSlots: 10,
        slotWeightPct: 10,
        pumpRatioMin: 0.8,
        ret1dMax: -0.05,
        closeMaxOfHi7d: 0.85,
        btcRet24hMin: 0,
        minFunding24hRate: -0.0025,
        slPct: 25,
        tpPct: 40,
        maxHoldDays: 21,
        forceExitFunding24hRate: -0.005,
        live1hFundingBleedExitPct: -2.0,
      },
      XS_14D: {
        id: 'XS_14D',
        code: 'XS_14d',
        displayName: 'XS_14d (Cross-Sectional L/S)',
        enabled: true,
        weight: 0.35,
        timeframe: '1D',
        direction: 'LONG_SHORT',
        marginMode: 'CROSS',
        hasPerCoinSl: false,
        warnings: [
          {
            severity: 'WARNING',
            code: 'NO_PER_COIN_SL',
            label: 'No per-coin stop-loss',
            detail:
              'Rebalances Long Top-5 / Short Bottom-5 every 3 UTC days on CROSS margin without per-coin stop-losses.',
          },
        ],
        minMed7dQvUsdt: 10_000_000,
        minAgeDays: 30,
        rebalanceEveryDays: 3,
        rankLookbackDays: 14,
        stdFloor: 0.01,
        longTopN: 5,
        shortBottomN: 5,
        longLegShare: 0.5,
        shortLegShare: 0.5,
        excludeBtcFromShort: true,
        skipShortFunding24hBelow: -0.004,
      },
      SPOT_BTC: {
        id: 'SPOT_BTC',
        code: 'Spot BTC',
        displayName: 'Spot BTC Collateral',
        enabled: true,
        weight: 0.5,
        timeframe: '1D',
        direction: 'SPOT_LONG',
        marginMode: 'SPOT',
        hasPerCoinSl: false,
        warnings: [
          {
            severity: 'WARNING',
            code: 'NO_PER_COIN_SL',
            label: 'No per-coin stop-loss',
            detail: 'Holds Spot BTCUSDT as UTA collateral (0% perp funding) with no stop-loss.',
          },
        ],
        symbol: 'BTCUSDT',
        perpFundingRate: 0,
      },
    },
    benchmark: {
      dataSource: 'Pure Bybit V5',
      startDate: '2020-11-06',
      endDate: '2026-12-25',
      startEquityUsdt: 2000,
      finalEquityUsdt: 26_507_742,
      cagrPct: 370.2,
      sharpe: 2.42,
      maxDrawdownPct: -48.9,
      positiveYearsLabel: '7/7 pos yrs',
      referenceBundlePath:
        'benchmarks/bybit_uta_full7/20261229_BYBIT_UTA_FULL7_DAILY_SAVED',
    },
  });
}

/**
 * Produces a portable, schema-validated `apexsleeve.portfolio.v1` strategy spec safe
 * for archival or sharing. Always strips subaccount bindings, API key metadata, and
 * LIVE runtime flags while reflecting optional sleeve toggle/weight overrides.
 */
export function buildPortableUtaPortfolioExport(
  spec: UtaPortfolioSpec,
  overrides?: {
    sleeveToggles?: Partial<Record<UtaSleeveId, boolean>>;
    sleeveWeights?: Partial<Record<UtaSleeveId, number>>;
  }
): UtaPortfolioSpec {
  const nextSleeves: UtaPortfolioSpec['sleeves'] = {
    TREND_L: {
      ...spec.sleeves.TREND_L,
      enabled: overrides?.sleeveToggles?.TREND_L ?? spec.sleeves.TREND_L.enabled,
      weight: overrides?.sleeveWeights?.TREND_L ?? spec.sleeves.TREND_L.weight,
    },
    FLSH_R2: {
      ...spec.sleeves.FLSH_R2,
      enabled: overrides?.sleeveToggles?.FLSH_R2 ?? spec.sleeves.FLSH_R2.enabled,
      weight: overrides?.sleeveWeights?.FLSH_R2 ?? spec.sleeves.FLSH_R2.weight,
    },
    FLSH_Z25: {
      ...spec.sleeves.FLSH_Z25,
      enabled: overrides?.sleeveToggles?.FLSH_Z25 ?? spec.sleeves.FLSH_Z25.enabled,
      weight: overrides?.sleeveWeights?.FLSH_Z25 ?? spec.sleeves.FLSH_Z25.weight,
    },
    IDLS_V3: {
      ...spec.sleeves.IDLS_V3,
      enabled: overrides?.sleeveToggles?.IDLS_V3 ?? spec.sleeves.IDLS_V3.enabled,
      weight: overrides?.sleeveWeights?.IDLS_V3 ?? spec.sleeves.IDLS_V3.weight,
    },
    PFADE: {
      ...spec.sleeves.PFADE,
      enabled: overrides?.sleeveToggles?.PFADE ?? spec.sleeves.PFADE.enabled,
      weight: overrides?.sleeveWeights?.PFADE ?? spec.sleeves.PFADE.weight,
    },
    XS_14D: {
      ...spec.sleeves.XS_14D,
      enabled: overrides?.sleeveToggles?.XS_14D ?? spec.sleeves.XS_14D.enabled,
      weight: overrides?.sleeveWeights?.XS_14D ?? spec.sleeves.XS_14D.weight,
    },
    SPOT_BTC: {
      ...spec.sleeves.SPOT_BTC,
      enabled: overrides?.sleeveToggles?.SPOT_BTC ?? spec.sleeves.SPOT_BTC.enabled,
      weight: overrides?.sleeveWeights?.SPOT_BTC ?? spec.sleeves.SPOT_BTC.weight,
    },
  };

  const portable: UtaPortfolioSpec = {
    ...spec,
    mode: 'BACKTEST_ONLY',
    enabled: false,
    grossTargetLeverage: Number(
      computeEnabledGrossTarget({ ...spec, sleeves: nextSleeves }).toFixed(4)
    ),
    subaccount: {
      dedicatedSubaccountId: '',
      subaccountLabel: '',
      bybitUid: '',
      linkedApexAccountId: null,
      apiKeyMasked: '',
      hasStoredCredentials: false,
      recvWindow: spec.subaccount.recvWindow ?? 5000,
      boundAt: null,
    },
    sleeves: nextSleeves,
  };

  return UtaPortfolioSpecSchema.parse(portable);
}

/**
 * Generates a safe attachment filename for exported UTA portfolio JSON specs.
 */
export function formatUtaExportFilename(
  spec: Pick<UtaPortfolioSpec, 'strategySlug' | 'runId'>
): string {
  const cleanSlug = spec.strategySlug.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'uta_portfolio';
  const cleanRun = spec.runId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'export';
  return `${cleanSlug}.${cleanRun}.portfolio.json`;
}

