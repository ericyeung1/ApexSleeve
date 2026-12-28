import { z } from 'zod';

export const STRATEGY_SPEC_SCHEMA_VERSION = 'apexsleeve.strategy.v1' as const;

export const MAX_AST_DEPTH = 10;
export const MAX_AST_NODES = 128;
export const MAX_INDICATORS = 32;
export const MAX_SYMBOLS = 1500;

export const StrategyTimeframeSchema = z.enum(['1H', '2H', '4H', '12H', '1D']);
export type StrategyTimeframe = z.infer<typeof StrategyTimeframeSchema>;

export const StrategySymbolModeSchema = z.enum(['FIXED', 'DYNAMIC_TOP_N']);
export type StrategySymbolMode = z.infer<typeof StrategySymbolModeSchema>;

export const StrategyRankBySchema = z.enum([
  'NONE',
  'QUOTE_VOL',
  'QV_LOW_ATR',
  'RS_ATR',
  'MOMENTUM',
  'LOSER_RET_24H',
]);
export type StrategyRankBy = z.infer<typeof StrategyRankBySchema>;

export const IndicatorSourceSchema = z.enum(['self', 'btc']);
export type IndicatorSource = z.infer<typeof IndicatorSourceSchema>;

export const PriceFieldSchema = z.enum([
  'open',
  'high',
  'low',
  'close',
  'volume',
  'quote_vol',
]);
export type PriceField = z.infer<typeof PriceFieldSchema>;

export const OhlcFieldSchema = z.enum(['open', 'high', 'low', 'close']);
export type OhlcField = z.infer<typeof OhlcFieldSchema>;

export const StrategyOrderModeSchema = z.enum([
  'MARKET',
  'POST_ONLY_LIMIT',
  'POST_ONLY_CHASE',
  'TWAP_SLICE',
]);
export type StrategyOrderMode = z.infer<typeof StrategyOrderModeSchema>;

export const BacktestRefSchema = z
  .object({
    runId: z.string().trim().min(1).max(120),
    cagr: z.number().finite().nullable().optional(),
    sharpe: z.number().finite().nullable().optional(),
    maxDrawdownPct: z.number().finite().nullable().optional(),
    winRatePct: z.number().finite().nullable().optional(),
    profitFactor: z.number().finite().nullable().optional(),
    worstTradePct: z.number().finite().nullable().optional(),
  })
  .strict();
export type BacktestRef = z.infer<typeof BacktestRefSchema>;

export const StrategyUniverseSchema = z
  .object({
    timeframe: StrategyTimeframeSchema,
    symbolMode: StrategySymbolModeSchema,
    symbols: z
      .array(z.string().trim().regex(/^[A-Z0-9]{2,20}USDT$/, 'Symbol must be an uppercase USDT pair (e.g. BTCUSDT)'))
      .max(MAX_SYMBOLS)
      .default([]),
    benchmarkSymbol: z
      .string()
      .trim()
      .regex(/^[A-Z0-9]{2,20}USDT$/, 'Benchmark symbol must be an uppercase USDT pair')
      .default('BTCUSDT'),
    topN: z.number().int().min(1).max(200).nullable().optional(),
    minDailyQuoteVolumeUsdt: z.number().finite().min(0).max(1e12).nullable().optional(),
    minListingAgeDays: z.number().int().min(0).max(3650).nullable().optional(),
    maxSpreadBps: z.number().finite().min(0.1).max(500).nullable().optional(),
    excludeTradFi: z.boolean().optional(),
    minHistoryBars: z.number().int().min(10).max(2000).default(200),
    maxConcurrentPositions: z.number().int().min(1).max(50).default(4),
    rankBy: StrategyRankBySchema.default('NONE'),
  })
  .strict();
export type StrategyUniverse = z.infer<typeof StrategyUniverseSchema>;

const PeriodSchema = z.number().int().min(1).max(500);
const PositiveMultSchema = z.number().finite().min(0.1).max(20);

export const IndicatorDefinitionSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('EMA'),
      period: PeriodSchema,
      source: IndicatorSourceSchema.default('self'),
      field: OhlcFieldSchema.default('close'),
    })
    .strict(),
  z
    .object({
      type: z.literal('SMA'),
      period: PeriodSchema,
      source: IndicatorSourceSchema.default('self'),
      field: OhlcFieldSchema.default('close'),
    })
    .strict(),
  z
    .object({
      type: z.literal('ATR'),
      period: PeriodSchema,
      source: IndicatorSourceSchema.default('self'),
    })
    .strict(),
  z
    .object({
      type: z.literal('ATRPCT'),
      period: PeriodSchema,
      source: IndicatorSourceSchema.default('self'),
    })
    .strict(),
  z
    .object({
      type: z.literal('DONCHIAN_HIGH'),
      period: PeriodSchema,
      source: IndicatorSourceSchema.default('self'),
    })
    .strict(),
  z
    .object({
      type: z.literal('DONCHIAN_LOW'),
      period: PeriodSchema,
      source: IndicatorSourceSchema.default('self'),
    })
    .strict(),
  z
    .object({
      type: z.literal('KELTNER_UPPER'),
      period: PeriodSchema,
      atrPeriod: PeriodSchema.optional(),
      multiplier: PositiveMultSchema,
      source: IndicatorSourceSchema.default('self'),
    })
    .strict(),
  z
    .object({
      type: z.literal('KELTNER_LOWER'),
      period: PeriodSchema,
      atrPeriod: PeriodSchema.optional(),
      multiplier: PositiveMultSchema,
      source: IndicatorSourceSchema.default('self'),
    })
    .strict(),
  z
    .object({
      type: z.literal('SUPERTREND'),
      period: PeriodSchema,
      multiplier: PositiveMultSchema,
      source: IndicatorSourceSchema.default('self'),
    })
    .strict(),
  z
    .object({
      type: z.literal('SUPERTREND_DIR'),
      period: PeriodSchema,
      multiplier: PositiveMultSchema,
      source: IndicatorSourceSchema.default('self'),
    })
    .strict(),
  z
    .object({
      type: z.literal('RSI'),
      period: PeriodSchema,
      source: IndicatorSourceSchema.default('self'),
    })
    .strict(),
  z
    .object({
      type: z.literal('ROC'),
      period: PeriodSchema,
      source: IndicatorSourceSchema.default('self'),
    })
    .strict(),
  z
    .object({
      type: z.literal('QUOTE_VOL'),
      period: PeriodSchema,
      source: IndicatorSourceSchema.default('self'),
    })
    .strict(),
  z
    .object({
      type: z.literal('FUNDING_AVG'),
      period: PeriodSchema,
      source: IndicatorSourceSchema.default('self'),
    })
    .strict(),
]);
export type IndicatorDefinition = z.infer<typeof IndicatorDefinitionSchema>;

