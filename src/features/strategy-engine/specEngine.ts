import type {
  BoolExpr,
  IndicatorDefinition,
  NumericExpr,
  OhlcField,
  PriceField,
  StrategySpec,
} from '../../../shared/schemas/strategySpec';
import {
  parseAndValidateStrategySpec,
  validateStrategySpecSemantics,
} from '../../../shared/schemas/strategySpec';
import type {
  Candle,
  PositionSide,
  SignalDirection,
} from '../../../shared/schemas/trading';
import {
  calculateDonchianCausal,
  calculateEMA,
  calculateKeltner,
  calculateSupertrend,
  calculateWilderATR,
  filterConfirmedClosedCandles,
  updateLockoutState,
} from './indicators';

export interface CompiledStrategySpec {
  spec: StrategySpec;
  indicatorNames: string[];
  usesBenchmark: boolean;
  compiledAt: number;
}

export interface SpecEvaluationDiagnostics {
  barOpenTime: number | null;
  barCloseTime: number | null;
  close: number | null;
  atrPct: number | null;
  regimeLong: boolean | null;
  regimeShort: boolean | null;
  entryLong: boolean | null;
  entryShort: boolean | null;
  exitLong: boolean | null;
  exitShort: boolean | null;
  blockedByFilter: string | null;
  warmupMissing: string[];
  warnings: string[];
}

export interface SpecEvaluationResult {
  indicators: Record<string, number | null>;
  rawSignal: SignalDirection;
  action: 'OPEN_LONG' | 'OPEN_SHORT' | 'EXIT_TO_FLAT' | 'HOLD';
  exitReason?: 'SIGNAL_EXIT' | 'TIME_STOP' | 'FUNDING_EXIT' | null;
  reason: string;
  slPct: number | null;
  score: number;
  nextLockoutDirection: PositionSide | null;
  diagnostics: SpecEvaluationDiagnostics;
}

export interface EvaluateSpecParams {
  spec: StrategySpec | CompiledStrategySpec;
  candles: readonly Candle[];
  benchmarkCandles?: readonly Candle[];
  currentSide: PositionSide | null;
  lockoutDirection: PositionSide | null;
  barIndex?: number;
  barsSinceStop?: number | null;
  barsHeld?: number | null;
  fundingRate8h?: number | null;
  fundingSeries8h?: readonly number[];
  sumFunding24h?: number | null;
  fundingIntervalHour?: number | null;
  cumPositionFundingPct?: number | null;
}

function isCompiled(spec: StrategySpec | CompiledStrategySpec): spec is CompiledStrategySpec {
  return 'compiledAt' in spec && 'spec' in spec;
}

function exprUsesBenchmark(expr: NumericExpr): boolean {
  switch (expr.kind) {
    case 'price':
      return expr.source === 'btc';
    case 'const':
    case 'indicator':
      return false;
    case 'unary':
      return exprUsesBenchmark(expr.arg);
    case 'op':
      return exprUsesBenchmark(expr.left) || exprUsesBenchmark(expr.right);
  }
}

function boolExprUsesBenchmark(expr: BoolExpr | null | undefined): boolean {
  if (!expr) return false;
  switch (expr.op) {
    case 'all':
    case 'any':
      return expr.conditions.some((c) => boolExprUsesBenchmark(c));
    case 'not':
      return boolExprUsesBenchmark(expr.condition);
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
    case 'eq':
    case 'crosses_above':
    case 'crosses_below':
      return exprUsesBenchmark(expr.left) || exprUsesBenchmark(expr.right);
  }
}

/**
 * Validates and compiles a declarative StrategySpec into an immutable compiled descriptor.
 * Strictly zero eval / zero Function construction.
 */
export function compileStrategySpec(rawSpec: unknown): CompiledStrategySpec {
  const result = parseAndValidateStrategySpec(rawSpec);
  if (!result.valid || !result.spec) {
    const details = result.errors.map((e) => `${e.path}: ${e.message}`).join('; ');
    throw new Error(`Invalid strategy spec: ${details}`);
  }
  const spec = result.spec;
  const indicatorUsesBtc = Object.values(spec.indicators).some((def) => def.source === 'btc');
  const ruleUsesBtc =
    boolExprUsesBenchmark(spec.rules.regimeGate.long) ||
    boolExprUsesBenchmark(spec.rules.regimeGate.short) ||
    boolExprUsesBenchmark(spec.rules.entry.long) ||
    boolExprUsesBenchmark(spec.rules.entry.short) ||
    boolExprUsesBenchmark(spec.rules.exit.long) ||
    boolExprUsesBenchmark(spec.rules.exit.short);

  return {
    spec,
    indicatorNames: Object.keys(spec.indicators),
    usesBenchmark: indicatorUsesBtc || ruleUsesBtc,
    compiledAt: Date.now(),
  };
}

function isFinitePositive(v: number): boolean {
  return Number.isFinite(v) && v > 0;
}

function extractOhlcField(candle: Candle, field: OhlcField): number {
  switch (field) {
    case 'open':
      return candle.open;
    case 'high':
      return candle.high;
    case 'low':
      return candle.low;
    case 'close':
      return candle.close;
  }
}

