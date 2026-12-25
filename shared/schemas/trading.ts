import { z } from 'zod';

export const SymbolSchema = z.enum(['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'DOGEUSDT']);
export type TradingSymbol = z.infer<typeof SymbolSchema>;

export const TimeframeSchema = z.enum(['4H', '12H']);
export type Timeframe = z.infer<typeof TimeframeSchema>;

export const EngineTypeSchema = z.enum(['KELTNER_BREAKOUT', 'SUPERTREND_EMA200']);
export type EngineType = z.infer<typeof EngineTypeSchema>;

export const PresetNameSchema = z.enum(['8Sleeve_Dual', '4Coin_Keltner']);
export type PresetName = z.infer<typeof PresetNameSchema>;

export const TradingModeSchema = z.enum(['PAPER', 'TESTNET', 'MAINNET']);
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
});
export type IndicatorSnapshot = z.infer<typeof IndicatorSnapshotSchema>;

export const BotConfigSchema = z.object({
  mode: TradingModeSchema,
  preset: PresetNameSchema,
  riskProfile: z.enum(['BALANCED', 'AGGRESSIVE', 'CUSTOM']),
  riskPerTradePct: z.number().min(0.5).max(25),
  maxLeverage: z.number().min(1).max(25),
  slAtrMultiplier: z.number().min(0.5).max(6),
  slMinDistancePct: z.number().min(0.5).max(10),
  slMaxDistancePct: z.number().min(2).max(25),
  tpRMultiple: z.number().min(1).max(10),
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
  maxGrossLeverageCap: z.number().min(1).max(25),
  botPaused: z.boolean(),
  dailyDrawdownTripped: z.boolean(),
  lastRebalanceAt: z.number().int(),
  discordWebhookUrl: z.string().max(500).default(''),
  telegramEnabled: z.boolean().default(false),
});
export type BotConfig = z.infer<typeof BotConfigSchema>;

export const UpdateBotConfigInputSchema = BotConfigSchema.partial().omit({
  mode: true,
  dailyDrawdownTripped: true,
  lastRebalanceAt: true,
});
export type UpdateBotConfigInput = z.infer<typeof UpdateBotConfigInputSchema>;

export const SwitchModeInputSchema = z.object({
  mode: TradingModeSchema,
  confirmationText: z.string().optional(),
});
export type SwitchModeInput = z.infer<typeof SwitchModeInputSchema>;

export const SleeveStateSchema = z.object({
  id: z.string(),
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
});
export type SleeveState = z.infer<typeof SleeveStateSchema>;

export const ToggleSleeveInputSchema = z.object({
  enabled: z.boolean(),
});

export const PositionSchema = z.object({
  id: z.string(),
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
});
export type Position = z.infer<typeof PositionSchema>;

export const TradeRecordSchema = z.object({
  id: z.string(),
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
  trigger: z.enum(['MANUAL', 'CUSTOM_QUERY']),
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

export const WalletSnapshotSchema = z.object({
  source: z.enum(['PAPER_LEDGER', 'BYBIT_UNIFIED']),
  totalEquityUsdt: z.number(),
  availableBalanceUsdt: z.number(),
  totalMarginBalanceUsdt: z.number(),
  cumulativeFundingUsdt: z.number(),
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

export const WsHealthSchema = z.object({
  publicWsConnected: z.boolean(),
  privateWsConnected: z.boolean(),
  privateWsAuthenticated: z.boolean(),
  feedSource: z.enum(['BYBIT_LIVE', 'BYBIT_TESTNET', 'SIMULATED_FALLBACK']),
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

export const DashboardStateSchema = z.object({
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
  recentLogs: z.array(SystemLogSchema),
  agentRuns: z.array(AgentRunSchema),
  pendingProposalCount: z.number().int(),
  serverTime: z.number().int(),
});
export type DashboardState = z.infer<typeof DashboardStateSchema>;

export const ChartPayloadSchema = z.object({
  symbol: SymbolSchema,
  timeframe: TimeframeSchema,
  candles: z.array(CandleSchema),
  indicators: z.array(IndicatorSnapshotSchema),
  activePositions: z.array(PositionSchema),
  trades: z.array(TradeRecordSchema),
});
export type ChartPayload = z.infer<typeof ChartPayloadSchema>;

export const WsBroadcastMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('state:snapshot'),
    payload: DashboardStateSchema,
  }),
  z.object({
    type: z.literal('ticker:update'),
    payload: z.object({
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
]);
export type WsBroadcastMessage = z.infer<typeof WsBroadcastMessageSchema>;
