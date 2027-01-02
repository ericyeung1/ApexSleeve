import { z } from 'zod';
import { CustomStrategySummarySchema } from './strategySpec';

export const DEFAULT_TRADING_SYMBOLS = [
  'BTCUSDT',
  'ETHUSDT',
  'SOLUSDT',
  'DOGEUSDT',
] as const;

export const MAX_TRADING_SYMBOLS_PER_ACCOUNT = 1500;

export const SUPPORTED_TRADING_SYMBOLS = [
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
] as const;

export const SymbolSchema = z
  .string()
  .trim()
  .regex(/^[A-Z0-9]{2,20}USDT$/, 'Symbol must be an uppercase USDT pair (e.g. BTCUSDT)');
export type TradingSymbol = z.infer<typeof SymbolSchema>;

export const TimeframeSchema = z.enum(['1H', '2H', '4H', '12H', '1D']);
export type Timeframe = z.infer<typeof TimeframeSchema>;

export const EngineTypeSchema = z.enum([
  'KELTNER_BREAKOUT',
  'SUPERTREND_EMA200',
  'DONCHIAN_SUPERTREND',
  'CUSTOM_SPEC',
  'EXCHANGE_SYNC',
]);
export type EngineType = z.infer<typeof EngineTypeSchema>;

export const PresetNameSchema = z.enum([
  '8Sleeve_Dual',
  '4Coin_Keltner',
  'D34_ST34_ISO1Pct',
  'CUSTOM_STRATEGY',
]);
export type PresetName = z.infer<typeof PresetNameSchema>;

export const TradingModeSchema = z.enum(['PAPER', 'TESTNET', 'DEMO', 'MAINNET']);
export type TradingMode = z.infer<typeof TradingModeSchema>;

export const OrderModeSchema = z.enum([
  'MARKET',
  'POST_ONLY_LIMIT',
  'POST_ONLY_CHASE',
  'TWAP_SLICE',
]);
export type OrderMode = z.infer<typeof OrderModeSchema>;

export const PostOnlyFallbackSchema = z.enum(['MARKET', 'CANCEL']);
export type PostOnlyFallback = z.infer<typeof PostOnlyFallbackSchema>;

export const PositionSideSchema = z.enum(['LONG', 'SHORT']);
export type PositionSide = z.infer<typeof PositionSideSchema>;

export const SignalDirectionSchema = z.union([z.literal(1), z.literal(0), z.literal(-1)]);
export type SignalDirection = z.infer<typeof SignalDirectionSchema>;

export const ExitReasonSchema = z.enum([
  'SIGNAL_EXIT',
  'STOP_LOSS',
  'TAKE_PROFIT',
  'TRAILING_STOP',
  'TIME_STOP',
  'FUNDING_EXIT',
  'DELISTING_GUARD',
  'AUTO_DELEVERAGE',
  'KILL_SWITCH',
  'MANUAL_CLOSE',
  'RECONCILE',
]);
export type ExitReason = z.infer<typeof ExitReasonSchema>;

export const InstrumentInfoSchema = z.object({
  symbol: SymbolSchema,
  qtyStep: z.number().positive(),
  minOrderQty: z.number().positive(),
  tickSize: z.number().positive(),
  maxLeverage: z.number().positive(),
  deliveryTime: z.number().int().nonnegative().optional(),
});
export type InstrumentInfo = z.infer<typeof InstrumentInfoSchema>;

export const CandleSchema = z.object({
  symbol: SymbolSchema,
  timeframe: TimeframeSchema,
  openTime: z.number().int(),
  closeTime: z.number().int(),
  open: z.number(),
  high: z.number(),
  low: z.number(),
  close: z.number(),
  volume: z.number(),
  confirmed: z.boolean(),
});
export type Candle = z.infer<typeof CandleSchema>;

export const IndicatorSnapshotSchema = z.object({
  timestamp: z.number().int(),
  close: z.number(),
  ema20: z.number().nullable(),
  atr14: z.number().nullable(),
  keltnerUpper: z.number().nullable(),
  keltnerLower: z.number().nullable(),
  ema200: z.number().nullable(),
  supertrendValue: z.number().nullable(),
  supertrendDir: SignalDirectionSchema,
  rawSignalA: SignalDirectionSchema,
  rawSignalB: SignalDirectionSchema,
  donchianHigh34: z.number().nullable().optional(),
  donchianLow34: z.number().nullable().optional(),
  supertrend34Value: z.number().nullable().optional(),
  supertrend34Dir: SignalDirectionSchema.optional(),
  rawSignalC: SignalDirectionSchema.optional(),
});
export type IndicatorSnapshot = z.infer<typeof IndicatorSnapshotSchema>;