export const IndicatorNameKeySchema = z
  .string()
  .regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,47}$/, 'Indicator key must be alphanumeric/underscore (max 48 chars)');

export type NumericExpr =
  | { kind: 'const'; value: number }
  | { kind: 'price'; field: PriceField; source?: IndicatorSource; offset?: number }
  | { kind: 'indicator'; name: string; offset?: number }
  | {
      kind: 'op';
      op: 'add' | 'sub' | 'mul' | 'div' | 'max' | 'min';
      left: NumericExpr;
      right: NumericExpr;
    }
  | { kind: 'unary'; op: 'log1p'; arg: NumericExpr };

export const NumericExprSchema: z.ZodType<NumericExpr> = z.lazy(() =>
  z.union([
    z
      .object({
        kind: z.literal('const'),
        value: z.number().finite(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('price'),
        field: PriceFieldSchema,
        source: IndicatorSourceSchema.optional(),
        offset: z.number().int().min(0).max(50).optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('indicator'),
        name: IndicatorNameKeySchema,
        offset: z.number().int().min(0).max(50).optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('op'),
        op: z.enum(['add', 'sub', 'mul', 'div', 'max', 'min']),
        left: NumericExprSchema,
        right: NumericExprSchema,
      })
      .strict(),
    z
      .object({
        kind: z.literal('unary'),
        op: z.literal('log1p'),
        arg: NumericExprSchema,
      })
      .strict(),
  ])
);

export type BoolExpr =
  | { op: 'all'; conditions: BoolExpr[] }
  | { op: 'any'; conditions: BoolExpr[] }
  | { op: 'not'; condition: BoolExpr }
  | {
      op: 'gt' | 'gte' | 'lt' | 'lte' | 'eq' | 'crosses_above' | 'crosses_below';
      left: NumericExpr;
      right: NumericExpr;
    };

export const BoolExprSchema: z.ZodType<BoolExpr> = z.lazy(() =>
  z.union([
    z
      .object({
        op: z.literal('all'),
        conditions: z.array(BoolExprSchema).min(1).max(16),
      })
      .strict(),
    z
      .object({
        op: z.literal('any'),
        conditions: z.array(BoolExprSchema).min(1).max(16),
      })
      .strict(),
    z
      .object({
        op: z.literal('not'),
        condition: BoolExprSchema,
      })
      .strict(),
    z
      .object({
        op: z.enum(['gt', 'gte', 'lt', 'lte', 'eq', 'crosses_above', 'crosses_below']),
        left: NumericExprSchema,
        right: NumericExprSchema,
      })
      .strict(),
  ])
);

export const DirectionalBoolRuleSchema = z
  .object({
    long: BoolExprSchema.nullable().default(null),
    short: BoolExprSchema.nullable().default(null),
  })
  .strict();
export type DirectionalBoolRule = z.infer<typeof DirectionalBoolRuleSchema>;

export const StrategyFiltersSchema = z
  .object({
    maxAtrPct: z.number().finite().min(0.1).max(100).nullable().optional(),
    fundingCap8h: z.number().finite().min(0).max(5).nullable().optional(),
    cooldownBarsAfterStop: z.number().int().min(0).max(100).default(0),
    /** Signed trailing-24h summed funding threshold (decimal fraction, e.g. -0.0025 = -0.25%/d) below which new entries are skipped */
    minFunding24hSkipEntry: z.number().finite().min(-0.5).max(0.5).nullable().optional(),
    /** Signed trailing-24h summed funding threshold (decimal fraction, e.g. -0.0050 = -0.50%/d) below which open positions force-exit */
    minFunding24hForceExit: z.number().finite().min(-0.5).max(0.5).nullable().optional(),
    /** Cumulative position funding bleed % threshold (e.g. -2.0 for -2.0%) that triggers auto-exit when fundingIntervalHour == 1 */
    funding1hBleedExitPct: z.number().finite().min(-50).max(0).nullable().optional(),
    /** Whether STOP_LOSS / TAKE_PROFIT triggers directional re-entry lockout until signal resets (default true) */
    reentryLockoutAfterStop: z.boolean().optional(),
  })
  .strict();
export type StrategyFilters = z.infer<typeof StrategyFiltersSchema>;

export const StrategyRulesSchema = z
  .object({
    regimeGate: DirectionalBoolRuleSchema.default({ long: null, short: null }),
    entry: DirectionalBoolRuleSchema,
    exit: DirectionalBoolRuleSchema.default({ long: null, short: null }),
    filters: StrategyFiltersSchema.default({ cooldownBarsAfterStop: 0 }),
  })
  .strict();
export type StrategyRules = z.infer<typeof StrategyRulesSchema>;

export const PyramidingConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    maxUnits: z.number().int().min(1).max(10).default(1),
    stepR: z.number().finite().min(0.25).max(10).default(1.0),
    unitRiskSchedulePct: z.array(z.number().finite().min(0.1).max(25)).max(10).default([]),
    ratchetToPrevUnitEntry: z.boolean().default(false),
    combinedPlannedSlCapPct: z.number().finite().min(0.1).max(25).nullable().default(null),
  })
  .strict();
export type PyramidingConfig = z.infer<typeof PyramidingConfigSchema>;

export const StrategySizingModeSchema = z.enum(['RISK_PCT', 'FIXED_NOTIONAL_PCT']);
export type StrategySizingMode = z.infer<typeof StrategySizingModeSchema>;

export const SpotCollateralRebalanceFreqSchema = z.enum(['MONTHLY', 'QUARTERLY', 'NONE']);
export type SpotCollateralRebalanceFreq = z.infer<typeof SpotCollateralRebalanceFreqSchema>;