function extractPriceField(candle: Candle, field: PriceField): number | null {
  switch (field) {
    case 'open':
      return isFinitePositive(candle.open) ? candle.open : null;
    case 'high':
      return isFinitePositive(candle.high) ? candle.high : null;
    case 'low':
      return isFinitePositive(candle.low) ? candle.low : null;
    case 'close':
      return isFinitePositive(candle.close) ? candle.close : null;
    case 'volume':
      return Number.isFinite(candle.volume) && candle.volume >= 0 ? candle.volume : null;
    case 'quote_vol':
      return Number.isFinite(candle.volume) && candle.volume >= 0 && isFinitePositive(candle.close)
        ? candle.volume * candle.close
        : null;
  }
}

function calculateSMA(values: readonly number[], period: number): Array<number | null> {
  const out: Array<number | null> = new Array(values.length).fill(null);
  if (period <= 0 || values.length < period) return out;
  for (let i = period - 1; i < values.length; i += 1) {
    let sum = 0;
    let valid = true;
    for (let j = i - period + 1; j <= i; j += 1) {
      const v = values[j];
      if (!Number.isFinite(v)) {
        valid = false;
        break;
      }
      sum += v;
    }
    out[i] = valid ? sum / period : null;
  }
  return out;
}

function calculateSafeEMA(values: readonly number[], period: number): Array<number | null> {
  if (values.every((v) => Number.isFinite(v))) {
    return calculateEMA(values, period);
  }
  const out: Array<number | null> = new Array(values.length).fill(null);
  if (period <= 0) return out;
  let warmupSum = 0;
  let warmupCount = 0;
  let prevEma: number | null = null;
  const k = 2 / (period + 1);
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    if (!Number.isFinite(v)) {
      out[i] = null;
      continue;
    }
    if (prevEma === null) {
      warmupSum += v;
      warmupCount += 1;
      if (warmupCount === period) {
        prevEma = warmupSum / period;
        out[i] = prevEma;
      }
    } else {
      prevEma = (v - prevEma) * k + prevEma;
      out[i] = prevEma;
    }
  }
  return out;
}

function calculateRSI(closes: readonly number[], period: number): Array<number | null> {
  const out: Array<number | null> = new Array(closes.length).fill(null);
  if (period <= 0 || closes.length <= period) return out;

  let avgGain: number | null = null;
  let avgLoss: number | null = null;
  let gainSum = 0;
  let lossSum = 0;
  let count = 0;
  let prevClose: number | null = null;

  for (let i = 0; i < closes.length; i += 1) {
    const c = closes[i];
    if (!isFinitePositive(c)) {
      out[i] = null;
      continue;
    }
    if (prevClose === null) {
      prevClose = c;
      continue;
    }
    const delta = c - prevClose;
    prevClose = c;
    const gain = delta > 0 ? delta : 0;
    const loss = delta < 0 ? -delta : 0;

    if (avgGain === null || avgLoss === null) {
      gainSum += gain;
      lossSum += loss;
      count += 1;
      if (count === period) {
        avgGain = gainSum / period;
        avgLoss = lossSum / period;
        out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
      }
    } else {
      avgGain = (avgGain * (period - 1) + gain) / period;
      avgLoss = (avgLoss * (period - 1) + loss) / period;
      out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
    }
  }
  return out;
}

function calculateROC(closes: readonly number[], period: number): Array<number | null> {
  const out: Array<number | null> = new Array(closes.length).fill(null);
  if (period <= 0) return out;
  for (let i = period; i < closes.length; i += 1) {
    const cur = closes[i];
    const prev = closes[i - period];
    if (isFinitePositive(cur) && isFinitePositive(prev)) {
      out[i] = ((cur - prev) / prev) * 100;
    }
  }
  return out;
}

function calculateQuoteVol(candles: readonly Candle[], period: number): Array<number | null> {
  const qv = candles.map((c) =>
    Number.isFinite(c.volume) && c.volume >= 0 && isFinitePositive(c.close)
      ? c.volume * c.close
      : Number.NaN
  );
  if (period === 1) {
    return qv.map((v) => (Number.isFinite(v) ? v : null));
  }
  const out: Array<number | null> = new Array(candles.length).fill(null);
  for (let i = period - 1; i < candles.length; i += 1) {
    let sum = 0;
    let valid = true;
    for (let j = i - period + 1; j <= i; j += 1) {
      if (!Number.isFinite(qv[j])) {
        valid = false;
        break;
      }
      sum += qv[j];
    }
    out[i] = valid ? sum : null;
  }
  return out;
}

function calculateFundingAvg(
  length: number,
  period: number,
  fundingSeries8h?: readonly number[],
  fundingRate8h?: number | null
): Array<number | null> {
  const out: Array<number | null> = new Array(length).fill(null);
  if (fundingSeries8h && fundingSeries8h.length > 0) {
    for (let i = 0; i < length; i += 1) {
      const idx = Math.min(i, fundingSeries8h.length - 1);
      if (idx + 1 < period) continue;
      let sum = 0;
      let valid = true;
      for (let j = idx - period + 1; j <= idx; j += 1) {
        const v = fundingSeries8h[j];
        if (!Number.isFinite(v)) {
          valid = false;
          break;
        }
        sum += v;
      }
      out[i] = valid ? sum / period : null;
    }
    return out;
  }

  const fallback =
    fundingRate8h !== undefined && fundingRate8h !== null && Number.isFinite(fundingRate8h)
      ? fundingRate8h
      : 0;
  for (let i = 0; i < length; i += 1) {
    out[i] = fallback;
  }
  return out;
}