export const BotConfigSchema = z.object({
  mode: TradingModeSchema,
  preset: PresetNameSchema,
  riskProfile: z.enum(['BALANCED', 'AGGRESSIVE', 'CUSTOM']),
  riskPerTradePct: z.number().min(0.1).max(25),
  maxLeverage: z.number().min(1).max(25),
  slAtrMultiplier: z.number().min(0.25).max(15),
  slMinDistancePct: z.number().min(0.1).max(50),
  slMaxDistancePct: z.number().min(0.5).max(60),
  tpRMultiple: z.number().min(0.5).max(50),
  useTrailingAtrStop: z.boolean(),
  trailingAtrMultiplier: z.number().min(1).max(6),
  orderMode: OrderModeSchema,
  postOnlyTimeoutSec: z.number().int().min(5).max(120),
  postOnlyFallback: PostOnlyFallbackSchema,
  chaseMaxAttempts: z.number().int().min(1).max(10).default(4),
  chaseIntervalSec: z.number().int().min(2).max(30).default(5),
  chaseMaxDriftBps: z.number().min(5).max(100).default(25),
  twapSlices: z.number().int().min(2).max(8).default(4),
  twapIntervalSec: z.number().int().min(5).max(60).default(15),
  btcTimeframeOverride: TimeframeSchema,
  maxDailyDrawdownPct: z.number().min(1).max(50),
  disableDrawdownAutoFlatten: z.boolean().default(false),
  maxGrossLeverageCap: z.number().min(1).max(25),
  utaMaxMmRatePct: z.number().min(20).max(95).default(65),
  utaMaxBorrowUsdt: z.number().min(0).max(10_000_000).default(0),
  autoDeleverageEnabled: z.boolean().default(true),
  delistingGuardHours: z.number().int().min(0).max(168).default(48),
  maxEntrySpreadBps: z.number().min(0).max(500).default(50),
  dailyDigestEnabled: z.boolean().default(false),
  botPaused: z.boolean(),
  dailyDrawdownTripped: z.boolean(),
  lastRebalanceAt: z.number().int(),
  discordWebhookUrl: z.string().max(500).default(''),
  telegramEnabled: z.boolean().default(false),
  tradingSymbols: z
    .array(SymbolSchema)
    .min(1)
    .max(MAX_TRADING_SYMBOLS_PER_ACCOUNT)
    .default(['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'DOGEUSDT']),
  activeCustomStrategyId: z.string().nullable().optional(),
});
export type BotConfig = z.infer<typeof BotConfigSchema>;

export const UpdateBotConfigInputSchema = BotConfigSchema.partial()
  .omit({
    mode: true,
    dailyDrawdownTripped: true,
    lastRebalanceAt: true,
  })
  .extend({
    tradingSymbols: z.array(SymbolSchema).min(1).max(MAX_TRADING_SYMBOLS_PER_ACCOUNT).optional(),
    activeCustomStrategyId: z.string().nullable().optional(),
    disableDrawdownAutoFlatten: z.boolean().optional(),
    utaMaxMmRatePct: z.number().min(20).max(95).optional(),
    utaMaxBorrowUsdt: z.number().min(0).max(10_000_000).optional(),
    autoDeleverageEnabled: z.boolean().optional(),
    delistingGuardHours: z.number().int().min(0).max(168).optional(),
    maxEntrySpreadBps: z.number().min(0).max(500).optional(),
    dailyDigestEnabled: z.boolean().optional(),
  });
export type UpdateBotConfigInput = z.infer<typeof UpdateBotConfigInputSchema>;

export const SwitchModeInputSchema = z.object({
  mode: TradingModeSchema,
  confirmationText: z.string().optional(),
});
export type SwitchModeInput = z.infer<typeof SwitchModeInputSchema>;

export const SleeveStateSchema = z.object({
  id: z.string(),
  accountId: z.string().optional(),
  accountName: z.string().optional(),
  symbol: SymbolSchema,
  engine: EngineTypeSchema,
  timeframe: TimeframeSchema,
  enabled: z.boolean(),
  allocatedEquity: z.number(),
  realizedPnl: z.number(),
  unrealizedPnl: z.number(),
  currentSide: PositionSideSchema.nullable(),
  rawSignal: SignalDirectionSchema,
  lockoutDirection: PositionSideSchema.nullable(),
  lockoutReason: ExitReasonSchema.nullable(),
  ema20: z.number().nullable(),
  atr14: z.number().nullable(),
  keltnerUpper: z.number().nullable(),
  keltnerLower: z.number().nullable(),
  supertrendValue: z.number().nullable(),
  supertrendDir: SignalDirectionSchema,
  ema200: z.number().nullable(),
  lastEvaluatedCloseTime: z.number().int().nullable(),
  customStrategyId: z.string().nullable().optional(),
});
export type SleeveState = z.infer<typeof SleeveStateSchema>;

export const ToggleSleeveInputSchema = z.object({
  enabled: z.boolean(),
});

export const PositionSchema = z.object({
  id: z.string(),
  accountId: z.string().optional(),
  accountName: z.string().optional(),
  sleeveId: z.string(),
  symbol: SymbolSchema,
  engine: EngineTypeSchema,
  side: PositionSideSchema,
  qty: z.number().positive(),
  entryPrice: z.number().positive(),
  markPrice: z.number().positive(),
  stopLoss: z.number().positive(),
  takeProfit: z.number().positive().nullable(),
  trailingStopPrice: z.number().positive().nullable(),
  leverage: z.number().positive(),
  notionalUsdt: z.number().positive(),
  marginUsdt: z.number().positive(),
  unrealizedPnl: z.number(),
  unrealizedPnlPct: z.number(),
  slDistancePct: z.number(),
  exchangeOrderId: z.string(),
  openedAt: z.number().int(),
  barsHeld: z.number().int().min(0).optional(),
  cumulativeFundingUsdt: z.number().optional(),
  fundingIntervalHour: z.number().int().positive().optional(),
});
export type Position = z.infer<typeof PositionSchema>;

export const TradeSourceSchema = z.enum(['ACCOUNT', 'UTA']);
export type TradeSource = z.infer<typeof TradeSourceSchema>;

export const TradeJournalSchema = z.object({
  tradeSource: TradeSourceSchema,
  tradeId: z.string(),
  accountId: z.string(),
  rating: z.number().int().min(1).max(5).nullable(),
  tags: z.array(z.string().trim().min(1).max(32)).max(12),
  notes: z.string().max(2000),
  reviewedAt: z.number().int().nullable(),
  updatedAt: z.number().int(),
});
export type TradeJournal = z.infer<typeof TradeJournalSchema>;

export const UpdateTradeJournalInputSchema = z.object({
  tradeSource: TradeSourceSchema.default('ACCOUNT'),
  accountId: z.string().trim().max(64).optional(),
  rating: z.coerce.number().int().min(1).max(5).nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(32)).max(12).default([]),
  notes: z.string().trim().max(2000).default(''),
  markReviewed: z.boolean().default(true),
});
export type UpdateTradeJournalInput = z.infer<typeof UpdateTradeJournalInputSchema>;

export const TradeRecordSchema = z.object({
  id: z.string(),
  accountId: z.string().optional(),
  accountName: z.string().optional(),
  tradeSource: TradeSourceSchema.optional(),
  sleeveId: z.string(),
  symbol: SymbolSchema,
  engine: EngineTypeSchema,
  side: PositionSideSchema,
  qty: z.number(),
  entryPrice: z.number(),
  exitPrice: z.number(),
  stopLoss: z.number(),
  takeProfit: z.number().nullable(),
  rMultiple: z.number(),
  grossPnl: z.number(),
  fees: z.number(),
  netPnl: z.number(),
  exitReason: ExitReasonSchema,
  orderType: OrderModeSchema,
  openedAt: z.number().int(),
  closedAt: z.number().int(),
  journal: TradeJournalSchema.nullable().optional(),
});
export type TradeRecord = z.infer<typeof TradeRecordSchema>;

export const EquitySnapshotSchema = z.object({
  timestamp: z.number().int(),
  totalEquity: z.number(),
  unrealizedPnl: z.number(),
  realizedPnl: z.number(),
  grossLeverage: z.number(),
  drawdownPct: z.number(),
});
export type EquitySnapshot = z.infer<typeof EquitySnapshotSchema>;

export const SystemLogLevelSchema = z.enum(['INFO', 'WARN', 'ERROR', 'TRADE', 'RISK']);
export type SystemLogLevel = z.infer<typeof SystemLogLevelSchema>;

export const SystemLogSchema = z.object({
  id: z.number().int(),
  accountId: z.string().optional(),
  accountName: z.string().optional(),
  timestamp: z.number().int(),
  level: SystemLogLevelSchema,
  component: z.string(),
  message: z.string(),
  meta: z.record(z.string(), z.unknown()).optional(),
});
export type SystemLog = z.infer<typeof SystemLogSchema>;

export const OrderStatusSchema = z.enum([
  'PENDING',
  'PARTIALLY_FILLED',
  'FILLED',
  'FALLBACK_MARKET',
  'CANCELLED',
  'REJECTED',
]);
export type OrderStatus = z.infer<typeof OrderStatusSchema>;

export const TpslModeSchema = z.enum(['PARTIAL', 'FULL']);
export type TpslMode = z.infer<typeof TpslModeSchema>;

export const OrderRecordSchema = z.object({
  id: z.string(),
  accountId: z.string().optional(),
  accountName: z.string().optional(),
  sleeveId: z.string(),
  symbol: SymbolSchema,
  side: PositionSideSchema,
  orderType: OrderModeSchema,
  qty: z.number(),
  filledQty: z.number(),
  remainingQty: z.number(),
  price: z.number().nullable(),
  avgFillPrice: z.number().nullable(),
  stopLoss: z.number().nullable(),
  takeProfit: z.number().nullable(),
  tpslMode: TpslModeSchema,
  stopOrderType: z.string().nullable(),
  reduceOnly: z.boolean(),
  status: OrderStatusSchema,
  exchangeOrderId: z.string(),
  orderLinkId: z.string(),
  expiresAt: z.number().int().nullable(),
  benchmarkPrice: z.number().nullable().default(null),
  slippageBps: z.number().nullable().default(null),
  slippageUsdt: z.number().nullable().default(null),
  chaseAttempts: z.number().int().default(0),
  sliceIndex: z.number().int().nullable().default(null),
  sliceTotal: z.number().int().nullable().default(null),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type OrderRecord = z.infer<typeof OrderRecordSchema>;

export const OrderbookQuoteSchema = z.object({
  symbol: SymbolSchema,
  bidPrice: z.number().positive(),
  bidSize: z.number().nonnegative(),
  askPrice: z.number().positive(),
  askSize: z.number().nonnegative(),
  midPrice: z.number().positive(),
  spreadBps: z.number().nonnegative(),
  imbalance: z.number().min(-1).max(1),
  updatedAt: z.number().int(),
});
export type OrderbookQuote = z.infer<typeof OrderbookQuoteSchema>;

export const FillRecordSchema = z.object({
  id: z.string(),
  accountId: z.string().optional(),
  accountName: z.string().optional(),
  orderId: z.string(),
  sleeveId: z.string(),
  symbol: SymbolSchema,
  side: PositionSideSchema,
  qty: z.number(),
  fillPrice: z.number(),
  benchmarkPrice: z.number().nullable(),
  slippageBps: z.number().nullable(),
  slippageUsdt: z.number().nullable(),
  feeUsdt: z.number(),
  isMaker: z.boolean(),
  algoType: OrderModeSchema,
  chaseAttempts: z.number().int(),
  filledAt: z.number().int(),
});
export type FillRecord = z.infer<typeof FillRecordSchema>;

export const SymbolExecutionStatsSchema = z.object({
  symbol: SymbolSchema,
  fills: z.number().int(),
  makerFillRatePct: z.number(),
  avgSlippageBps: z.number(),
  totalSlippageUsdt: z.number(),
  avgChaseAttempts: z.number(),
});
export type SymbolExecutionStats = z.infer<typeof SymbolExecutionStatsSchema>;

export const ExecutionStatsSchema = z.object({
  totalFills: z.number().int(),
  makerFills: z.number().int(),
  takerFills: z.number().int(),
  makerFillRatePct: z.number(),
  avgSlippageBps: z.number(),
  totalSlippageUsdt: z.number(),
  estimatedFeeSavingsUsdt: z.number(),
  avgChaseAttempts: z.number(),
  activeAlgoOrders: z.number().int(),
  bySymbol: z.array(SymbolExecutionStatsSchema),
});
export type ExecutionStats = z.infer<typeof ExecutionStatsSchema>;

export const AgentRoleSchema = z.enum([
  'MARKET_RESEARCH',
  'STRATEGY_VALIDATION',
  'RISK_MANAGEMENT',
  'EXECUTION_AUDIT',
]);
export type AgentRole = z.infer<typeof AgentRoleSchema>;

export const DeskPostureSchema = z.enum(['CONSTRUCTIVE', 'CAUTIOUS', 'DEFENSIVE']);
export type DeskPosture = z.infer<typeof DeskPostureSchema>;

export const AgentProposalActionTypeSchema = z.enum([
  'UPDATE_CONFIG',
  'TOGGLE_SLEEVE',
  'REBALANCE_SLEEVES',
  'PAUSE_BOT',
  'UTA_TOGGLE_SLEEVE',
  'UTA_UPDATE_SLEEVE_WEIGHT',
]);
export type AgentProposalActionType = z.infer<typeof AgentProposalActionTypeSchema>;

export const AgentProposalStatusSchema = z.enum(['PENDING', 'APPROVED', 'REJECTED']);
export type AgentProposalStatus = z.infer<typeof AgentProposalStatusSchema>;

export const AgentReportSchema = z.object({
  role: AgentRoleSchema,
  title: z.string(),
  verdict: z.string(),
  severity: z.enum(['NORMAL', 'WATCH', 'ELEVATED']),
  summary: z.string(),
  findings: z.array(z.string()),
  keyMetrics: z.array(
    z.object({
      label: z.string(),
      value: z.string(),
    })
  ),
});
export type AgentReport = z.infer<typeof AgentReportSchema>;

export const ProposalDiffItemSchema = z.object({
  field: z.string(),
  label: z.string(),
  before: z.string(),
  after: z.string(),
});
export type ProposalDiffItem = z.infer<typeof ProposalDiffItemSchema>;

export const AgentProposalSchema = z.object({
  id: z.string(),
  runId: z.string(),
  agentRole: AgentRoleSchema,
  actionType: AgentProposalActionTypeSchema,
  title: z.string(),
  rationale: z.string(),
  expectedImpact: z.string(),
  payload: z.record(z.string(), z.unknown()),
  diffPreview: z.array(ProposalDiffItemSchema),
  status: AgentProposalStatusSchema,
  decidedAt: z.number().int().nullable(),
  createdAt: z.number().int(),
});
export type AgentProposal = z.infer<typeof AgentProposalSchema>;

export const AgentRunSchema = z.object({
  id: z.string(),
  trigger: z.enum(['MANUAL', 'CUSTOM_QUERY', 'SCHEDULED']),
  focusPrompt: z.string().nullable(),
  posture: DeskPostureSchema,
  executiveSummary: z.string(),
  model: z.string(),
  reports: z.array(AgentReportSchema),
  proposals: z.array(AgentProposalSchema),
  createdAt: z.number().int(),
});
export type AgentRun = z.infer<typeof AgentRunSchema>;

export const FundingEventSchema = z.object({
  id: z.string(),
  accountId: z.string().optional(),
  accountName: z.string().optional(),
  execId: z.string(),
  symbol: SymbolSchema,
  side: PositionSideSchema,
  positionQty: z.number(),
  fundingRate: z.number(),
  feeUsdt: z.number(),
  allocatedSleeves: z.array(
    z.object({
      sleeveId: z.string(),
      feeUsdt: z.number(),
    })
  ),
  timestamp: z.number().int(),
});
export type FundingEvent = z.infer<typeof FundingEventSchema>;

export const WalletCoinHoldingSchema = z.object({
  coin: z.string(),
  walletBalance: z.number(),
  equity: z.number(),
  usdValue: z.number(),
  borrowAmount: z.number().nonnegative(),
  availableToWithdraw: z.number().nonnegative(),
  collateralSwitch: z.boolean().optional(),
});
export type WalletCoinHolding = z.infer<typeof WalletCoinHoldingSchema>;

export const WalletSnapshotSchema = z.object({
  source: z.enum(['PAPER_LEDGER', 'BYBIT_UNIFIED']),
  totalEquityUsdt: z.number(),
  availableBalanceUsdt: z.number(),
  totalMarginBalanceUsdt: z.number(),
  cumulativeFundingUsdt: z.number(),
  coins: z.array(WalletCoinHoldingSchema).optional(),
  btcSpotQty: z.number().nonnegative().optional(),
  btcSpotValueUsdt: z.number().nonnegative().optional(),
  collateralValueRatio: z.number().min(0).max(1).nullable().optional(),
  usdtWalletBalance: z.number().optional(),
  usdtBorrowBalance: z.number().nonnegative().optional(),
  estimatedBorrowAprPct: z.number().nonnegative().nullable().optional(),
  accountImRatePct: z.number().min(0).max(500).nullable().optional(),
  accountMmRatePct: z.number().min(0).max(500).nullable().optional(),
  totalMaintenanceMarginUsdt: z.number().nonnegative().nullable().optional(),
  updatedAt: z.number().int(),
});
export type WalletSnapshot = z.infer<typeof WalletSnapshotSchema>;

export const NetExposureStatusSchema = z.enum([
  'SYNCED',
  'PAPER_VIRTUAL',
  'DRIFT_DETECTED',
  'MISSING_STOP',
]);
export type NetExposureStatus = z.infer<typeof NetExposureStatusSchema>;

export const NetSymbolExposureSchema = z.object({
  symbol: SymbolSchema,
  virtualLongQty: z.number(),
  virtualShortQty: z.number(),
  virtualNetQty: z.number(),
  virtualNetSide: z.enum(['LONG', 'SHORT', 'FLAT']),
  exchangeSide: z.enum(['LONG', 'SHORT', 'FLAT']),
  exchangeQty: z.number(),
  exchangeAvgPrice: z.number(),
  exchangeStopCount: z.number().int(),
  driftQty: z.number(),
  status: NetExposureStatusSchema,
  activeSleeves: z.array(
    z.object({
      sleeveId: z.string(),
      engine: EngineTypeSchema,
      side: PositionSideSchema,
      qty: z.number(),
      stopLoss: z.number(),
      takeProfit: z.number().nullable(),
      trailingStopPrice: z.number().nullable(),
    })
  ),
});
export type NetSymbolExposure = z.infer<typeof NetSymbolExposureSchema>;

export const MarketFeedPreferenceSchema = z.enum(['AUTO', 'BYBIT', 'OKX']);
export type MarketFeedPreference = z.infer<typeof MarketFeedPreferenceSchema>;

export const SelectMarketFeedInputSchema = z.object({
  preferredFeed: MarketFeedPreferenceSchema,
});
export type SelectMarketFeedInput = z.infer<typeof SelectMarketFeedInputSchema>;

export const WsHealthSchema = z.object({
  publicWsConnected: z.boolean(),
  privateWsConnected: z.boolean(),
  privateWsAuthenticated: z.boolean(),
  preferredFeed: MarketFeedPreferenceSchema.optional().default('AUTO'),
  feedSource: z.enum([
    'BYBIT_LIVE',
    'BYBIT_TESTNET',
    'BYBIT_DEMO',
    'OKX_PUBLIC_FALLBACK',
    'SIMULATED_FALLBACK',
  ]),
  lastTickAt: z.number().int().nullable(),
  lastPrivateEventAt: z.number().int().nullable(),
  clockSkewMs: z.number(),
  reconnectCount: z.number().int(),
  privateReconnectCount: z.number().int(),
  latencyMs: z.number(),
});
export type WsHealth = z.infer<typeof WsHealthSchema>;

export const PortfolioKpisSchema = z.object({
  totalEquity: z.number(),
  startingEquity: z.number(),
  dailyPnl: z.number(),
  dailyPnlPct: z.number(),
  unrealizedPnl: z.number(),
  cumulativeFundingUsdt: z.number(),
  activeGrossLeverage: z.number(),
  winRatePct: z.number(),
  totalTrades: z.number().int(),
  profitFactor: z.number(),
  maxDrawdownPct: z.number(),
  nextCandleCloseMs: z.number().int(),
});
export type PortfolioKpis = z.infer<typeof PortfolioKpisSchema>;

export const MonthlyReturnSchema = z.object({
  year: z.number().int(),
  month: z.number().int().min(1).max(12),
  returnPct: z.number(),
  netPnl: z.number(),
  tradeCount: z.number().int(),
});
export type MonthlyReturn = z.infer<typeof MonthlyReturnSchema>;

export const DailyReturnSchema = z.object({
  date: z.string(), // YYYY-MM-DD (UTC)
  year: z.number().int(),
  month: z.number().int().min(1).max(12),
  day: z.number().int().min(1).max(31),
  returnPct: z.number(),
  netPnl: z.number(),
  tradeCount: z.number().int(),
});
export type DailyReturn = z.infer<typeof DailyReturnSchema>;

export const TickerPriceSchema = z.object({
  symbol: SymbolSchema,
  price: z.number(),
  change24hPct: z.number(),
  updatedAt: z.number().int(),
});
export type TickerPrice = z.infer<typeof TickerPriceSchema>;

export const AuthStatusSchema = z.object({
  configured: z.boolean(),
  source: z.enum(['ENV', 'CLAIMED', 'UNCONFIGURED']),
  authenticated: z.boolean(),
});
export type AuthStatus = z.infer<typeof AuthStatusSchema>;

export const CredentialSourceSchema = z.enum(['NONE', 'ENV', 'STORED']);
export type CredentialSource = z.infer<typeof CredentialSourceSchema>;

export const EnvPrefixSchema = z
  .string()
  .trim()
  .regex(/^$|^[A-Z][A-Z0-9_]{0,31}$/, 'Env prefix must be uppercase letters, numbers, or underscores (e.g. BYBIT_SUB1)');

export const BybitAccountSchema = z.object({
  id: z.string(),
  name: z.string(),
  label: z.string(),
  bybitUid: z.string(),
  mode: TradingModeSchema,
  credentialSource: CredentialSourceSchema,
  envPrefix: z.string(),
  apiKeyMasked: z.string(),
  hasCredentials: z.boolean(),
  recvWindow: z.number().int(),
  initialPaperEquity: z.number(),
  isDefault: z.boolean(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type BybitAccount = z.infer<typeof BybitAccountSchema>;

export const AccountSummarySchema = BybitAccountSchema.extend({
  totalEquity: z.number(),
  startingEquity: z.number(),
  dailyPnl: z.number(),
  dailyPnlPct: z.number(),
  unrealizedPnl: z.number(),
  realizedPnl: z.number(),
  cumulativeFundingUsdt: z.number(),
  activeGrossLeverage: z.number(),
  winRatePct: z.number(),
  profitFactor: z.number(),
  totalTrades: z.number().int(),
  openPositionCount: z.number().int(),
  enabledSleeveCount: z.number().int(),
  totalSleeveCount: z.number().int(),
  preset: PresetNameSchema,
  riskProfile: z.enum(['BALANCED', 'AGGRESSIVE', 'CUSTOM']),
  orderMode: OrderModeSchema,
  botPaused: z.boolean(),
  dailyDrawdownTripped: z.boolean(),
  privateWsConnected: z.boolean(),
  privateWsAuthenticated: z.boolean(),
  equitySharePct: z.number(),
  lastSyncedAt: z.number().int().nullable().optional(),
});
export type AccountSummary = z.infer<typeof AccountSummarySchema>;

export const CreateBybitAccountInputSchema = z.object({
  name: z.string().trim().min(2, 'Account name must be at least 2 characters').max(64),
  label: z.string().trim().max(48).default(''),
  bybitUid: z.string().trim().max(32).default(''),
  mode: TradingModeSchema.default('PAPER'),
  credentialSource: CredentialSourceSchema.default('NONE'),
  envPrefix: EnvPrefixSchema.default(''),
  apiKey: z.string().trim().max(128).optional(),
  apiSecret: z.string().trim().max(256).optional(),
  recvWindow: z.coerce.number().int().min(1000).max(60000).default(5000),
  initialPaperEquity: z.coerce.number().min(500).max(100_000_000).default(25000),
  preset: PresetNameSchema.default('8Sleeve_Dual'),
  riskProfile: z.enum(['BALANCED', 'AGGRESSIVE', 'CUSTOM']).default('BALANCED'),
  orderMode: OrderModeSchema.default('POST_ONLY_LIMIT'),
  confirmationText: z.string().optional(),
});
export type CreateBybitAccountInput = z.infer<typeof CreateBybitAccountInputSchema>;

export const UpdateBybitAccountInputSchema = z.object({
  name: z.string().trim().min(2, 'Account name must be at least 2 characters').max(64).optional(),
  label: z.string().trim().max(48).optional(),
  bybitUid: z.string().trim().max(32).optional(),
  mode: TradingModeSchema.optional(),
  credentialSource: CredentialSourceSchema.optional(),
  envPrefix: EnvPrefixSchema.optional(),
  apiKey: z.string().trim().max(128).optional(),
  apiSecret: z.string().trim().max(256).optional(),
  clearStoredCredentials: z.boolean().optional(),
  recvWindow: z.coerce.number().int().min(1000).max(60000).optional(),
  initialPaperEquity: z.coerce.number().min(500).max(100_000_000).optional(),
  confirmationText: z.string().optional(),
});
export type UpdateBybitAccountInput = z.infer<typeof UpdateBybitAccountInputSchema>;

export const AccountConnectionTestResultSchema = z.object({
  ok: z.boolean(),
  accountId: z.string(),
  mode: TradingModeSchema,
  latencyMs: z.number(),
  totalEquityUsdt: z.number().nullable(),
  availableBalanceUsdt: z.number().nullable(),
  message: z.string(),
});
export type AccountConnectionTestResult = z.infer<typeof AccountConnectionTestResultSchema>;

export const AccountPortfolioRefreshResultSchema = z.object({
  ok: z.boolean(),
  accountId: z.string(),
  accountName: z.string(),
  mode: TradingModeSchema,
  walletSynced: z.boolean(),
  positionsSynced: z.boolean(),
  totalEquityUsdt: z.number().nullable(),
  availableBalanceUsdt: z.number().nullable(),
  openPositionCount: z.number().int(),
  importedPositions: z.number().int(),
  updatedPositions: z.number().int(),
  closedPositions: z.number().int(),
  coinCount: z.number().int(),
  latencyMs: z.number(),
  syncedAt: z.number().int(),
  message: z.string(),
});
export type AccountPortfolioRefreshResult = z.infer<typeof AccountPortfolioRefreshResultSchema>;

export const PortfolioRefreshResponseSchema = z.object({
  ok: z.boolean(),
  refreshedCount: z.number().int(),
  failedCount: z.number().int(),
  results: z.array(AccountPortfolioRefreshResultSchema),
  result: AccountPortfolioRefreshResultSchema.optional(),
  message: z.string(),
});
export type PortfolioRefreshResponse = z.infer<typeof PortfolioRefreshResponseSchema>;

export const AccountProvisionStatusSchema = z.enum(['OK', 'SKIPPED', 'WARN', 'ERROR']);
export type AccountProvisionStatus = z.infer<typeof AccountProvisionStatusSchema>;

export const AccountProvisionStepSchema = z.object({
  step: z.string(),
  status: AccountProvisionStatusSchema,
  detail: z.string(),
});
export type AccountProvisionStep = z.infer<typeof AccountProvisionStepSchema>;

export const AccountProvisionResultSchema = z.object({
  accountId: z.string(),
  mode: TradingModeSchema,
  strategyId: z.string().nullable(),
  strategyName: z.string(),
  executedAt: z.number().int(),
  steps: z.array(AccountProvisionStepSchema),
});
export type AccountProvisionResult = z.infer<typeof AccountProvisionResultSchema>;

export const DashboardStateSchema = z.object({
  selectedAccountId: z.string(),
  selectedAccountName: z.string(),
  isConsolidated: z.boolean(),
  activeAccount: BybitAccountSchema.nullable(),
  accounts: z.array(AccountSummarySchema),
  config: BotConfigSchema,
  kpis: PortfolioKpisSchema,
  wallet: WalletSnapshotSchema,
  wsHealth: WsHealthSchema,
  tickers: z.record(SymbolSchema, TickerPriceSchema),
  orderbooks: z.record(SymbolSchema, OrderbookQuoteSchema),
  sleeves: z.array(SleeveStateSchema),
  positions: z.array(PositionSchema),
  netExposures: z.array(NetSymbolExposureSchema),
  recentOrders: z.array(OrderRecordSchema),
  recentFills: z.array(FillRecordSchema),
  executionStats: ExecutionStatsSchema,
  fundingEvents: z.array(FundingEventSchema),
  recentTrades: z.array(TradeRecordSchema),
  equityHistory: z.array(EquitySnapshotSchema),
  monthlyReturns: z.array(MonthlyReturnSchema),
  dailyReturns: z.array(DailyReturnSchema),
  recentLogs: z.array(SystemLogSchema),
  agentRuns: z.array(AgentRunSchema),
  pendingProposalCount: z.number().int(),
  alertRules: z.array(z.lazy(() => AlertRuleSchema)).default([]),
  customStrategies: z.array(CustomStrategySummarySchema).default([]),
  unreadNotificationCount: z.number().int().nonnegative().optional(),
  serverTime: z.number().int(),
});
export type DashboardState = z.infer<typeof DashboardStateSchema>;

export const ChartPayloadSchema = z.object({
  accountId: z.string().optional(),
  symbol: SymbolSchema,
  timeframe: TimeframeSchema,
  candles: z.array(CandleSchema),
  indicators: z.array(IndicatorSnapshotSchema),
  activePositions: z.array(PositionSchema),
  trades: z.array(TradeRecordSchema),
});
export type ChartPayload = z.infer<typeof ChartPayloadSchema>;

export const UpdatePositionStopsInputSchema = z.object({
  stopLoss: z.coerce.number().finite().positive('Stop-loss must be a positive price'),
  takeProfit: z.coerce.number().finite().positive('Take-profit must be a positive price').nullable().optional(),
});
export type UpdatePositionStopsInput = z.infer<typeof UpdatePositionStopsInputSchema>;

export const TestAlertInputSchema = z.object({
  discordWebhookUrl: z.string().max(500).optional(),
});
export type TestAlertInput = z.infer<typeof TestAlertInputSchema>;

export const TestAlertChannelResultSchema = z.object({
  channel: z.enum(['DISCORD', 'TELEGRAM']),
  sent: z.boolean(),
  message: z.string(),
});
export type TestAlertChannelResult = z.infer<typeof TestAlertChannelResultSchema>;

export const TestAlertResultSchema = z.object({
  ok: z.boolean(),
  message: z.string(),
  channels: z.array(TestAlertChannelResultSchema),
});
export type TestAlertResult = z.infer<typeof TestAlertResultSchema>;

export const CopyStrategyInputSchema = z.object({
  sourceAccountId: z.string().trim().min(1).max(64),
});
export type CopyStrategyInput = z.infer<typeof CopyStrategyInputSchema>;

export const BacktestRequestSchema = z.object({
  accountId: z.string().trim().max(64).optional(),
  preset: PresetNameSchema.default('8Sleeve_Dual'),
  initialEquity: z.coerce.number().min(500).max(100_000_000).default(25000),
  riskPerTradePct: z.coerce.number().min(0.5).max(25).default(6),
  maxLeverage: z.coerce.number().min(1).max(25).default(5),
  slAtrMultiplier: z.coerce.number().min(0.5).max(6).default(2.0),
  slMinDistancePct: z.coerce.number().min(0.5).max(10).default(1.5),
  slMaxDistancePct: z.coerce.number().min(2).max(25).default(12.0),
  tpRMultiple: z.coerce.number().min(1).max(10).default(3.0),
  useTrailingAtrStop: z.boolean().default(false),
  trailingAtrMultiplier: z.coerce.number().min(1).max(6).default(2.5),
  orderMode: OrderModeSchema.default('POST_ONLY_LIMIT'),
  btcTimeframeOverride: TimeframeSchema.default('4H'),
  maxGrossLeverageCap: z.coerce.number().min(1).max(25).default(6),
  symbols: z.array(SymbolSchema).min(1).max(8).optional(),
});
export type BacktestRequest = z.infer<typeof BacktestRequestSchema>;

export const BacktestSleeveSummarySchema = z.object({
  sleeveId: z.string(),
  symbol: SymbolSchema,
  engine: EngineTypeSchema,
  timeframe: TimeframeSchema,
  trades: z.number().int(),
  wins: z.number().int(),
  winRatePct: z.number(),
  netPnl: z.number(),
  returnPct: z.number(),
  profitFactor: z.number(),
  avgRMultiple: z.number(),
});
export type BacktestSleeveSummary = z.infer<typeof BacktestSleeveSummarySchema>;

export const BacktestEquityPointSchema = z.object({
  timestamp: z.number().int(),
  equity: z.number(),
  drawdownPct: z.number(),
});
export type BacktestEquityPoint = z.infer<typeof BacktestEquityPointSchema>;

export const BacktestResultSchema = z.object({
  initialEquity: z.number(),
  finalEquity: z.number(),
  netPnl: z.number(),
  totalReturnPct: z.number(),
  maxDrawdownPct: z.number(),
  sharpeRatio: z.number(),
  profitFactor: z.number(),
  winRatePct: z.number(),
  avgRMultiple: z.number(),
  totalTrades: z.number().int(),
  totalFees: z.number(),
  barsSimulated: z.number().int(),
  startTime: z.number().int(),
  endTime: z.number().int(),
  equityCurve: z.array(BacktestEquityPointSchema),
  sleeveSummaries: z.array(BacktestSleeveSummarySchema),
  recentTrades: z.array(TradeRecordSchema),
});
export type BacktestResult = z.infer<typeof BacktestResultSchema>;

export const PartialCloseInputSchema = z.object({
  closePct: z.coerce.number().finite().min(5).max(100),
});
export type PartialCloseInput = z.infer<typeof PartialCloseInputSchema>;

export const ManualOrderInputSchema = z.object({
  sleeveId: z.string().trim().min(1).max(64),
  side: PositionSideSchema,
  riskPctOverride: z.coerce.number().finite().min(0.25).max(25).optional(),
  stopLoss: z.coerce.number().finite().positive().optional(),
  takeProfit: z.coerce.number().finite().positive().nullable().optional(),
});
export type ManualOrderInput = z.infer<typeof ManualOrderInputSchema>;

export const AlertRuleTypeSchema = z.enum([
  'PRICE_ABOVE',
  'PRICE_BELOW',
  'DRAWDOWN_ABOVE',
  'FUNDING_ABS_ABOVE',
  'MMR_ABOVE',
  'WS_DISCONNECT',
  'POSITION_PNL_PCT_ABOVE',
  'POSITION_PNL_PCT_BELOW',
]);
export type AlertRuleType = z.infer<typeof AlertRuleTypeSchema>;

export const AlertRuleSchema = z.object({
  id: z.string(),
  accountId: z.string(),
  accountName: z.string().optional(),
  ruleType: AlertRuleTypeSchema,
  symbol: SymbolSchema.nullable(),
  threshold: z.number().positive(),
  note: z.string().max(160),
  enabled: z.boolean(),
  cooldownMin: z.number().int().min(1).max(1440),
  lastTriggeredAt: z.number().int().nullable(),
  triggerCount: z.number().int().min(0),
  createdAt: z.number().int(),
});
export type AlertRule = z.infer<typeof AlertRuleSchema>;

export const CreateAlertRuleInputSchema = z
  .object({
    accountId: z.string().trim().max(64).optional(),
    ruleType: AlertRuleTypeSchema,
    symbol: SymbolSchema.nullable().optional(),
    threshold: z.coerce.number().finite().positive('Threshold must be a positive number'),
    note: z.string().trim().max(160).default(''),
    cooldownMin: z.coerce.number().int().min(1).max(1440).default(15),
  })
  .superRefine((v, ctx) => {
    if (v.ruleType === 'PRICE_ABOVE' || v.ruleType === 'PRICE_BELOW') {
      if (!v.symbol) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['symbol'],
          message: 'Price alerts require a symbol',
        });
      }
      return;
    }
    if (v.ruleType === 'DRAWDOWN_ABOVE' || v.ruleType === 'MMR_ABOVE') {
      if (v.threshold > 100) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['threshold'],
          message: 'Percentage threshold must be between 0 and 100%',
        });
      }
      return;
    }
    if (v.ruleType === 'FUNDING_ABS_ABOVE') {
      if (v.threshold > 10) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['threshold'],
          message: 'Funding rate spike threshold must be <= 10% per interval',
        });
      }
      return;
    }
    if (v.ruleType === 'WS_DISCONNECT') {
      if (v.threshold > 3600) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['threshold'],
          message: 'Disconnect threshold must be <= 3600 seconds',
        });
      }
      return;
    }
    if (v.ruleType === 'POSITION_PNL_PCT_ABOVE' || v.ruleType === 'POSITION_PNL_PCT_BELOW') {
      if (v.threshold > 1000) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['threshold'],
          message: 'Position PnL % threshold must be <= 1000%',
        });
      }
    }
  });