export const SpotCollateralOverlaySchema = z
  .object({
    enabled: z.boolean().default(false),
    symbol: z
      .string()
      .trim()
      .regex(/^[A-Z0-9]{2,20}USDT$/, 'Spot collateral symbol must be an uppercase USDT pair (e.g. BTCUSDT)')
      .default('BTCUSDT'),
    targetWeight: z.number().finite().min(0).max(1).default(1.0),
    rebalanceFreq: SpotCollateralRebalanceFreqSchema.default('MONTHLY'),
    /** Annualized borrow APR (%) applied to negative USDT cash debt (default 8% in Strategy Lab) */
    usdtBorrowAprPct: z.number().finite().min(0).max(100).optional(),
    /** Collateral haircut (%) applied to Spot BTC margin value for UTA checks (default 0% in Strategy Lab) */
    btcHaircutPct: z.number().finite().min(0).max(50).optional(),
    /** Spot rebalance fee in bps (defaults to Strategy Lab taker fee when omitted) */
    spotFeeBps: z.number().finite().min(0).max(200).optional(),
  })
  .strict();
export type SpotCollateralOverlay = z.infer<typeof SpotCollateralOverlaySchema>;

export const BacktestDefaultsSchema = z
  .object({
    startDate: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'startDate must be YYYY-MM-DD')
      .nullable()
      .optional(),
    endDate: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'endDate must be YYYY-MM-DD')
      .nullable()
      .optional(),
    initialEquityUsdt: z.number().finite().min(100).max(1e9).optional(),
    feeBpsMaker: z.number().finite().min(0).max(200).optional(),
    feeBpsTaker: z.number().finite().min(0).max(200).optional(),
    slippageBps: z.number().finite().min(0).max(500).optional(),
    stopLossSlippageBps: z.number().finite().min(0).max(500).optional(),
    includeFunding: z.boolean().optional(),
    exitFillTiming: z.enum(['NEXT_BAR_OPEN', 'SAME_BAR_CLOSE']).optional(),
  })
  .strict();
export type BacktestDefaults = z.infer<typeof BacktestDefaultsSchema>;

export const StrategyRiskSchema = z
  .object({
    sizingMode: StrategySizingModeSchema.default('RISK_PCT'),
    slotNotionalPct: z.number().finite().min(0.5).max(100).nullable().optional(),
    riskPerTradePct: z.number().finite().min(0.1).max(25),
    maxLeverage: z.number().finite().min(1).max(25),
    maxGrossLeverageCap: z.number().finite().min(1).max(25),
    slMode: z.enum(['FIXED_PCT', 'ATR_PCT']),
    slFixedPct: z.number().finite().min(0.2).max(50).nullable().optional(),
    slAtrMultiplier: z.number().finite().min(0.25).max(15),
    slMinPct: z.number().finite().min(0.1).max(50),
    slMaxPct: z.number().finite().min(0.5).max(60),
    tpRMultiple: z.number().finite().min(0.5).max(50).nullable(),
    trailingStop: z.enum(['NONE', 'ATR', 'SUPERTREND']),
    maxHoldBars: z.number().int().min(1).max(365).nullable().optional(),
    pyramiding: PyramidingConfigSchema.default({
      enabled: false,
      maxUnits: 1,
      stepR: 1.0,
      unitRiskSchedulePct: [],
      ratchetToPrevUnitEntry: false,
      combinedPlannedSlCapPct: null,
    }),
    marginMode: z.enum(['CROSS', 'ISOLATED']),
    isolatedMarginCapPct: z.number().finite().min(0.5).max(100).nullable(),
    orderMode: StrategyOrderModeSchema.default('POST_ONLY_LIMIT'),
    maxDailyDrawdownPct: z.number().finite().min(1).max(50).nullable().optional(),
    disableDrawdownAutoFlatten: z.boolean().optional(),
  })
  .strict();
export type StrategyRisk = z.infer<typeof StrategyRiskSchema>;

export const StrategySpecSchema = z
  .object({
    schemaVersion: z.literal(STRATEGY_SPEC_SCHEMA_VERSION),
    id: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9._-]{2,80}$/, 'Strategy id must be 2–80 chars (letters, numbers, ., _, -)'),
    name: z.string().trim().min(2).max(100),
    description: z.string().trim().max(1000).default(''),
    author: z.string().trim().min(1).max(100).default('ApexSleeve User'),
    createdAt: z.string().trim().min(4).max(64),
    tags: z.array(z.string().trim().min(1).max(32)).max(16).default([]),
    backtestRef: BacktestRefSchema.optional(),
    universe: StrategyUniverseSchema,
    indicators: z.record(IndicatorNameKeySchema, IndicatorDefinitionSchema),
    rules: StrategyRulesSchema,
    risk: StrategyRiskSchema,
    spotCollateralOverlay: SpotCollateralOverlaySchema.optional(),
    backtestDefaults: BacktestDefaultsSchema.optional(),
  })
  .strict();
export type StrategySpec = z.infer<typeof StrategySpecSchema>;

export const CustomStrategySummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  version: z.string(),
  description: z.string(),
  author: z.string(),
  tags: z.array(z.string()),
  timeframe: StrategyTimeframeSchema,
  symbolMode: StrategySymbolModeSchema,
  symbols: z.array(z.string()),
  riskPerTradePct: z.number(),
  maxLeverage: z.number(),
  marginMode: z.enum(['CROSS', 'ISOLATED']),
  isolatedMarginCapPct: z.number().nullable(),
  backtestRef: BacktestRefSchema.optional(),
  active: z.boolean(),
  valid: z.boolean(),
  lastError: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type CustomStrategySummary = z.infer<typeof CustomStrategySummarySchema>;

export interface StrategySemanticIssue {
  path: string;
  message: string;
}

function inspectNumericExpr(
  expr: NumericExpr,
  indicatorKeys: Set<string>,
  path: string,
  depth: number,
  counter: { nodes: number },
  issues: StrategySemanticIssue[]
): void {
  counter.nodes += 1;
  if (depth > MAX_AST_DEPTH) {
    issues.push({ path, message: `Expression exceeds maximum AST depth (${MAX_AST_DEPTH})` });
    return;
  }
  if (counter.nodes > MAX_AST_NODES) {
    issues.push({ path, message: `Strategy rules exceed maximum AST node count (${MAX_AST_NODES})` });
    return;
  }

  switch (expr.kind) {
    case 'const':
    case 'price':
      return;
    case 'indicator':
      if (!indicatorKeys.has(expr.name)) {
        issues.push({
          path: `${path}.name`,
          message: `Unknown indicator reference "${expr.name}"`,
        });
      }
      return;
    case 'unary':
      inspectNumericExpr(expr.arg, indicatorKeys, `${path}.arg`, depth + 1, counter, issues);
      return;
    case 'op':
      inspectNumericExpr(expr.left, indicatorKeys, `${path}.left`, depth + 1, counter, issues);
      inspectNumericExpr(expr.right, indicatorKeys, `${path}.right`, depth + 1, counter, issues);
      return;
  }
}