/**
 * Computes a single indicator series on the given strictly closed candle series.
 */
function computeIndicatorSeries(
  def: IndicatorDefinition,
  candles: readonly Candle[],
  fundingSeries8h?: readonly number[],
  fundingRate8h?: number | null
): Array<number | null> {
  switch (def.type) {
    case 'EMA':
      return calculateSafeEMA(
        candles.map((c) => extractOhlcField(c, def.field)),
        def.period
      );
    case 'SMA':
      return calculateSMA(
        candles.map((c) => extractOhlcField(c, def.field)),
        def.period
      );
    case 'ATR':
      return calculateWilderATR(candles, def.period);
    case 'ATRPCT': {
      const atr = calculateWilderATR(candles, def.period);
      return candles.map((c, i) => {
        const a = atr[i];
        if (a === null || !isFinitePositive(c.close)) return null;
        return (a / c.close) * 100;
      });
    }
    case 'DONCHIAN_HIGH':
      return calculateDonchianCausal(candles, def.period).map((p) => p.high);
    case 'DONCHIAN_LOW':
      return calculateDonchianCausal(candles, def.period).map((p) => p.low);
    case 'KELTNER_UPPER':
      return calculateKeltner(candles, def.period, def.atrPeriod ?? 14, def.multiplier).map(
        (p) => p.upper
      );
    case 'KELTNER_LOWER':
      return calculateKeltner(candles, def.period, def.atrPeriod ?? 14, def.multiplier).map(
        (p) => p.lower
      );
    case 'SUPERTREND':
      return calculateSupertrend(candles, def.period, def.multiplier).map((p) => p.value);
    case 'SUPERTREND_DIR':
      return calculateSupertrend(candles, def.period, def.multiplier).map((p) =>
        p.direction === 0 ? null : p.direction
      );
    case 'RSI':
      return calculateRSI(
        candles.map((c) => c.close),
        def.period
      );
    case 'ROC':
      return calculateROC(
        candles.map((c) => c.close),
        def.period
      );
    case 'QUOTE_VOL':
      return calculateQuoteVol(candles, def.period);
    case 'FUNDING_AVG':
      return calculateFundingAvg(candles.length, def.period, fundingSeries8h, fundingRate8h);
  }
}

/**
 * Aligns a benchmark series (e.g. BTCUSDT) causally to the self candle series:
 * for each self bar `i`, maps to the latest benchmark bar index `b` whose `closeTime <= self[i].closeTime`.
 */
function buildCausalBenchmarkIndexMap(
  selfCandles: readonly Candle[],
  benchmarkCandles: readonly Candle[]
): number[] {
  const map = new Array<number>(selfCandles.length).fill(-1);
  if (benchmarkCandles.length === 0) return map;

  let b = -1;
  for (let i = 0; i < selfCandles.length; i += 1) {
    const targetClose = selfCandles[i].closeTime;
    while (b + 1 < benchmarkCandles.length && benchmarkCandles[b + 1].closeTime <= targetClose) {
      b += 1;
    }
    map[i] = b;
  }
  return map;
}

interface EvalContext {
  selfCandles: readonly Candle[];
  btcCandles: readonly Candle[];
  btcIndexMap: readonly number[];
  indicatorSeries: Record<string, Array<number | null>>;
}

function evalNumericExpr(expr: NumericExpr, idx: number, ctx: EvalContext): number | null {
  if (idx < 0 || idx >= ctx.selfCandles.length) return null;

  switch (expr.kind) {
    case 'const':
      return Number.isFinite(expr.value) ? expr.value : null;

    case 'price': {
      const offset = expr.offset ?? 0;
      const targetIdx = idx - offset;
      if (targetIdx < 0) return null;
      if (expr.source === 'btc') {
        const bIdx = ctx.btcIndexMap[targetIdx];
        if (bIdx === undefined || bIdx < 0 || bIdx >= ctx.btcCandles.length) return null;
        return extractPriceField(ctx.btcCandles[bIdx], expr.field);
      }
      return extractPriceField(ctx.selfCandles[targetIdx], expr.field);
    }

    case 'indicator': {
      const series = ctx.indicatorSeries[expr.name];
      if (!series) return null;
      const offset = expr.offset ?? 0;
      const targetIdx = idx - offset;
      if (targetIdx < 0 || targetIdx >= series.length) return null;
      const val = series[targetIdx];
      return val !== null && Number.isFinite(val) ? val : null;
    }

    case 'unary': {
      const v = evalNumericExpr(expr.arg, idx, ctx);
      if (v === null) return null;
      if (expr.op === 'log1p') {
        if (v <= -1) return null;
        const out = Math.log1p(v);
        return Number.isFinite(out) ? out : null;
      }
      return null;
    }

    case 'op': {
      const l = evalNumericExpr(expr.left, idx, ctx);
      const r = evalNumericExpr(expr.right, idx, ctx);
      if (l === null || r === null) return null;
      let out: number;
      switch (expr.op) {
        case 'add':
          out = l + r;
          break;
        case 'sub':
          out = l - r;
          break;
        case 'mul':
          out = l * r;
          break;
        case 'div':
          if (Math.abs(r) < 1e-12) return null;
          out = l / r;
          break;
        case 'max':
          out = Math.max(l, r);
          break;
        case 'min':
          out = Math.min(l, r);
          break;
      }
      return Number.isFinite(out) ? out : null;
    }
  }
}