export type CreateAlertRuleInput = z.infer<typeof CreateAlertRuleInputSchema>;

export const UpdateAlertRuleInputSchema = z.object({
  enabled: z.boolean().optional(),
  threshold: z.coerce.number().finite().positive().optional(),
  cooldownMin: z.coerce.number().int().min(1).max(1440).optional(),
  note: z.string().trim().max(160).optional(),
});
export type UpdateAlertRuleInput = z.infer<typeof UpdateAlertRuleInputSchema>;

export const OptimizeObjectiveSchema = z.enum([
  'SHARPE',
  'RETURN_DD',
  'PROFIT_FACTOR',
  'NET_RETURN',
]);
export type OptimizeObjective = z.infer<typeof OptimizeObjectiveSchema>;

export const OptimizeBacktestRequestSchema = BacktestRequestSchema.extend({
  slAtrValues: z.array(z.coerce.number().min(0.5).max(6)).min(1).max(5).default([1.5, 2.0, 2.5, 3.0]),
  tpRValues: z.array(z.coerce.number().min(1).max(10)).min(1).max(5).default([2.0, 3.0, 4.0]),
  trailingOptions: z.array(z.boolean()).min(1).max(2).default([false, true]),
  objective: OptimizeObjectiveSchema.default('SHARPE'),
});
export type OptimizeBacktestRequest = z.infer<typeof OptimizeBacktestRequestSchema>;