function inspectBoolExpr(
  expr: BoolExpr | null | undefined,
  indicatorKeys: Set<string>,
  path: string,
  depth: number,
  counter: { nodes: number },
  issues: StrategySemanticIssue[]
): void {
  if (!expr) return;
  counter.nodes += 1;
  if (depth > MAX_AST_DEPTH) {
    issues.push({ path, message: `Boolean rule exceeds maximum AST depth (${MAX_AST_DEPTH})` });
    return;
  }
  if (counter.nodes > MAX_AST_NODES) {
    issues.push({ path, message: `Strategy rules exceed maximum AST node count (${MAX_AST_NODES})` });
    return;
  }

  switch (expr.op) {
    case 'all':
    case 'any':
      expr.conditions.forEach((child, idx) =>
        inspectBoolExpr(child, indicatorKeys, `${path}.conditions[${idx}]`, depth + 1, counter, issues)
      );
      return;
    case 'not':
      inspectBoolExpr(expr.condition, indicatorKeys, `${path}.condition`, depth + 1, counter, issues);
      return;
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
    case 'eq':
    case 'crosses_above':
    case 'crosses_below':
      inspectNumericExpr(expr.left, indicatorKeys, `${path}.left`, depth + 1, counter, issues);
      inspectNumericExpr(expr.right, indicatorKeys, `${path}.right`, depth + 1, counter, issues);
      return;
  }
}

/**
 * Validates semantic invariants that go beyond structural Zod typing:
 * indicator references, AST depth/node bounds, stop-loss ordering,
 * universe requirements, and entry rule presence.
 */
export function validateStrategySpecSemantics(spec: StrategySpec): StrategySemanticIssue[] {
  const issues: StrategySemanticIssue[] = [];
  const indicatorEntries = Object.entries(spec.indicators);

  if (indicatorEntries.length > MAX_INDICATORS) {
    issues.push({
      path: 'indicators',
      message: `At most ${MAX_INDICATORS} indicators are allowed per strategy`,
    });
  }

  const indicatorKeys = new Set(Object.keys(spec.indicators));

  if (spec.universe.symbolMode === 'FIXED' && spec.universe.symbols.length === 0) {
    issues.push({
      path: 'universe.symbols',
      message: 'FIXED symbolMode requires at least one symbol in universe.symbols',
    });
  }

  if (spec.universe.symbolMode === 'DYNAMIC_TOP_N' && (!spec.universe.topN || spec.universe.topN < 1)) {
    issues.push({
      path: 'universe.topN',
      message: 'DYNAMIC_TOP_N symbolMode requires topN >= 1',
    });
  }

  if (!spec.rules.entry.long && !spec.rules.entry.short) {
    issues.push({
      path: 'rules.entry',
      message: 'At least one entry rule (long or short) must be defined',
    });
  }

  if (spec.risk.slMinPct >= spec.risk.slMaxPct) {
    issues.push({
      path: 'risk.slMinPct',
      message: `slMinPct (${spec.risk.slMinPct}) must be strictly less than slMaxPct (${spec.risk.slMaxPct})`,
    });
  }

  if (spec.risk.slMode === 'FIXED_PCT') {
    if (spec.risk.slFixedPct === null || spec.risk.slFixedPct === undefined) {
      issues.push({
        path: 'risk.slFixedPct',
        message: 'slFixedPct is required when slMode is FIXED_PCT',
      });
    } else if (spec.risk.slFixedPct < spec.risk.slMinPct || spec.risk.slFixedPct > spec.risk.slMaxPct) {
      issues.push({
        path: 'risk.slFixedPct',
        message: `slFixedPct (${spec.risk.slFixedPct}) must be within [slMinPct, slMaxPct]`,
      });
    }
  }

  if (spec.risk.sizingMode === 'FIXED_NOTIONAL_PCT') {
    if (spec.risk.slotNotionalPct === null || spec.risk.slotNotionalPct === undefined) {
      issues.push({
        path: 'risk.slotNotionalPct',
        message: 'slotNotionalPct is required when sizingMode is FIXED_NOTIONAL_PCT',
      });
    }
  }

  if (
    spec.risk.sizingMode !== 'FIXED_NOTIONAL_PCT' &&
    spec.risk.marginMode !== 'CROSS' &&
    spec.risk.maxGrossLeverageCap < spec.risk.maxLeverage
  ) {
    issues.push({
      path: 'risk.maxGrossLeverageCap',
      message: `maxGrossLeverageCap (${spec.risk.maxGrossLeverageCap}) cannot be lower than maxLeverage (${spec.risk.maxLeverage})`,
    });
  }

  const skipFunding = spec.rules.filters.minFunding24hSkipEntry;
  const forceFunding = spec.rules.filters.minFunding24hForceExit;
  if (
    skipFunding !== null &&
    skipFunding !== undefined &&
    forceFunding !== null &&
    forceFunding !== undefined &&
    forceFunding > skipFunding
  ) {
    issues.push({
      path: 'rules.filters.minFunding24hForceExit',
      message: `minFunding24hForceExit (${forceFunding}) must be <= minFunding24hSkipEntry (${skipFunding})`,
    });
  }

  if (spec.risk.pyramiding.enabled && spec.risk.pyramiding.unitRiskSchedulePct.length > 0) {
    const sumRisk = spec.risk.pyramiding.unitRiskSchedulePct.reduce((acc, v) => acc + v, 0);
    if (
      spec.risk.pyramiding.combinedPlannedSlCapPct !== null &&
      sumRisk > spec.risk.pyramiding.combinedPlannedSlCapPct + 1e-6
    ) {
      issues.push({
        path: 'risk.pyramiding.unitRiskSchedulePct',
        message: `Sum of unitRiskSchedulePct (${sumRisk.toFixed(2)}%) exceeds combinedPlannedSlCapPct (${spec.risk.pyramiding.combinedPlannedSlCapPct}%)`,
      });
    }
  }

  const counter = { nodes: 0 };
  inspectBoolExpr(spec.rules.regimeGate.long, indicatorKeys, 'rules.regimeGate.long', 1, counter, issues);
  inspectBoolExpr(spec.rules.regimeGate.short, indicatorKeys, 'rules.regimeGate.short', 1, counter, issues);
  inspectBoolExpr(spec.rules.entry.long, indicatorKeys, 'rules.entry.long', 1, counter, issues);
  inspectBoolExpr(spec.rules.entry.short, indicatorKeys, 'rules.entry.short', 1, counter, issues);
  inspectBoolExpr(spec.rules.exit.long, indicatorKeys, 'rules.exit.long', 1, counter, issues);
  inspectBoolExpr(spec.rules.exit.short, indicatorKeys, 'rules.exit.short', 1, counter, issues);

  return issues;
}