function evalBoolExpr(expr: BoolExpr, idx: number, ctx: EvalContext): boolean | null {
  switch (expr.op) {
    case 'all': {
      let sawNull = false;
      for (const child of expr.conditions) {
        const res = evalBoolExpr(child, idx, ctx);
        if (res === false) return false;
        if (res === null) sawNull = true;
      }
      return sawNull ? null : true;
    }

    case 'any': {
      let sawNull = false;
      for (const child of expr.conditions) {
        const res = evalBoolExpr(child, idx, ctx);
        if (res === true) return true;
        if (res === null) sawNull = true;
      }
      return sawNull ? null : false;
    }

    case 'not': {
      const res = evalBoolExpr(expr.condition, idx, ctx);
      return res === null ? null : !res;
    }

    case 'gt': {
      const l = evalNumericExpr(expr.left, idx, ctx);
      const r = evalNumericExpr(expr.right, idx, ctx);
      return l === null || r === null ? null : l > r;
    }

    case 'gte': {
      const l = evalNumericExpr(expr.left, idx, ctx);
      const r = evalNumericExpr(expr.right, idx, ctx);
      return l === null || r === null ? null : l >= r;
    }

    case 'lt': {
      const l = evalNumericExpr(expr.left, idx, ctx);
      const r = evalNumericExpr(expr.right, idx, ctx);
      return l === null || r === null ? null : l < r;
    }

    case 'lte': {
      const l = evalNumericExpr(expr.left, idx, ctx);
      const r = evalNumericExpr(expr.right, idx, ctx);
      return l === null || r === null ? null : l <= r;
    }

    case 'eq': {
      const l = evalNumericExpr(expr.left, idx, ctx);
      const r = evalNumericExpr(expr.right, idx, ctx);
      return l === null || r === null ? null : Math.abs(l - r) < 1e-9;
    }

    case 'crosses_above': {
      if (idx < 1) return null;
      const prevL = evalNumericExpr(expr.left, idx - 1, ctx);
      const prevR = evalNumericExpr(expr.right, idx - 1, ctx);
      const curL = evalNumericExpr(expr.left, idx, ctx);
      const curR = evalNumericExpr(expr.right, idx, ctx);
      if (prevL === null || prevR === null || curL === null || curR === null) return null;
      return prevL <= prevR && curL > curR;
    }

    case 'crosses_below': {
      if (idx < 1) return null;
      const prevL = evalNumericExpr(expr.left, idx - 1, ctx);
      const prevR = evalNumericExpr(expr.right, idx - 1, ctx);
      const curL = evalNumericExpr(expr.left, idx, ctx);
      const curR = evalNumericExpr(expr.right, idx, ctx);
      if (prevL === null || prevR === null || curL === null || curR === null) return null;
      return prevL >= prevR && curL < curR;
    }
  }
}

function computeRankingScore(
  spec: StrategySpec,
  selfCandles: readonly Candle[],
  btcCandles: readonly Candle[],
  btcIndexMap: readonly number[],
  idx: number,
  atrPct: number | null
): number {
  const c = selfCandles[idx];
  if (!c || !isFinitePositive(c.close)) {
    return spec.universe.rankBy === 'LOSER_RET_24H' ? -1e9 : 0;
  }

  const qv = Math.max(0, c.volume * c.close);
  switch (spec.universe.rankBy) {
    case 'NONE':
      return 0;
    case 'QUOTE_VOL':
      return qv;
    case 'QV_LOW_ATR': {
      const volDenom = atrPct !== null && atrPct > 0.05 ? atrPct : 2.0;
      return Math.log1p(qv) / volDenom;
    }
    case 'MOMENTUM': {
      const lookback = Math.min(20, idx);
      if (lookback <= 0) return 0;
      const prev = selfCandles[idx - lookback].close;
      return isFinitePositive(prev) ? ((c.close - prev) / prev) * 100 : 0;
    }
    case 'RS_ATR': {
      const lookback = Math.min(20, idx);
      if (lookback <= 0) return 0;
      const prevSelf = selfCandles[idx - lookback].close;
      const selfRet = isFinitePositive(prevSelf) ? (c.close - prevSelf) / prevSelf : 0;
      const bCur = btcIndexMap[idx];
      const bPrev = btcIndexMap[idx - lookback];
      let btcRet = 0;
      if (bCur >= 0 && bPrev >= 0 && btcCandles[bCur] && btcCandles[bPrev]) {
        const bcPrev = btcCandles[bPrev].close;
        if (isFinitePositive(bcPrev)) {
          btcRet = (btcCandles[bCur].close - bcPrev) / bcPrev;
        }
      }
      const volDenom = atrPct !== null && atrPct > 0.05 ? atrPct / 100 : 0.02;
      return (selfRet - btcRet) / volDenom;
    }
    case 'LOSER_RET_24H': {
      const barsPer24h =
        spec.universe.timeframe === '1D'
          ? 1
          : spec.universe.timeframe === '12H'
            ? 2
            : spec.universe.timeframe === '4H'
              ? 6
              : spec.universe.timeframe === '2H'
                ? 12
                : 24;
      if (idx < barsPer24h) return -1e9;
      const prevClose = selfCandles[idx - barsPer24h]?.close;
      if (!isFinitePositive(prevClose)) return -1e9;
      const ret24h = (c.close - prevClose) / prevClose;
      // Negate 24h return so descending sort by score ranks the worst 24h loser first
      return Number.isFinite(ret24h) ? -ret24h : -1e9;
    }
  }
}