export const OptimizeCandidateSchema = z.object({
  rank: z.number().int(),
  slAtrMultiplier: z.number(),
  tpRMultiple: z.number(),
  useTrailingAtrStop: z.boolean(),
  trailingAtrMultiplier: z.number(),
  totalReturnPct: z.number(),
  netPnl: z.number(),
  maxDrawdownPct: z.number(),
  returnToDrawdown: z.number(),
  sharpeRatio: z.number(),
  profitFactor: z.number(),
  winRatePct: z.number(),
  avgRMultiple: z.number(),
  totalTrades: z.number().int(),
  score: z.number(),
});
export type OptimizeCandidate = z.infer<typeof OptimizeCandidateSchema>;

export const OptimizeBacktestResultSchema = z.object({
  objective: OptimizeObjectiveSchema,
  evaluatedCount: z.number().int(),
  durationMs: z.number(),
  barsSimulated: z.number().int(),
  candidates: z.array(OptimizeCandidateSchema),
});
export type OptimizeBacktestResult = z.infer<typeof OptimizeBacktestResultSchema>;

export const WsBroadcastMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('state:snapshot'),
    payload: DashboardStateSchema,
  }),
  z.object({
    type: z.literal('ticker:update'),
    payload: z.object({
      selectedAccountId: z.string(),
      accounts: z.array(AccountSummarySchema),
      tickers: z.record(SymbolSchema, TickerPriceSchema),
      orderbooks: z.record(SymbolSchema, OrderbookQuoteSchema),
      positions: z.array(PositionSchema),
      kpis: PortfolioKpisSchema,
      wsHealth: WsHealthSchema,
      serverTime: z.number().int(),
    }),
  }),
  z.object({
    type: z.literal('log:append'),
    payload: SystemLogSchema,
  }),
  z.object({
    type: z.literal('action:append'),
    payload: z.lazy(() => StrategyActionRecordSchema),
  }),
  z.object({
    type: z.literal('notification:append'),
    payload: z.lazy(() => NotificationItemSchema),
  }),
  z.object({
    type: z.literal('uta:update'),
    payload: z.record(z.string(), z.unknown()),
  }),
  z.object({
    type: z.literal('uta:action'),
    payload: z.record(z.string(), z.unknown()),
  }),
]);
export type WsBroadcastMessage = z.infer<typeof WsBroadcastMessageSchema>;