export interface ParsedStrategyValidationResult {
  valid: boolean;
  spec?: StrategySpec;
  errors: StrategySemanticIssue[];
}

export function parseAndValidateStrategySpec(raw: unknown): ParsedStrategyValidationResult {
  const parsed = StrategySpecSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      valid: false,
      errors: parsed.error.issues.map((issue) => ({
        path: issue.path.length > 0 ? issue.path.join('.') : 'root',
        message: issue.message,
      })),
    };
  }

  const semanticIssues = validateStrategySpecSemantics(parsed.data);
  if (semanticIssues.length > 0) {
    return {
      valid: false,
      errors: semanticIssues,
    };
  }

  return {
    valid: true,
    spec: parsed.data,
    errors: [],
  };
}

/**
 * Generates the champion D34/ST3.4 ISO 1% Hard-Cap strategy as a validated
 * declarative StrategySpec matching built-in Engine C (DONCHIAN_SUPERTREND).
 */
export function buildD34St34Iso1PctExampleSpec(): StrategySpec {
  return {
    schemaVersion: STRATEGY_SPEC_SCHEMA_VERSION,
    id: 'd34-st34-iso-1pct-v1',
    name: 'D34/ST3.4 ISO 1% Hard-Cap',
    description:
      'Causal 34-bar Donchian breakout gated by Supertrend(14, 3.4) and BTC EMA(200) regime alignment, with strict 1% isolated risk/margin hard-cap sizing.',
    author: 'ApexSleeve Quant',
    createdAt: '2026-01-15T00:00:00.000Z',
    tags: ['donchian', 'supertrend', 'isolated', 'hard-cap', '4H'],
    backtestRef: {
      runId: 'd34_st34_iso1pct_champion',
      cagr: 64.2,
      sharpe: 2.18,
      maxDrawdownPct: 11.4,
      winRatePct: 48.5,
      profitFactor: 2.04,
      worstTradePct: -1.05,
    },
    universe: {
      timeframe: '4H',
      symbolMode: 'FIXED',
      symbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'DOGEUSDT'],
      benchmarkSymbol: 'BTCUSDT',
      topN: null,
      minDailyQuoteVolumeUsdt: 25_000_000,
      minHistoryBars: 220,
      maxConcurrentPositions: 4,
      rankBy: 'QV_LOW_ATR',
    },
    indicators: {
      donchianHigh34: { type: 'DONCHIAN_HIGH', period: 34, source: 'self' },
      donchianLow34: { type: 'DONCHIAN_LOW', period: 34, source: 'self' },
      st34Dir: { type: 'SUPERTREND_DIR', period: 14, multiplier: 3.4, source: 'self' },
      st34Val: { type: 'SUPERTREND', period: 14, multiplier: 3.4, source: 'self' },
      atr14Pct: { type: 'ATRPCT', period: 14, source: 'self' },
      btcEma200: { type: 'EMA', period: 200, source: 'btc', field: 'close' },
    },
    rules: {
      regimeGate: {
        long: {
          op: 'gt',
          left: { kind: 'price', field: 'close', source: 'btc' },
          right: { kind: 'indicator', name: 'btcEma200' },
        },
        short: {
          op: 'lt',
          left: { kind: 'price', field: 'close', source: 'btc' },
          right: { kind: 'indicator', name: 'btcEma200' },
        },
      },
      entry: {
        long: {
          op: 'all',
          conditions: [
            {
              op: 'gt',
              left: { kind: 'price', field: 'close', source: 'self' },
              right: { kind: 'indicator', name: 'donchianHigh34' },
            },
            {
              op: 'eq',
              left: { kind: 'indicator', name: 'st34Dir' },
              right: { kind: 'const', value: 1 },
            },
          ],
        },
        short: {
          op: 'all',
          conditions: [
            {
              op: 'lt',
              left: { kind: 'price', field: 'close', source: 'self' },
              right: { kind: 'indicator', name: 'donchianLow34' },
            },
            {
              op: 'eq',
              left: { kind: 'indicator', name: 'st34Dir' },
              right: { kind: 'const', value: -1 },
            },
          ],
        },
      },
      exit: {
        long: {
          op: 'any',
          conditions: [
            {
              op: 'lt',
              left: { kind: 'indicator', name: 'st34Dir' },
              right: { kind: 'const', value: 1 },
            },
            {
              op: 'lt',
              left: { kind: 'price', field: 'close', source: 'self' },
              right: { kind: 'indicator', name: 'donchianLow34' },
            },
          ],
        },
        short: {
          op: 'any',
          conditions: [
            {
              op: 'gt',
              left: { kind: 'indicator', name: 'st34Dir' },
              right: { kind: 'const', value: -1 },
            },
            {
              op: 'gt',
              left: { kind: 'price', field: 'close', source: 'self' },
              right: { kind: 'indicator', name: 'donchianHigh34' },
            },
          ],
        },
      },
      filters: {
        maxAtrPct: 8.5,
        fundingCap8h: 0.15,
        cooldownBarsAfterStop: 2,
      },
    },
    risk: {
      sizingMode: 'RISK_PCT',
      slotNotionalPct: null,
      riskPerTradePct: 1.0,
      maxLeverage: 5,
      maxGrossLeverageCap: 5,
      slMode: 'ATR_PCT',
      slFixedPct: null,
      slAtrMultiplier: 2.5,
      slMinPct: 1.5,
      slMaxPct: 10.0,
      tpRMultiple: null,
      trailingStop: 'SUPERTREND',
      maxHoldBars: null,
      pyramiding: {
        enabled: false,
        maxUnits: 1,
        stepR: 1.0,
        unitRiskSchedulePct: [],
        ratchetToPrevUnitEntry: false,
        combinedPlannedSlCapPct: 2.0,
      },
      marginMode: 'ISOLATED',
      isolatedMarginCapPct: 12.5,
      orderMode: 'POST_ONLY_LIMIT',
    },
  };
}