interface PreparedSpecEvaluation {
  compiled: CompiledStrategySpec;
  selfCandles: readonly Candle[];
  btcCandles: readonly Candle[];
  btcIndexMap: readonly number[];
  indicatorSeries: Record<string, Array<number | null>>;
  baseAtr14Series: Array<number | null>;
  warnings: string[];
}

export interface CausalSpecBarState {
  currentSide: PositionSide | null;
  lockoutDirection: PositionSide | null;
  barsSinceStop?: number | null;
  barsHeld?: number | null;
  fundingRate8h?: number | null;
  sumFunding24h?: number | null;
  fundingIntervalHour?: number | null;
  cumPositionFundingPct?: number | null;
}

export interface CausalSpecSeriesEvaluator {
  readonly compiled: CompiledStrategySpec;
  readonly candles: readonly Candle[];
  evaluateBar(barIndex: number, state: CausalSpecBarState): SpecEvaluationResult;
}

function buildPreparedSpecEvaluation(
  compiled: CompiledStrategySpec,
  selfCandles: readonly Candle[],
  benchmarkCandles: readonly Candle[] | undefined,
  fundingSeries8h?: readonly number[],
  fundingRate8h?: number | null
): PreparedSpecEvaluation {
  const { spec } = compiled;
  const rawBenchmark =
    benchmarkCandles && benchmarkCandles.length > 0 ? benchmarkCandles : selfCandles;
  const btcIndexMap = buildCausalBenchmarkIndexMap(selfCandles, rawBenchmark);

  const warnings: string[] = [];
  if (compiled.usesBenchmark && (!benchmarkCandles || benchmarkCandles.length === 0)) {
    warnings.push(
      `Benchmark (${spec.universe.benchmarkSymbol}) candles not supplied; falling back to self series`
    );
  }

  const indicatorSeries: Record<string, Array<number | null>> = {};
  for (const [key, def] of Object.entries(spec.indicators)) {
    if (def.type === 'FUNDING_AVG' && !fundingSeries8h && fundingRate8h === undefined) {
      warnings.push(`Indicator "${key}" (FUNDING_AVG) running with 0.0% fallback funding feed`);
    }
    if (def.source === 'btc') {
      const btcSeries = computeIndicatorSeries(def, rawBenchmark, fundingSeries8h, fundingRate8h);
      indicatorSeries[key] = btcIndexMap.map((bIdx) =>
        bIdx >= 0 && bIdx < btcSeries.length ? btcSeries[bIdx] : null
      );
    } else {
      indicatorSeries[key] = computeIndicatorSeries(
        def,
        selfCandles,
        fundingSeries8h,
        fundingRate8h
      );
    }
  }

  const baseAtr14Series = calculateWilderATR(selfCandles, 14);

  return {
    compiled,
    selfCandles,
    btcCandles: rawBenchmark,
    btcIndexMap,
    indicatorSeries,
    baseAtr14Series,
    warnings,
  };
}