// ============================================================================
// Isolated Strategy Lab Schemas (v7)
// ============================================================================

export const LabDataSourceSchema = z.enum(['BYBIT_PUBLIC', 'CSV_IMPORT']);
export type LabDataSource = z.infer<typeof LabDataSourceSchema>;

export const LabRunSourceTypeSchema = z.enum(['PRESET', 'CUSTOM_SPEC']);
export type LabRunSourceType = z.infer<typeof LabRunSourceTypeSchema>;

export const LabRunStatusSchema = z.enum(['RUNNING', 'COMPLETED', 'CANCELLED', 'FAILED']);
export type LabRunStatus = z.infer<typeof LabRunStatusSchema>;

export const LabExitReasonSchema = z.enum([
  'STOP_LOSS',
  'ISO_LIQ',
  'TAKE_PROFIT',
  'TRAILING_STOP',
  'TIME_STOP',
  'FUNDING_EXIT',
  'SIGNAL_EXIT',
  'END_OF_TEST',
]);
export type LabExitReason = z.infer<typeof LabExitReasonSchema>;

export const LabUniverseModeSchema = z.enum([
  'SELECTED',
  'ALL_SYNCED',
  'DYNAMIC_EXCHANGE_WIDE',
]);
export type LabUniverseMode = z.infer<typeof LabUniverseModeSchema>;

export const LabShortCompoundingModeSchema = z.enum([
  'MTM_EQUITY',
  'SLEEVE_REBALANCE_FROZEN',
]);
export type LabShortCompoundingMode = z.infer<typeof LabShortCompoundingModeSchema>;

export const LabSymbolStatusSchema = z.enum(['ACTIVE', 'DELISTED', 'IMPORTED']);
export type LabSymbolStatus = z.infer<typeof LabSymbolStatusSchema>;