/**
 * Generates the IDLS-v2 + 1xL BTC Spot Full Neutral declarative StrategySpec.
 * Short-only daily cross-sectional loser basket (top 10 worst 24h losers, EMA20 < EMA50,
 * BTC 24h return >= 0%), equal 10% fixed-notional slots sized from total account equity,
 * +20% Mark Price SL, -25% resting reduce-only limit TP (1.25R), 14-day TIME_STOP,
 * signed trailing-24h funding skip/exit rules, and optional 1xL Spot BTC collateral overlay.
 */
export function buildIdlsV2FullNeutralExampleSpec(): StrategySpec {
  return {
    schemaVersion: STRATEGY_SPEC_SCHEMA_VERSION,
    id: 'idls-v2-1xl-btc-neutral-v1',
    name: 'IDLS-v2 + 1xL BTC Spot Full Neutral',
    description:
      'Exchange-wide 1D UTC short-only cross-sectional loser strategy (top 10 worst 24h losers, EMA20 < EMA50, BTC 24h return >= 0%) with 10% equal fixed-notional slots, +20% Mark SL, -25% limit TP, 14-day time stop, signed trailing-24h funding protection, and 1xL Spot BTC collateral overlay.',
    author: 'ApexSleeve Quant',
    createdAt: '2026-03-01T00:00:00.000Z',
    tags: ['idls-v2', 'short-only', 'cross-sectional', 'btc-collateral', '1D'],
    universe: {
      timeframe: '1D',
      symbolMode: 'DYNAMIC_TOP_N',
      symbols: [],
      benchmarkSymbol: 'BTCUSDT',
      topN: 10,
      minDailyQuoteVolumeUsdt: 10_000_000,
      minListingAgeDays: 5,
      maxSpreadBps: 10,
      excludeTradFi: true,
      minHistoryBars: 60,
      maxConcurrentPositions: 10,
      rankBy: 'LOSER_RET_24H',
    },
    indicators: {
      ema20: { type: 'EMA', period: 20, source: 'self', field: 'close' },
      ema50: { type: 'EMA', period: 50, source: 'self', field: 'close' },
      btcRet24h: { type: 'ROC', period: 1, source: 'btc' },
    },
    rules: {
      regimeGate: {
        long: null,
        short: {
          op: 'gte',
          left: { kind: 'indicator', name: 'btcRet24h' },
          right: { kind: 'const', value: 0 },
        },
      },
      entry: {
        long: null,
        short: {
          op: 'lt',
          left: { kind: 'indicator', name: 'ema20' },
          right: { kind: 'indicator', name: 'ema50' },
        },
      },
      exit: {
        long: null,
        short: null,
      },
      filters: {
        maxAtrPct: null,
        fundingCap8h: null,
        cooldownBarsAfterStop: 0,
        minFunding24hSkipEntry: -0.0025,
        minFunding24hForceExit: -0.005,
        funding1hBleedExitPct: -2.0,
        reentryLockoutAfterStop: false,
      },
    },
    risk: {
      sizingMode: 'FIXED_NOTIONAL_PCT',
      slotNotionalPct: 10,
      riskPerTradePct: 2.0,
      maxLeverage: 5,
      maxGrossLeverageCap: 2,
      slMode: 'FIXED_PCT',
      slFixedPct: 20,
      slAtrMultiplier: 2.0,
      slMinPct: 1.5,
      slMaxPct: 30,
      tpRMultiple: 1.25,
      trailingStop: 'NONE',
      maxHoldBars: 14,
      pyramiding: {
        enabled: false,
        maxUnits: 1,
        stepR: 1.0,
        unitRiskSchedulePct: [],
        ratchetToPrevUnitEntry: false,
        combinedPlannedSlCapPct: null,
      },
      marginMode: 'CROSS',
      isolatedMarginCapPct: null,
      orderMode: 'MARKET',
      maxDailyDrawdownPct: 40,
      disableDrawdownAutoFlatten: true,
    },
    spotCollateralOverlay: {
      enabled: true,
      symbol: 'BTCUSDT',
      targetWeight: 1.0,
      rebalanceFreq: 'MONTHLY',
      usdtBorrowAprPct: 12.0,
      btcHaircutPct: 5.0,
      spotFeeBps: 10.0,
    },
    backtestDefaults: {
      startDate: '2020-11-05',
      endDate: '2026-12-23',
      initialEquityUsdt: 10000,
      feeBpsMaker: 2.0,
      feeBpsTaker: 10.5,
      slippageBps: 0.0,
      stopLossSlippageBps: 50.0,
      includeFunding: true,
      exitFillTiming: 'SAME_BAR_CLOSE',
    },
  };
}

/**
 * Built-in IDLS-v2 + 1xL BTC Spot Full Neutral (Quarterly) template alongside the Monthly template.
 */
export function buildIdlsV2FullNeutralQuarterlyExampleSpec(): StrategySpec {
  const base = buildIdlsV2FullNeutralExampleSpec();
  return {
    ...base,
    id: 'idls-v2-1xl-btc-neutral-q-v1',
    name: 'IDLS-v2 + 1xL BTC Spot Full Neutral (Quarterly)',
    description:
      'Exchange-wide 1D UTC short-only cross-sectional loser strategy (top 10 worst 24h losers, EMA20 < EMA50, BTC 24h return >= 0%) with 10% equal fixed-notional slots, +20% Mark SL, -25% limit TP (1.25R), 14-day TIME_STOP, signed trailing-24h funding protection, and 1xL Spot BTC collateral overlay rebalanced quarterly.',
    createdAt: '2026-12-26T00:00:00.000Z',
    tags: ['idls-v2', 'short-only', 'cross-sectional', 'btc-collateral', 'quarterly', '1D'],
    backtestRef: {
      runId: '20261226_IDLS_V2_BTC_NEUTRAL_Q_SAVED',
      cagr: 159.21,
      sharpe: 1.87,
      maxDrawdownPct: 42.88,
      winRatePct: 55.2,
      profitFactor: 1.29,
      worstTradePct: -3.44,
    },
    spotCollateralOverlay: {
      enabled: true,
      symbol: 'BTCUSDT',
      targetWeight: 1.0,
      rebalanceFreq: 'QUARTERLY',
      usdtBorrowAprPct: 12.0,
      btcHaircutPct: 5.0,
      spotFeeBps: 10.0,
    },
  };
}