function evaluatePreparedBar(
  prepared: PreparedSpecEvaluation,
  idx: number,
  state: CausalSpecBarState
): SpecEvaluationResult {
  const { spec } = prepared.compiled;
  const { selfCandles, btcCandles, btcIndexMap, indicatorSeries, baseAtr14Series, warnings } =
    prepared;

  if (idx < 0 || idx >= selfCandles.length) {
    return {
      indicators: {},
      rawSignal: 0,
      action: 'HOLD',
      reason: 'No confirmed closed candles available',
      slPct: null,
      score: 0,
      nextLockoutDirection: state.lockoutDirection,
      diagnostics: {
        barOpenTime: null,
        barCloseTime: null,
        close: null,
        atrPct: null,
        regimeLong: null,
        regimeShort: null,
        entryLong: null,
        entryShort: null,
        exitLong: null,
        exitShort: null,
        blockedByFilter: null,
        warmupMissing: ['candles'],
        warnings: [],
      },
    };
  }

  const bar = selfCandles[idx];

  const latestIndicators: Record<string, number | null> = {};
  const warmupMissing: string[] = [];
  for (const key of Object.keys(spec.indicators)) {
    const val = indicatorSeries[key][idx] ?? null;
    latestIndicators[key] = val;
    if (val === null) {
      warmupMissing.push(key);
    }
  }

  const baseAtr14 = baseAtr14Series[idx] ?? null;
  const atrPct =
    baseAtr14 !== null && isFinitePositive(bar.close) ? (baseAtr14 / bar.close) * 100 : null;

  let slPct: number | null = null;
  if (spec.risk.slMode === 'FIXED_PCT') {
    const fixed = spec.risk.slFixedPct ?? spec.risk.slMinPct;
    slPct = Math.max(spec.risk.slMinPct, Math.min(spec.risk.slMaxPct, fixed));
  } else if (atrPct !== null) {
    const rawSlPct = atrPct * spec.risk.slAtrMultiplier;
    slPct = Math.max(spec.risk.slMinPct, Math.min(spec.risk.slMaxPct, rawSlPct));
  }

  const ctx: EvalContext = {
    selfCandles,
    btcCandles,
    btcIndexMap,
    indicatorSeries,
  };

  const regimeLong = spec.rules.regimeGate.long
    ? evalBoolExpr(spec.rules.regimeGate.long, idx, ctx)
    : true;
  const regimeShort = spec.rules.regimeGate.short
    ? evalBoolExpr(spec.rules.regimeGate.short, idx, ctx)
    : true;

  const entryLong = spec.rules.entry.long ? evalBoolExpr(spec.rules.entry.long, idx, ctx) : false;
  const entryShort = spec.rules.entry.short
    ? evalBoolExpr(spec.rules.entry.short, idx, ctx)
    : false;

  const exitLong = spec.rules.exit.long ? evalBoolExpr(spec.rules.exit.long, idx, ctx) : false;
  const exitShort = spec.rules.exit.short ? evalBoolExpr(spec.rules.exit.short, idx, ctx) : false;

  let rawSignal: SignalDirection = 0;
  if (regimeLong === true && entryLong === true) {
    rawSignal = 1;
  } else if (regimeShort === true && entryShort === true) {
    rawSignal = -1;
  }

  const nextLockout = updateLockoutState(state.lockoutDirection, rawSignal);
  const score = computeRankingScore(spec, selfCandles, btcCandles, btcIndexMap, idx, atrPct);

  const baseDiag: SpecEvaluationDiagnostics = {
    barOpenTime: bar.openTime,
    barCloseTime: bar.closeTime,
    close: isFinitePositive(bar.close) ? bar.close : null,
    atrPct,
    regimeLong,
    regimeShort,
    entryLong,
    entryShort,
    exitLong,
    exitShort,
    blockedByFilter: null,
    warmupMissing,
    warnings,
  };

  const filters = spec.rules.filters;

  if (state.currentSide === 'LONG' || state.currentSide === 'SHORT') {
    const sideLabel = state.currentSide === 'LONG' ? 'Long' : 'Short';
    const exitTriggered = state.currentSide === 'LONG' ? exitLong : exitShort;

    // 1. Signed trailing-24h funding force exit (e.g. sumFunding24h < -0.0050 => -0.50%/d)
    if (
      filters.minFunding24hForceExit !== undefined &&
      filters.minFunding24hForceExit !== null &&
      state.sumFunding24h !== undefined &&
      state.sumFunding24h !== null &&
      Number.isFinite(state.sumFunding24h) &&
      state.sumFunding24h < filters.minFunding24hForceExit
    ) {
      return {
        indicators: latestIndicators,
        rawSignal,
        action: 'EXIT_TO_FLAT',
        exitReason: 'FUNDING_EXIT',
        reason: `${spec.name} ${sideLabel} forced FUNDING_EXIT (sumFunding24h ${(state.sumFunding24h * 100).toFixed(3)}% < ${(filters.minFunding24hForceExit * 100).toFixed(3)}%)`,
        slPct,
        score,
        nextLockoutDirection: nextLockout,
        diagnostics: baseDiag,
      };
    }

    // 2. 1h funding interval cumulative bleed protection (e.g. fundingIntervalHour == 1 & bleed <= -2.0%)
    if (
      filters.funding1hBleedExitPct !== undefined &&
      filters.funding1hBleedExitPct !== null &&
      state.fundingIntervalHour === 1 &&
      state.cumPositionFundingPct !== undefined &&
      state.cumPositionFundingPct !== null &&
      Number.isFinite(state.cumPositionFundingPct) &&
      state.cumPositionFundingPct <= filters.funding1hBleedExitPct
    ) {
      return {
        indicators: latestIndicators,
        rawSignal,
        action: 'EXIT_TO_FLAT',
        exitReason: 'FUNDING_EXIT',
        reason: `${spec.name} ${sideLabel} 1h-interval funding bleed exit (${state.cumPositionFundingPct.toFixed(2)}% <= ${filters.funding1hBleedExitPct.toFixed(2)}%)`,
        slPct,
        score,
        nextLockoutDirection: nextLockout,
        diagnostics: {
          ...baseDiag,
          warnings: [
            ...baseDiag.warnings,
            `1h funding interval cumulative bleed ${state.cumPositionFundingPct.toFixed(2)}% triggered FUNDING_EXIT`,
          ],
        },
      };
    }

    // 3. Time-based exit (maxHoldBars: closes at bar maxHoldBars-1 close / next bar open)
    if (
      spec.risk.maxHoldBars !== undefined &&
      spec.risk.maxHoldBars !== null &&
      state.barsHeld !== undefined &&
      state.barsHeld !== null &&
      state.barsHeld >= spec.risk.maxHoldBars
    ) {
      return {
        indicators: latestIndicators,
        rawSignal,
        action: 'EXIT_TO_FLAT',
        exitReason: 'TIME_STOP',
        reason: `${spec.name} ${sideLabel} TIME_STOP reached (${state.barsHeld}/${spec.risk.maxHoldBars} bars)`,
        slPct,
        score,
        nextLockoutDirection: nextLockout,
        diagnostics: baseDiag,
      };
    }

    // 4. Declarative signal exit
    if (exitTriggered === true) {
      return {
        indicators: latestIndicators,
        rawSignal,
        action: 'EXIT_TO_FLAT',
        exitReason: 'SIGNAL_EXIT',
        reason: `${spec.name} ${sideLabel} exit rule triggered`,
        slPct,
        score,
        nextLockoutDirection: nextLockout,
        diagnostics: baseDiag,
      };
    }

    return {
      indicators: latestIndicators,
      rawSignal,
      action: 'HOLD',
      exitReason: null,
      reason:
        exitTriggered === null
          ? `${spec.name} holding ${sideLabel} (exit rule warming up)`
          : `${spec.name} holding ${sideLabel}`,
      slPct,
      score,
      nextLockoutDirection: nextLockout,
      diagnostics: baseDiag,
    };
  }

  const minHistoryBars = spec.universe.minHistoryBars ?? 0;
  if (minHistoryBars > 0 && idx + 1 < minHistoryBars) {
    const filterMsg = `minHistoryBars (${idx + 1} < ${minHistoryBars})`;
    return {
      indicators: latestIndicators,
      rawSignal: 0,
      action: 'HOLD',
      reason: `Blocked by filter: ${filterMsg}`,
      slPct,
      score,
      nextLockoutDirection: nextLockout,
      diagnostics: { ...baseDiag, blockedByFilter: filterMsg },
    };
  }

  if (
    (spec.rules.entry.long && (regimeLong === null || entryLong === null)) ||
    (spec.rules.entry.short && (regimeShort === null || entryShort === null))
  ) {
    if (rawSignal === 0) {
      return {
        indicators: latestIndicators,
        rawSignal: 0,
        action: 'HOLD',
        reason: `Warming up indicators (${warmupMissing.join(', ') || 'history'})`,
        slPct,
        score,
        nextLockoutDirection: nextLockout,
        diagnostics: baseDiag,
      };
    }
  }

  if (
    filters.maxAtrPct !== undefined &&
    filters.maxAtrPct !== null &&
    atrPct !== null &&
    atrPct > filters.maxAtrPct
  ) {
    const filterMsg = `maxAtrPct (${atrPct.toFixed(2)}% > ${filters.maxAtrPct.toFixed(2)}%)`;
    return {
      indicators: latestIndicators,
      rawSignal,
      action: 'HOLD',
      reason: `Blocked by filter: ${filterMsg}`,
      slPct,
      score,
      nextLockoutDirection: nextLockout,
      diagnostics: { ...baseDiag, blockedByFilter: filterMsg },
    };
  }

  if (
    filters.fundingCap8h !== undefined &&
    filters.fundingCap8h !== null &&
    state.fundingRate8h !== undefined &&
    state.fundingRate8h !== null &&
    Math.abs(state.fundingRate8h) > filters.fundingCap8h
  ) {
    const filterMsg = `fundingCap8h (|${state.fundingRate8h.toFixed(4)}%| > ${filters.fundingCap8h.toFixed(4)}%)`;
    return {
      indicators: latestIndicators,
      rawSignal,
      action: 'HOLD',
      reason: `Blocked by filter: ${filterMsg}`,
      slPct,
      score,
      nextLockoutDirection: nextLockout,
      diagnostics: { ...baseDiag, blockedByFilter: filterMsg },
    };
  }

  if (
    filters.minFunding24hSkipEntry !== undefined &&
    filters.minFunding24hSkipEntry !== null &&
    state.sumFunding24h !== undefined &&
    state.sumFunding24h !== null &&
    Number.isFinite(state.sumFunding24h) &&
    state.sumFunding24h < filters.minFunding24hSkipEntry
  ) {
    const filterMsg = `minFunding24hSkipEntry (${(state.sumFunding24h * 100).toFixed(3)}% < ${(filters.minFunding24hSkipEntry * 100).toFixed(3)}%)`;
    return {
      indicators: latestIndicators,
      rawSignal,
      action: 'HOLD',
      reason: `Blocked by filter: ${filterMsg}`,
      slPct,
      score,
      nextLockoutDirection: nextLockout,
      diagnostics: { ...baseDiag, blockedByFilter: filterMsg },
    };
  }

  if (
    filters.cooldownBarsAfterStop > 0 &&
    state.barsSinceStop !== undefined &&
    state.barsSinceStop !== null &&
    state.barsSinceStop < filters.cooldownBarsAfterStop
  ) {
    const filterMsg = `cooldownBarsAfterStop (${state.barsSinceStop}/${filters.cooldownBarsAfterStop} bars)`;
    return {
      indicators: latestIndicators,
      rawSignal,
      action: 'HOLD',
      reason: `Blocked by filter: ${filterMsg}`,
      slPct,
      score,
      nextLockoutDirection: nextLockout,
      diagnostics: { ...baseDiag, blockedByFilter: filterMsg },
    };
  }

  if (rawSignal === 1) {
    if (nextLockout === 'LONG') {
      return {
        indicators: latestIndicators,
        rawSignal,
        action: 'HOLD',
        reason: 'Long entry blocked by post-SL/TP re-entry lockout until signal resets',
        slPct,
        score,
        nextLockoutDirection: nextLockout,
        diagnostics: baseDiag,
      };
    }
    return {
      indicators: latestIndicators,
      rawSignal,
      action: 'OPEN_LONG',
      reason: `${spec.name} Long entry rule & regime gate aligned`,
      slPct,
      score,
      nextLockoutDirection: nextLockout,
      diagnostics: baseDiag,
    };
  }

  if (rawSignal === -1) {
    if (nextLockout === 'SHORT') {
      return {
        indicators: latestIndicators,
        rawSignal,
        action: 'HOLD',
        reason: 'Short entry blocked by post-SL/TP re-entry lockout until signal resets',
        slPct,
        score,
        nextLockoutDirection: nextLockout,
        diagnostics: baseDiag,
      };
    }
    return {
      indicators: latestIndicators,
      rawSignal,
      action: 'OPEN_SHORT',
      reason: `${spec.name} Short entry rule & regime gate aligned`,
      slPct,
      score,
      nextLockoutDirection: nextLockout,
      diagnostics: baseDiag,
    };
  }

  return {
    indicators: latestIndicators,
    rawSignal: 0,
    action: 'HOLD',
    reason: `${spec.name} entry conditions not met`,
    slPct,
    score,
    nextLockoutDirection: nextLockout,
    diagnostics: baseDiag,
  };
}