export const LabRunConfigSchema = z.object({
  name: z.string().trim().min(1).max(120).default('Strategy Lab Run'),
  sourceType: LabRunSourceTypeSchema.default('PRESET'),
  preset: PresetNameSchema.nullable().default('D34_ST34_ISO1Pct'),
  strategyId: z.string().trim().max(80).nullable().default(null),
  inlineSpecJson: z.string().max(256 * 1024).nullable().optional(),
  universeMode: LabUniverseModeSchema.optional(),
  symbols: z
    .array(SymbolSchema)
    .min(0)
    .max(1500)
    .default(['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'DOGEUSDT']),
  benchmarkSymbol: SymbolSchema.default('BTCUSDT'),
  timeframe: TimeframeSchema.default('4H'),
  startTs: z.coerce.number().int().positive().nullable().default(null),
  endTs: z.coerce.number().int().positive().nullable().default(null),
  initialEquity: z.coerce.number().min(500).max(100_000_000).default(25000),
  feeBpsTaker: z.coerce.number().min(0).max(100).default(5.5),
  feeBpsMaker: z.coerce.number().min(0).max(100).default(2.0),
  slippageBps: z.coerce.number().min(0).max(100).default(2.0),
  stopLossSlippageBps: z.coerce.number().min(0).max(2000).optional(),
  exitFillTiming: z.enum(['SAME_BAR_CLOSE', 'NEXT_BAR_OPEN']).optional(),
  shortCompoundingMode: LabShortCompoundingModeSchema.optional(),
  reentryLockoutAfterStop: z.boolean().optional(),
  includeFunding: z.boolean().default(true),
  isolatedMarginCapPct: z.coerce.number().min(0.1).max(100).nullable().default(1.0),
  maxConcurrentPositions: z.coerce.number().int().min(1).max(50).default(4),
  cooldownBars: z.coerce.number().int().min(0).max(100).default(6),
  riskPerTradePct: z.coerce.number().min(0.1).max(25).default(1.0),
  maxLeverage: z.coerce.number().min(1).max(25).default(5),
  maxGrossLeverageCap: z.coerce.number().min(1).max(25).default(5),
  slAtrMultiplier: z.coerce.number().min(0.25).max(15).default(2.5),
  slMinDistancePct: z.coerce.number().min(0.1).max(50).default(1.5),
  slMaxDistancePct: z.coerce.number().min(0.5).max(60).default(10.0),
  tpRMultiple: z.coerce.number().min(0.5).max(50).nullable().default(null),
  useTrailingAtrStop: z.boolean().default(false),
  trailingAtrMultiplier: z.coerce.number().min(0.5).max(10).default(2.5),
  orderMode: OrderModeSchema.default('POST_ONLY_LIMIT'),
  enablePyramiding: z.boolean().optional().default(false),
});
export type LabRunConfig = z.infer<typeof LabRunConfigSchema>;

export const LabRunMetricsSchema = z.object({
  finalEquity: z.number(),
  retPct: z.number(),
  cagrPct: z.number(),
  sharpe: z.number(),
  sortino: z.number(),
  maxDdPct: z.number(),
  calmar: z.number(),
  profitFactor: z.number(),
  trades: z.number().int(),
  winRate: z.number(),
  avgWinPct: z.number(),
  avgLossPct: z.number(),
  worstTradePct: z.number(),
  tradesOver1PctLoss: z.number().int(),
  isoLiqCount: z.number().int(),
  feesPaidPct: z.number(),
  fundingPaidPct: z.number(),
  spotCollateralRebalances: z.number().int().optional(),
  spotBtcQtyFinal: z.number().nonnegative().optional(),
  usdtBorrowInterestUsdt: z.number().nonnegative().optional(),
  minEffectiveCollateralRatio: z.number().nullable().optional(),
  effectiveBtcHaircutPct: z.number().nullable().optional(),
  shortCompoundingMode: LabShortCompoundingModeSchema.optional(),
  parityNotes: z.array(z.string()).optional(),
  yearlyRetPct: z.record(z.string(), z.number()),
  benchmarkRetPct: z.number().optional(),
  yearlyBenchmarkRetPct: z.record(z.string(), z.number()).optional(),
  barsSimulated: z.number().int().nonnegative().optional(),
  startTime: z.number().int().optional(),
  endTime: z.number().int().optional(),
  symbolsEvaluated: z.number().int().nonnegative().optional(),
});
export type LabRunMetrics = z.infer<typeof LabRunMetricsSchema>;

export const LabTradeRecordSchema = z.object({
  id: z.string(),
  runId: z.string(),
  symbol: SymbolSchema,
  engine: EngineTypeSchema,
  side: PositionSideSchema,
  qty: z.number(),
  entryPrice: z.number(),
  exitPrice: z.number(),
  entryTime: z.number().int(),
  exitTime: z.number().int(),
  stopLoss: z.number(),
  exitReason: LabExitReasonSchema,
  unitIndex: z.number().int(),
  grossPnl: z.number(),
  feesUsdt: z.number(),
  fundingUsdt: z.number(),
  netPnl: z.number(),
  pnlPctEquity: z.number(),
  rMultiple: z.number(),
});
export type LabTradeRecord = z.infer<typeof LabTradeRecordSchema>;

export const LabDatasetCoverageSchema = z.object({
  symbol: SymbolSchema,
  timeframe: TimeframeSchema,
  barCount: z.number().int(),
  minOpenTime: z.number().int().nullable(),
  maxOpenTime: z.number().int().nullable(),
  sources: z.array(LabDataSourceSchema),
  fundingCount: z.number().int(),
  fundingMinTime: z.number().int().nullable(),
  fundingMaxTime: z.number().int().nullable(),
  status: LabSymbolStatusSchema.optional(),
  listingTime: z.number().int().positive().nullable().optional(),
});
export type LabDatasetCoverage = z.infer<typeof LabDatasetCoverageSchema>;

export const LabRunSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  strategyId: z.string().nullable(),
  sourceType: LabRunSourceTypeSchema,
  preset: PresetNameSchema.nullable(),
  timeframe: TimeframeSchema,
  status: LabRunStatusSchema,
  config: LabRunConfigSchema,
  metrics: LabRunMetricsSchema.nullable(),
  errorText: z.string().nullable(),
  promotedStrategyId: z.string().nullable(),
  deployedAccountId: z.string().nullable(),
  deployedAt: z.number().int().nullable(),
  createdAt: z.number().int(),
  completedAt: z.number().int().nullable(),
});
export type LabRunSummary = z.infer<typeof LabRunSummarySchema>;

export const LabExitReasonStatSchema = z.object({
  reason: LabExitReasonSchema,
  count: z.number().int().nonnegative(),
  winCount: z.number().int().nonnegative(),
  netPnlUsdt: z.number(),
  avgPctEquity: z.number().optional(),
  avgR: z.number().optional(),
  avgHoldHours: z.number().optional(),
});
export type LabExitReasonStat = z.infer<typeof LabExitReasonStatSchema>;

export const LabSideStatSchema = z.object({
  count: z.number().int().nonnegative(),
  winCount: z.number().int().nonnegative(),
  winRatePct: z.number(),
  netPnlUsdt: z.number(),
  avgR: z.number(),
});
export type LabSideStat = z.infer<typeof LabSideStatSchema>;

export const LabSymbolStatSchema = z.object({
  symbol: SymbolSchema,
  count: z.number().int().nonnegative(),
  winCount: z.number().int().nonnegative(),
  winRatePct: z.number(),
  netPnlUsdt: z.number(),
  avgR: z.number(),
});
export type LabSymbolStat = z.infer<typeof LabSymbolStatSchema>;

export const LabYearlyExitCountsSchema = z.object({
  sl: z.number().int().nonnegative(),
  tp: z.number().int().nonnegative(),
  time: z.number().int().nonnegative(),
  fund: z.number().int().nonnegative(),
  signal: z.number().int().nonnegative(),
  trail: z.number().int().nonnegative(),
  isoLiq: z.number().int().nonnegative(),
  endOfTest: z.number().int().nonnegative(),
});
export type LabYearlyExitCounts = z.infer<typeof LabYearlyExitCountsSchema>;

export const LabYearlyTradeStatSchema = z.object({
  year: z.string(),
  trades: z.number().int().nonnegative(),
  winCount: z.number().int().nonnegative(),
  lossCount: z.number().int().nonnegative(),
  breakevenCount: z.number().int().nonnegative(),
  winRatePct: z.number(),
  profitFactor: z.number(),
  avgPctEquity: z.number(),
  grossPnlUsdt: z.number(),
  feesUsdt: z.number(),
  fundingUsdt: z.number(),
  netPnlUsdt: z.number(),
  avgHoldHours: z.number(),
  exitCounts: LabYearlyExitCountsSchema,
});
export type LabYearlyTradeStat = z.infer<typeof LabYearlyTradeStatSchema>;

export const LabHighlightTradeSchema = z.object({
  symbol: SymbolSchema,
  side: PositionSideSchema,
  entryTime: z.number().int(),
  exitTime: z.number().int(),
  exitReason: LabExitReasonSchema,
  grossPnl: z.number(),
  feesUsdt: z.number(),
  fundingUsdt: z.number(),
  netPnl: z.number(),
  pnlPctEquity: z.number(),
  rMultiple: z.number(),
});
export type LabHighlightTrade = z.infer<typeof LabHighlightTradeSchema>;

export const LabTradeSummarySchema = z.object({
  totalTrades: z.number().int().nonnegative(),
  winCount: z.number().int().nonnegative(),
  lossCount: z.number().int().nonnegative(),
  breakevenCount: z.number().int().nonnegative(),
  grossPnlUsdt: z.number(),
  feesUsdt: z.number(),
  fundingUsdt: z.number(),
  netPnlUsdt: z.number(),
  avgWinUsdt: z.number(),
  avgLossUsdt: z.number(),
  expectancyUsdt: z.number(),
  avgR: z.number(),
  medianR: z.number().nullable().optional(),
  avgPctEquity: z.number().optional(),
  payoffRatio: z.number(),
  bestTradeUsdt: z.number(),
  worstTradeUsdt: z.number(),
  bestTradePct: z.number(),
  worstTradePct: z.number(),
  avgHoldHours: z.number(),
  maxWinStreak: z.number().int().nonnegative(),
  maxLossStreak: z.number().int().nonnegative(),
  longStats: LabSideStatSchema,
  shortStats: LabSideStatSchema,
  exitReasons: z.array(LabExitReasonStatSchema),
  uniqueSymbolsTraded: z.number().int().nonnegative().optional(),
  topSymbols: z.array(LabSymbolStatSchema).optional(),
  worstSymbols: z.array(LabSymbolStatSchema).optional(),
  yearlyStats: z.array(LabYearlyTradeStatSchema).optional(),
  topWorstTrades: z.array(LabHighlightTradeSchema).optional(),
  topBestTrades: z.array(LabHighlightTradeSchema).optional(),
});
export type LabTradeSummary = z.infer<typeof LabTradeSummarySchema>;

export const LabRunDetailSchema = LabRunSummarySchema.extend({
  strategySpecJson: z.string().nullable(),
  equityCurve: z.array(BacktestEquityPointSchema),
  trades: z.array(LabTradeRecordSchema),
  totalTradesCount: z.number().int(),
  tradesPage: z.number().int(),
  tradesPageSize: z.number().int(),
  tradeSummary: LabTradeSummarySchema.optional(),
});
export type LabRunDetail = z.infer<typeof LabRunDetailSchema>;