/**
 * Machine-readable JSON Schema (Draft 2020-12) exported by GET /api/strategies/schema
 * so external backtest repos can validate exported strategy JSON files offline.
 */
export function getStrategySpecJsonSchema(): Record<string, unknown> {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://apexsleeve.local/schemas/apexsleeve.strategy.v1.json',
    title: 'ApexSleeve Declarative Strategy Specification (v1)',
    version: STRATEGY_SPEC_SCHEMA_VERSION,
    type: 'object',
    additionalProperties: false,
    required: [
      'schemaVersion',
      'id',
      'name',
      'createdAt',
      'universe',
      'indicators',
      'rules',
      'risk',
    ],
    properties: {
      schemaVersion: { const: STRATEGY_SPEC_SCHEMA_VERSION },
      id: { type: 'string', pattern: '^[a-zA-Z0-9._-]{2,80}$' },
      name: { type: 'string', minLength: 2, maxLength: 100 },
      description: { type: 'string', maxLength: 1000 },
      author: { type: 'string', minLength: 1, maxLength: 100 },
      createdAt: { type: 'string', minLength: 4, maxLength: 64 },
      tags: { type: 'array', maxItems: 16, items: { type: 'string', minLength: 1, maxLength: 32 } },
      backtestRef: {
        type: 'object',
        additionalProperties: false,
        required: ['runId'],
        properties: {
          runId: { type: 'string', minLength: 1, maxLength: 120 },
          cagr: { type: ['number', 'null'] },
          sharpe: { type: ['number', 'null'] },
          maxDrawdownPct: { type: ['number', 'null'] },
          winRatePct: { type: ['number', 'null'] },
          profitFactor: { type: ['number', 'null'] },
          worstTradePct: { type: ['number', 'null'] },
        },
      },
      universe: {
        type: 'object',
        additionalProperties: false,
        required: ['timeframe', 'symbolMode'],
        properties: {
          timeframe: { enum: ['1H', '2H', '4H', '12H', '1D'] },
          symbolMode: { enum: ['FIXED', 'DYNAMIC_TOP_N'] },
          symbols: {
            type: 'array',
            maxItems: MAX_SYMBOLS,
            items: { type: 'string', pattern: '^[A-Z0-9]{2,20}USDT$' },
          },
          benchmarkSymbol: { type: 'string', pattern: '^[A-Z0-9]{2,20}USDT$' },
          topN: { type: ['integer', 'null'], minimum: 1, maximum: 200 },
          minDailyQuoteVolumeUsdt: { type: ['number', 'null'], minimum: 0 },
          minListingAgeDays: { type: ['integer', 'null'], minimum: 0, maximum: 3650 },
          maxSpreadBps: { type: ['number', 'null'], minimum: 0.1, maximum: 500 },
          excludeTradFi: { type: 'boolean' },
          minHistoryBars: { type: 'integer', minimum: 10, maximum: 2000 },
          maxConcurrentPositions: { type: 'integer', minimum: 1, maximum: 50 },
          rankBy: { enum: ['NONE', 'QUOTE_VOL', 'QV_LOW_ATR', 'RS_ATR', 'MOMENTUM', 'LOSER_RET_24H'] },
        },
      },
      indicators: {
        type: 'object',
        maxProperties: MAX_INDICATORS,
        propertyNames: { pattern: '^[a-zA-Z_][a-zA-Z0-9_]{0,47}$' },
        additionalProperties: {
          type: 'object',
          required: ['type', 'period'],
          properties: {
            type: {
              enum: [
                'EMA',
                'SMA',
                'ATR',
                'ATRPCT',
                'DONCHIAN_HIGH',
                'DONCHIAN_LOW',
                'KELTNER_UPPER',
                'KELTNER_LOWER',
                'SUPERTREND',
                'SUPERTREND_DIR',
                'RSI',
                'ROC',
                'QUOTE_VOL',
                'FUNDING_AVG',
              ],
            },
            period: { type: 'integer', minimum: 1, maximum: 500 },
            atrPeriod: { type: 'integer', minimum: 1, maximum: 500 },
            multiplier: { type: 'number', minimum: 0.1, maximum: 20 },
            source: { enum: ['self', 'btc'] },
            field: { enum: ['open', 'high', 'low', 'close'] },
          },
        },
      },
      rules: {
        type: 'object',
        additionalProperties: false,
        required: ['entry'],
        properties: {
          regimeGate: { $ref: '#/$defs/directionalBoolRule' },
          entry: { $ref: '#/$defs/directionalBoolRule' },
          exit: { $ref: '#/$defs/directionalBoolRule' },
          filters: {
            type: 'object',
            additionalProperties: false,
            properties: {
              maxAtrPct: { type: ['number', 'null'], minimum: 0.1, maximum: 100 },
              fundingCap8h: { type: ['number', 'null'], minimum: 0, maximum: 5 },
              cooldownBarsAfterStop: { type: 'integer', minimum: 0, maximum: 100 },
              minFunding24hSkipEntry: { type: ['number', 'null'], minimum: -0.5, maximum: 0.5 },
              minFunding24hForceExit: { type: ['number', 'null'], minimum: -0.5, maximum: 0.5 },
              funding1hBleedExitPct: { type: ['number', 'null'], minimum: -50, maximum: 0 },
              reentryLockoutAfterStop: { type: 'boolean' },
            },
          },
        },
      },
      risk: {
        type: 'object',
        additionalProperties: false,
        required: [
          'riskPerTradePct',
          'maxLeverage',
          'maxGrossLeverageCap',
          'slMode',
          'slAtrMultiplier',
          'slMinPct',
          'slMaxPct',
          'tpRMultiple',
          'trailingStop',
          'marginMode',
          'isolatedMarginCapPct',
        ],
        properties: {
          sizingMode: { enum: ['RISK_PCT', 'FIXED_NOTIONAL_PCT'] },
          slotNotionalPct: { type: ['number', 'null'], minimum: 0.5, maximum: 100 },
          riskPerTradePct: { type: 'number', minimum: 0.1, maximum: 25 },
          maxLeverage: { type: 'number', minimum: 1, maximum: 25 },
          maxGrossLeverageCap: { type: 'number', minimum: 1, maximum: 25 },
          slMode: { enum: ['FIXED_PCT', 'ATR_PCT'] },
          slFixedPct: { type: ['number', 'null'], minimum: 0.2, maximum: 50 },
          slAtrMultiplier: { type: 'number', minimum: 0.25, maximum: 15 },
          slMinPct: { type: 'number', minimum: 0.1, maximum: 50 },
          slMaxPct: { type: 'number', minimum: 0.5, maximum: 60 },
          tpRMultiple: { type: ['number', 'null'], minimum: 0.5, maximum: 50 },
          trailingStop: { enum: ['NONE', 'ATR', 'SUPERTREND'] },
          maxHoldBars: { type: ['integer', 'null'], minimum: 1, maximum: 365 },
          pyramiding: {
            type: 'object',
            additionalProperties: false,
            properties: {
              enabled: { type: 'boolean' },
              maxUnits: { type: 'integer', minimum: 1, maximum: 10 },
              stepR: { type: 'number', minimum: 0.25, maximum: 10 },
              unitRiskSchedulePct: {
                type: 'array',
                maxItems: 10,
                items: { type: 'number', minimum: 0.1, maximum: 25 },
              },
              ratchetToPrevUnitEntry: { type: 'boolean' },
              combinedPlannedSlCapPct: { type: ['number', 'null'], minimum: 0.1, maximum: 25 },
            },
          },
          marginMode: { enum: ['CROSS', 'ISOLATED'] },
          isolatedMarginCapPct: { type: ['number', 'null'], minimum: 0.5, maximum: 100 },
          orderMode: { enum: ['MARKET', 'POST_ONLY_LIMIT', 'POST_ONLY_CHASE', 'TWAP_SLICE'] },
          maxDailyDrawdownPct: { type: ['number', 'null'], minimum: 1, maximum: 50 },
          disableDrawdownAutoFlatten: { type: 'boolean' },
        },
      },
      spotCollateralOverlay: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean' },
          symbol: { type: 'string', pattern: '^[A-Z0-9]{2,20}USDT$' },
          targetWeight: { type: 'number', minimum: 0, maximum: 1 },
          rebalanceFreq: { enum: ['MONTHLY', 'QUARTERLY', 'NONE'] },
          usdtBorrowAprPct: { type: 'number', minimum: 0, maximum: 100 },
          btcHaircutPct: { type: 'number', minimum: 0, maximum: 50 },
          spotFeeBps: { type: 'number', minimum: 0, maximum: 200 },
        },
      },
      backtestDefaults: {
        type: 'object',
        additionalProperties: false,
        properties: {
          startDate: { type: ['string', 'null'], pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          endDate: { type: ['string', 'null'], pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          initialEquityUsdt: { type: 'number', minimum: 100, maximum: 1e9 },
          feeBpsMaker: { type: 'number', minimum: 0, maximum: 200 },
          feeBpsTaker: { type: 'number', minimum: 0, maximum: 200 },
          slippageBps: { type: 'number', minimum: 0, maximum: 500 },
          stopLossSlippageBps: { type: 'number', minimum: 0, maximum: 500 },
          includeFunding: { type: 'boolean' },
          exitFillTiming: { enum: ['NEXT_BAR_OPEN', 'SAME_BAR_CLOSE'] },
        },
      },
    },
    $defs: {
      directionalBoolRule: {
        type: 'object',
        additionalProperties: false,
        properties: {
          long: { oneOf: [{ $ref: '#/$defs/boolExpr' }, { type: 'null' }] },
          short: { oneOf: [{ $ref: '#/$defs/boolExpr' }, { type: 'null' }] },
        },
      },
      numericExpr: {
        oneOf: [
          {
            type: 'object',
            additionalProperties: false,
            required: ['kind', 'value'],
            properties: { kind: { const: 'const' }, value: { type: 'number' } },
          },
          {
            type: 'object',
            additionalProperties: false,
            required: ['kind', 'field'],
            properties: {
              kind: { const: 'price' },
              field: { enum: ['open', 'high', 'low', 'close', 'volume', 'quote_vol'] },
              source: { enum: ['self', 'btc'] },
              offset: { type: 'integer', minimum: 0, maximum: 50 },
            },
          },
          {
            type: 'object',
            additionalProperties: false,
            required: ['kind', 'name'],
            properties: {
              kind: { const: 'indicator' },
              name: { type: 'string', pattern: '^[a-zA-Z_][a-zA-Z0-9_]{0,47}$' },
              offset: { type: 'integer', minimum: 0, maximum: 50 },
            },
          },
          {
            type: 'object',
            additionalProperties: false,
            required: ['kind', 'op', 'left', 'right'],
            properties: {
              kind: { const: 'op' },
              op: { enum: ['add', 'sub', 'mul', 'div', 'max', 'min'] },
              left: { $ref: '#/$defs/numericExpr' },
              right: { $ref: '#/$defs/numericExpr' },
            },
          },
          {
            type: 'object',
            additionalProperties: false,
            required: ['kind', 'op', 'arg'],
            properties: {
              kind: { const: 'unary' },
              op: { const: 'log1p' },
              arg: { $ref: '#/$defs/numericExpr' },
            },
          },
        ],
      },
      boolExpr: {
        oneOf: [
          {
            type: 'object',
            additionalProperties: false,
            required: ['op', 'conditions'],
            properties: {
              op: { enum: ['all', 'any'] },
              conditions: {
                type: 'array',
                minItems: 1,
                maxItems: 16,
                items: { $ref: '#/$defs/boolExpr' },
              },
            },
          },
          {
            type: 'object',
            additionalProperties: false,
            required: ['op', 'condition'],
            properties: {
              op: { const: 'not' },
              condition: { $ref: '#/$defs/boolExpr' },
            },
          },
          {
            type: 'object',
            additionalProperties: false,
            required: ['op', 'left', 'right'],
            properties: {
              op: { enum: ['gt', 'gte', 'lt', 'lte', 'eq', 'crosses_above', 'crosses_below'] },
              left: { $ref: '#/$defs/numericExpr' },
              right: { $ref: '#/$defs/numericExpr' },
            },
          },
        ],
      },
    },
  };
}