/**
 * Builds a strictly causal precomputed evaluator over confirmed closed candles.
 * Because every indicator in `computeIndicatorSeries` is forward-causal (only reads 0..i,
 * and Donchian strictly reads i-N..i-1), evaluating bar `i` via this evaluator is
 * bit-for-bit identical to calling `evaluateCustomStrategySpec({ ..., barIndex: i })`,
 * while running in O(N) total time for multi-year backtests.
 */
export function createCausalSpecEvaluator(params: {
  spec: StrategySpec | CompiledStrategySpec;
  candles: readonly Candle[];
  benchmarkCandles?: readonly Candle[];
  fundingSeries8h?: readonly number[];
  fundingRate8h?: number | null;
}): CausalSpecSeriesEvaluator {
  const compiled = isCompiled(params.spec) ? params.spec : compileStrategySpec(params.spec);
  const semanticIssues = validateStrategySpecSemantics(compiled.spec);
  if (semanticIssues.length > 0) {
    throw new Error(
      `Strategy spec semantic validation failed: ${semanticIssues
        .map((s) => `${s.path}: ${s.message}`)
        .join('; ')}`
    );
  }

  const closedSelf = filterConfirmedClosedCandles(params.candles);
  const closedBenchmark =
    params.benchmarkCandles && params.benchmarkCandles.length > 0
      ? filterConfirmedClosedCandles(params.benchmarkCandles)
      : undefined;

  const prepared = buildPreparedSpecEvaluation(
    compiled,
    closedSelf,
    closedBenchmark,
    params.fundingSeries8h,
    params.fundingRate8h
  );

  return {
    compiled,
    candles: closedSelf,
    evaluateBar(barIndex: number, state: CausalSpecBarState): SpecEvaluationResult {
      return evaluatePreparedBar(prepared, barIndex, state);
    },
  };
}