export const LabSyncDatasetsInputSchema = z
  .object({
    symbols: z
      .array(SymbolSchema)
      .min(0)
      .max(1500)
      .default(['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'DOGEUSDT']),
    syncAllActiveLinearPerps: z.boolean().optional().default(false),
    timeframe: TimeframeSchema.default('4H'),
    startTs: z.coerce.number().int().positive(),
    endTs: z.coerce.number().int().positive(),
    includeFunding: z.boolean().default(true),
  })
  .refine((v) => v.syncAllActiveLinearPerps || v.symbols.length >= 1, {
    message: 'Provide at least 1 symbol or enable syncAllActiveLinearPerps',
    path: ['symbols'],
  });
export type LabSyncDatasetsInput = z.infer<typeof LabSyncDatasetsInputSchema>;

export const LabImportCsvInputSchema = z.object({
  symbol: SymbolSchema,
  timeframe: TimeframeSchema,
  csvText: z.string().min(10).max(15 * 1024 * 1024),
  fundingCsvText: z.string().max(5 * 1024 * 1024).optional(),
  status: LabSymbolStatusSchema.optional(),
  listingTime: z.coerce.number().int().positive().nullable().optional(),
});
export type LabImportCsvInput = z.infer<typeof LabImportCsvInputSchema>;

export const LabBulkImportFileSchema = z.object({
  filename: z.string().trim().min(1).max(200),
  symbol: SymbolSchema.optional(),
  timeframe: TimeframeSchema.optional(),
  csvText: z.string().min(10).max(15 * 1024 * 1024),
  fundingCsvText: z.string().max(5 * 1024 * 1024).optional(),
  status: LabSymbolStatusSchema.optional(),
  listingTime: z.coerce.number().int().positive().nullable().optional(),
});
export type LabBulkImportFile = z.infer<typeof LabBulkImportFileSchema>;

export const LabBulkImportInputSchema = z.object({
  defaultTimeframe: TimeframeSchema.default('1D'),
  defaultStatus: LabSymbolStatusSchema.default('IMPORTED'),
  files: z.array(LabBulkImportFileSchema).min(1).max(500),
});
export type LabBulkImportInput = z.infer<typeof LabBulkImportInputSchema>;

export const LabDeployInputSchema = z.object({
  accountId: z.string().trim().min(1).max(64),
  strategyName: z.string().trim().min(2).max(100).optional(),
  strategyId: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9._-]{2,80}$/)
    .optional(),
  executeInitialSpotRebalance: z.boolean().optional(),
});
export type LabDeployInput = z.infer<typeof LabDeployInputSchema>;

// ============================================================================
// Pre-Close 00:00 UTC Rebalance Dry-Run Preview
// ============================================================================
export const RebalancePreviewExitSchema = z.object({
  sleeveId: z.string(),
  symbol: SymbolSchema,
  side: PositionSideSchema,
  reason: z.string(),
  exitType: ExitReasonSchema,
  barsHeld: z.number().int().nonnegative(),
  maxHoldBars: z.number().int().positive().nullable(),
  unrealizedPnlUsdt: z.number(),
  sumFunding24hPct: z.number().nullable(),
  cumFundingPct: z.number(),
  fundingIntervalHour: z.number().int().positive().nullable(),
  hoursToDelisting: z.number().nullable(),
});
export type RebalancePreviewExit = z.infer<typeof RebalancePreviewExitSchema>;

export const RebalanceCandidateStatusSchema = z.enum([
  'WOULD_ENTER',
  'ALREADY_OPEN',
  'SLOTS_FULL',
  'FILTERED_BENCHMARK',
  'FILTERED_FUNDING',
  'FILTERED_HISTORY',
  'FILTERED_SPREAD',
  'FILTERED_DELISTING',
  'SIGNAL_INACTIVE',
]);
export type RebalanceCandidateStatus = z.infer<typeof RebalanceCandidateStatusSchema>;

export const RebalancePreviewCandidateSchema = z.object({
  rank: z.number().int().positive(),
  symbol: SymbolSchema,
  lastPrice: z.number(),
  ret24hPct: z.number(),
  turnover24hUsdt: z.number(),
  spreadBps: z.number(),
  sumFunding24hPct: z.number().nullable(),
  fundingIntervalHour: z.number().int().positive(),
  historyBars: z.number().int().nonnegative(),
  minHistoryBars: z.number().int().nonnegative(),
  hoursToDelisting: z.number().nullable(),
  status: RebalanceCandidateStatusSchema,
  detail: z.string(),
});
export type RebalancePreviewCandidate = z.infer<typeof RebalancePreviewCandidateSchema>;

export const RebalancePreviewResponseSchema = z.object({
  accountId: z.string(),
  accountName: z.string(),
  mode: TradingModeSchema,
  strategyName: z.string(),
  timeframe: TimeframeSchema,
  generatedAt: z.number().int(),
  nextCloseAt: z.number().int(),
  benchmarkSymbol: SymbolSchema,
  benchmarkRet24hPct: z.number().nullable(),
  benchmarkGatePassed: z.boolean(),
  openPositionsCount: z.number().int().nonnegative(),
  projectedExitsCount: z.number().int().nonnegative(),
  maxConcurrentPositions: z.number().int().positive(),
  availableSlotsAfterExits: z.number().int().nonnegative(),
  exits: z.array(RebalancePreviewExitSchema),
  candidates: z.array(RebalancePreviewCandidateSchema),
  spotOverlay: z
    .object({
      enabled: z.boolean(),
      symbol: SymbolSchema,
      rebalanceFreq: z.enum(['MONTHLY', 'QUARTERLY', 'NONE']),
      isDueAtNextClose: z.boolean(),
      currentWeightPct: z.number(),
      targetWeightPct: z.number(),
      projectedAction: z.enum(['BUY_BTC', 'SELL_BTC', 'HOLD']),
      projectedDeltaBtc: z.number(),
      projectedDeltaUsdt: z.number(),
      usdtBorrowUsdt: z.number(),
      lastRebalanceAt: z.number().int(),
    })
    .nullable(),
  guardrails: z.object({
    accountImRatePct: z.number().nullable(),
    accountMmRatePct: z.number().nullable(),
    utaMaxMmRatePct: z.number(),
    utaMaxBorrowUsdt: z.number(),
    delistingGuardHours: z.number().int(),
    maxEntrySpreadBps: z.number(),
    autoDeleverageEnabled: z.boolean(),
    warnings: z.array(z.string()),
  }),
});
export type RebalancePreviewResponse = z.infer<typeof RebalancePreviewResponseSchema>;

// ============================================================================
// Live vs. Strategy Lab Parity & Drift Attribution
// ============================================================================
export const LiveParityAttributionSchema = z.object({
  accountId: z.string(),
  accountName: z.string(),
  mode: TradingModeSchema,
  runId: z.string(),
  runName: z.string(),
  windowStartTs: z.number().int(),
  windowEndTs: z.number().int(),
  live: z.object({
    returnPct: z.number(),
    tradeCount: z.number().int(),
    realizedPnlUsdt: z.number(),
    feesUsdt: z.number(),
    fundingUsdt: z.number(),
    avgSlippageBps: z.number(),
    makerFillRatePct: z.number(),
    btcSpotValueUsdt: z.number(),
    usdtBorrowUsdt: z.number(),
  }),
  lab: z.object({
    returnPct: z.number(),
    tradeCount: z.number().int(),
    realizedPnlUsdt: z.number(),
    feesUsdt: z.number(),
    fundingUsdt: z.number(),
    expectedSlippageBps: z.number(),
    borrowInterestUsdt: z.number(),
  }),
  drift: z.object({
    returnDriftPct: z.number(),
    tradeCountDiff: z.number().int(),
    feeDiffUsdt: z.number(),
    fundingDiffUsdt: z.number(),
    slippageDiffBps: z.number(),
    status: z.enum(['ALIGNED', 'MODERATE_DRIFT', 'HIGH_DRIFT']),
    notes: z.array(z.string()),
  }),
});
export type LiveParityAttribution = z.infer<typeof LiveParityAttributionSchema>;

// ============================================================================
// Strategy Lab Research Suite (Walk-Forward, Parameter Sweep, Stress, Combiner)
// ============================================================================
export const LabWalkForwardInputSchema = z.object({
  runId: z.string().trim().min(1).max(80),
  folds: z.coerce.number().int().min(2).max(6).default(4),
  inSampleRatio: z.coerce.number().min(0.5).max(0.85).default(0.7),
});
export type LabWalkForwardInput = z.infer<typeof LabWalkForwardInputSchema>;

export const LabWalkForwardFoldSchema = z.object({
  fold: z.number().int(),
  inSampleStart: z.number().int(),
  inSampleEnd: z.number().int(),
  outOfSampleStart: z.number().int(),
  outOfSampleEnd: z.number().int(),
  isReturnPct: z.number(),
  isSharpe: z.number(),
  isMaxDdPct: z.number(),
  isTrades: z.number().int(),
  oosReturnPct: z.number(),
  oosSharpe: z.number(),
  oosMaxDdPct: z.number(),
  oosWinRatePct: z.number(),
  oosTrades: z.number().int(),
});
export type LabWalkForwardFold = z.infer<typeof LabWalkForwardFoldSchema>;

export const LabWalkForwardResultSchema = z.object({
  runId: z.string(),
  runName: z.string(),
  folds: z.array(LabWalkForwardFoldSchema),
  avgIsSharpe: z.number(),
  avgOosSharpe: z.number(),
  oosSharpeRetentionPct: z.number(),
  avgOosReturnPct: z.number(),
  worstOosMaxDdPct: z.number(),
  verdict: z.enum(['ROBUST', 'BORDERLINE', 'OVERFIT_RISK']),
});
export type LabWalkForwardResult = z.infer<typeof LabWalkForwardResultSchema>;

export const LabSweepParamKeySchema = z.enum([
  'slAtrMultiplier',
  'tpRMultiple',
  'maxConcurrentPositions',
  'riskPerTradePct',
  'maxHoldBars',
  'slotNotionalPct',
  'feeBpsTaker',
  'slippageBps',
]);
export type LabSweepParamKey = z.infer<typeof LabSweepParamKeySchema>;

export const LabParameterSweepInputSchema = z.object({
  runId: z.string().trim().min(1).max(80),
  paramX: LabSweepParamKeySchema,
  valuesX: z.array(z.coerce.number().finite()).min(2).max(5),
  paramY: LabSweepParamKeySchema,
  valuesY: z.array(z.coerce.number().finite()).min(2).max(5),
});
export type LabParameterSweepInput = z.infer<typeof LabParameterSweepInputSchema>;

export const LabParameterSweepCellSchema = z.object({
  x: z.number(),
  y: z.number(),
  totalReturnPct: z.number(),
  sharpeRatio: z.number(),
  maxDrawdownPct: z.number(),
  profitFactor: z.number(),
  totalTrades: z.number().int(),
});
export type LabParameterSweepCell = z.infer<typeof LabParameterSweepCellSchema>;

export const LabParameterSweepResultSchema = z.object({
  runId: z.string(),
  runName: z.string(),
  paramX: LabSweepParamKeySchema,
  valuesX: z.array(z.number()),
  paramY: LabSweepParamKeySchema,
  valuesY: z.array(z.number()),
  cells: z.array(LabParameterSweepCellSchema),
  bestCell: LabParameterSweepCellSchema.nullable(),
});
export type LabParameterSweepResult = z.infer<typeof LabParameterSweepResultSchema>;

export const LabStressTestInputSchema = z.object({
  runId: z.string().trim().min(1).max(80),
  iterations: z.coerce.number().int().min(100).max(1000).default(400),
  btcCrashPct: z.coerce.number().min(10).max(60).default(30),
});
export type LabStressTestInput = z.infer<typeof LabStressTestInputSchema>;

export const LabStressScenarioSchema = z.object({
  name: z.string(),
  description: z.string(),
  totalReturnPct: z.number(),
  maxDrawdownPct: z.number(),
  sharpeRatio: z.number(),
  deltaReturnPct: z.number(),
});
export type LabStressScenario = z.infer<typeof LabStressScenarioSchema>;

export const LabStressTestResultSchema = z.object({
  runId: z.string(),
  runName: z.string(),
  baselineReturnPct: z.number(),
  baselineMaxDdPct: z.number(),
  baselineSharpe: z.number(),
  monteCarlo: z.object({
    iterations: z.number().int(),
    p5ReturnPct: z.number(),
    p50ReturnPct: z.number(),
    p95ReturnPct: z.number(),
    p50MaxDdPct: z.number(),
    p95MaxDdPct: z.number(),
    probProfitablePct: z.number(),
  }),
  scenarios: z.array(LabStressScenarioSchema),
});
export type LabStressTestResult = z.infer<typeof LabStressTestResultSchema>;

export const LabPortfolioCombineInputSchema = z.object({
  items: z
    .array(
      z.object({
        runId: z.string().trim().min(1).max(80),
        weight: z.coerce.number().positive().max(100),
      })
    )
    .min(2)
    .max(5),
  initialEquity: z.coerce.number().min(100).max(100_000_000).default(25_000),
});
export type LabPortfolioCombineInput = z.infer<typeof LabPortfolioCombineInputSchema>;

export const LabPortfolioCombineResultSchema = z.object({
  components: z.array(
    z.object({
      runId: z.string(),
      name: z.string(),
      normalizedWeightPct: z.number(),
      standaloneReturnPct: z.number(),
      standaloneMaxDdPct: z.number(),
      standaloneSharpe: z.number(),
    })
  ),
  overlapStartTs: z.number().int(),
  overlapEndTs: z.number().int(),
  daysAligned: z.number().int(),
  blended: z.object({
    initialEquity: z.number(),
    finalEquity: z.number(),
    totalReturnPct: z.number(),
    cagrPct: z.number(),
    maxDrawdownPct: z.number(),
    sharpeRatio: z.number(),
    netBtcBeta: z.number().nullable(),
    diversificationRatio: z.number(),
  }),
  correlationMatrix: z.array(z.array(z.number())),
  equityCurve: z.array(BacktestEquityPointSchema),
});
export type LabPortfolioCombineResult = z.infer<typeof LabPortfolioCombineResultSchema>;

// ============================================================================
// Strategy Action & Scan Tracking History (v12)
// ============================================================================
export const StrategyActionCategorySchema = z.enum([
  'SCAN',
  'EVALUATION',
  'ENTRY',
  'EXIT',
  'SKIPPED',
  'REBALANCE',
  'RISK',
  'CONFIG',
]);
export type StrategyActionCategory = z.infer<typeof StrategyActionCategorySchema>;

export const StrategyActionOutcomeSchema = z.enum([
  'EXECUTED',
  'SCANNED',
  'SKIPPED',
  'HOLD',
  'BLOCKED',
  'FAILED',
]);
export type StrategyActionOutcome = z.infer<typeof StrategyActionOutcomeSchema>;

export const ScannedCoinItemSchema = z.object({
  symbol: z.string(),
  rank: z.number().int().positive().nullable().optional(),
  price: z.number().nullable().optional(),
  ret24hPct: z.number().nullable().optional(),
  turnover24hUsdt: z.number().nullable().optional(),
  spreadBps: z.number().nullable().optional(),
  funding24hPct: z.number().nullable().optional(),
  fundingIntervalHour: z.number().int().positive().nullable().optional(),
  listingAgeDays: z.number().nullable().optional(),
  signal: z.string().nullable().optional(),
  decision: z.string(),
  reason: z.string().optional(),
});
export type ScannedCoinItem = z.infer<typeof ScannedCoinItemSchema>;

export const StrategyActionRecordSchema = z.object({
  id: z.number().int(),
  accountId: z.string(),
  accountName: z.string(),
  timestamp: z.number().int(),
  strategyId: z.string().nullable(),
  strategyName: z.string(),
  timeframe: z.string().nullable(),
  category: StrategyActionCategorySchema,
  actionType: z.string(),
  outcome: StrategyActionOutcomeSchema,
  symbol: z.string().nullable(),
  side: PositionSideSchema.nullable(),
  summary: z.string(),
  scannedCount: z.number().int().nonnegative(),
  passedCount: z.number().int().nonnegative(),
  symbolsScanned: z.array(z.string()),
  scannedCoins: z.array(ScannedCoinItemSchema),
  details: z.record(z.string(), z.unknown()).nullable(),
  barCloseTime: z.number().int().nullable(),
});
export type StrategyActionRecord = z.infer<typeof StrategyActionRecordSchema>;

export const StrategyActionStatsSchema = z.object({
  totalEvents: z.number().int().nonnegative(),
  scansCount: z.number().int().nonnegative(),
  entriesCount: z.number().int().nonnegative(),
  exitsCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  rebalancesCount: z.number().int().nonnegative(),
  riskCount: z.number().int().nonnegative(),
  uniqueCoinsScanned: z.number().int().nonnegative(),
  lastActionAt: z.number().int().nullable(),
});
export type StrategyActionStats = z.infer<typeof StrategyActionStatsSchema>;

export const StrategyActionHistoryResponseSchema = z.object({
  accountId: z.string(),
  total: z.number().int().nonnegative(),
  stats: StrategyActionStatsSchema,
  actions: z.array(StrategyActionRecordSchema),
});
export type StrategyActionHistoryResponse = z.infer<typeof StrategyActionHistoryResponseSchema>;

// ============================================================================
// Notification Center, Channel Settings & AI Desk Scheduling (v14)
// ============================================================================

export const NotificationSourceSchema = z.enum([
  'ALERT_RULE',
  'RISK',
  'UTA',
  'AI_DESK',
  'SYSTEM',
]);
export type NotificationSource = z.infer<typeof NotificationSourceSchema>;

export const NotificationSeveritySchema = z.enum(['INFO', 'WARN', 'CRITICAL']);
export type NotificationSeverity = z.infer<typeof NotificationSeveritySchema>;

export const NotificationItemSchema = z.object({
  id: z.string(),
  accountId: z.string(),
  accountName: z.string(),
  source: NotificationSourceSchema,
  severity: NotificationSeveritySchema,
  title: z.string(),
  message: z.string(),
  symbol: z.string().nullable(),
  meta: z.record(z.string(), z.unknown()).nullable().optional(),
  readAt: z.number().int().nullable(),
  createdAt: z.number().int(),
});
export type NotificationItem = z.infer<typeof NotificationItemSchema>;

export const NotificationSettingsSchema = z.object({
  telegramConfigured: z.boolean(),
  telegramSource: z.enum(['STORED', 'ENV', 'NONE']),
  telegramBotTokenMasked: z.string(),
  telegramChatIdMasked: z.string(),
  telegramEnabled: z.boolean(),
  utaDiscordWebhookUrl: z.string(),
  shareWithUta: z.boolean(),
  effectiveDiscordConfigured: z.boolean(),
  updatedAt: z.number().int(),
});
export type NotificationSettings = z.infer<typeof NotificationSettingsSchema>;

export const UpdateNotificationSettingsInputSchema = z.object({
  telegramBotToken: z.string().trim().max(256).optional(),
  telegramChatId: z.string().trim().max(128).optional(),
  clearTelegramCredentials: z.boolean().optional(),
  telegramEnabled: z.boolean().optional(),
  utaDiscordWebhookUrl: z.string().trim().max(500).optional(),
  shareWithUta: z.boolean().optional(),
});
export type UpdateNotificationSettingsInput = z.infer<typeof UpdateNotificationSettingsInputSchema>;

export const AiDeskScheduleCadenceSchema = z.enum(['DAILY_UTC', 'EVERY_12H', 'EVERY_6H']);
export type AiDeskScheduleCadence = z.infer<typeof AiDeskScheduleCadenceSchema>;

export const AiDeskScheduleSchema = z.object({
  accountId: z.string(),
  enabled: z.boolean(),
  cadence: AiDeskScheduleCadenceSchema,
  utcHour: z.number().int().min(0).max(23),
  includeUta: z.boolean(),
  autoDispatchAlerts: z.boolean(),
  lastRunAt: z.number().int().nullable(),
  nextRunAt: z.number().int().nullable(),
  updatedAt: z.number().int(),
});
export type AiDeskSchedule = z.infer<typeof AiDeskScheduleSchema>;

export const UpdateAiDeskScheduleInputSchema = z.object({
  accountId: z.string().trim().max(64).optional(),
  enabled: z.boolean().optional(),
  cadence: AiDeskScheduleCadenceSchema.optional(),
  utcHour: z.coerce.number().int().min(0).max(23).optional(),
  includeUta: z.boolean().optional(),
  autoDispatchAlerts: z.boolean().optional(),
});
export type UpdateAiDeskScheduleInput = z.infer<typeof UpdateAiDeskScheduleInputSchema>;