/**
 * Strictly causal evaluator for a declarative StrategySpec.
 * Enforces `close[t-1] -> open[t]` execution semantics:
 * - Only confirmed closed candles are processed.
 * - If `barIndex` is supplied, the series is sliced strictly to `closed.slice(0, barIndex + 1)`
 *   so bar `barIndex + 1` and later can never influence bar `barIndex`.
 */
export function evaluateCustomStrategySpec(params: EvaluateSpecParams): SpecEvaluationResult {
  const compiled = isCompiled(params.spec) ? params.spec : compileStrategySpec(params.spec);
  const { spec } = compiled;

  const semanticIssues = validateStrategySpecSemantics(spec);
  if (semanticIssues.length > 0) {
    throw new Error(
      `Strategy spec semantic validation failed: ${semanticIssues
        .map((s) => `${s.path}: ${s.message}`)
        .join('; ')}`
    );
  }

  const allClosedSelf = filterConfirmedClosedCandles(params.candles);
  const targetIdx =
    params.barIndex !== undefined
      ? Math.min(params.barIndex, allClosedSelf.length - 1)
      : allClosedSelf.length - 1;

  if (targetIdx < 0 || allClosedSelf.length === 0) {
    return {
      indicators: {},
      rawSignal: 0,
      action: 'HOLD',
      reason: 'No confirmed closed candles available',
      slPct: null,
      score: 0,
      nextLockoutDirection: params.lockoutDirection,
      diagnostics: {
        barOpenTime: null,
        barCloseTime: null,
        close: null,
        atrPct: null,
        regimeLong: null,
        regimeShort: null,
        entryLong: null,
        entryShort: null,
        exitLong: null,
        exitShort: null,
        blockedByFilter: null,
        warmupMissing: ['candles'],
        warnings: [],
      },
    };
  }

  // Strictly causal slice: discard everything after targetIdx
  const selfCandles = allClosedSelf.slice(0, targetIdx + 1);
  const idx = selfCandles.length - 1;
  const bar = selfCandles[idx];

  const rawBenchmark =
    params.benchmarkCandles && params.benchmarkCandles.length > 0
      ? filterConfirmedClosedCandles(params.benchmarkCandles).filter(
          (c) => c.closeTime <= bar.closeTime
        )
      : undefined;

  const prepared = buildPreparedSpecEvaluation(
    compiled,
    selfCandles,
    rawBenchmark,
    params.fundingSeries8h,
    params.fundingRate8h
  );

  return evaluatePreparedBar(prepared, idx, {
    currentSide: params.currentSide,
    lockoutDirection: params.lockoutDirection,
    barsSinceStop: params.barsSinceStop,
    barsHeld: params.barsHeld,
    fundingRate8h: params.fundingRate8h,
    sumFunding24h: params.sumFunding24h,
    fundingIntervalHour: params.fundingIntervalHour,
    cumPositionFundingPct: params.cumPositionFundingPct,
  });
}

