import fs from 'fs';
import path from 'path';

export interface BacktestMetrics {
  ret_pct?: number;
  cagr_pct?: number;
  sharpe?: number;
  sortino?: number;
  max_dd_pct?: number;
  calmar?: number;
  pf?: number;
  trades?: number;
  win_rate?: number;
}

export interface BacktestDrawdown {
  start: string;
  trough: string;
  dd_pct: number;
  days: number;
}

export interface BacktestRunSummary {
  run_id: string;
  strategy: string;
  market: string;
  verdict: string;
  fail_reasons: string[];
  universe: {
    symbol?: string;
    tf?: string;
    start?: string;
    end?: string;
    bars?: number;
  };
  split?: {
    is_end?: string;
    oos_start?: string;
  };
  metrics_is?: BacktestMetrics;
  metrics_oos?: BacktestMetrics;
  costs_paid_pct?: {
    fees?: number;
    slippage?: number;
    funding?: number;
    borrow?: number;
  };
  stress_2x_costs?: {
    oos_ret_pct?: number;
    oos_sharpe?: number;
  };
  yearly_ret_pct?: Record<string, number>;
  worst_3_drawdowns?: BacktestDrawdown[];
  has_equity_png: boolean;
  has_config_yaml: boolean;
  has_trades_parquet: boolean;
  updated_at: string;
}

export interface BacktestRunDetail {
  summary: BacktestRunSummary;
  config_yaml: string | null;
}

export interface BacktestReportIndexItem {
  filename: string;
  size_bytes: number;
  updated_at: string;
  kind: 'audit' | 'research' | 'simulation' | 'analysis' | 'unknown';
  title: string;
  row_count: number;
  universe_count?: number;
  period?: {
    start?: string;
    end?: string;
    split_date?: string;
    split?: string;
  };
}

export interface NormalizedReportRow {
  name: string;
  desc?: string;
  is?: BacktestMetrics;
  oos?: BacktestMetrics;
  full?: BacktestMetrics;
  stress_2x?: BacktestMetrics;
  yearly_ret_pct?: Record<string, number>;
  worst_dd?: BacktestDrawdown[];
  diag?: Record<string, number | string | null>;
}

export interface NormalizedBacktestReport {
  filename: string;
  title: string;
  updated_at: string;
  meta: Record<string, unknown>;
  rows: NormalizedReportRow[];
  is_screen: Array<{
    name: string;
    desc?: string;
    is?: BacktestMetrics;
    diag?: Record<string, number | string | null>;
  }>;
  leverage_frontier: Array<Record<string, unknown>>;
  benchmarks: Record<string, unknown> | null;
}

export interface BacktestOverview {
  configured: boolean;
  results_dir: string;
  exists: boolean;
  error?: string;
  runs: BacktestRunSummary[];
  reports: BacktestReportIndexItem[];
  last_scanned_at: string;
}

const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asMetrics(v: unknown): BacktestMetrics | undefined {
  if (!isPlainObject(v)) return undefined;
  if (
    typeof v.ret_pct !== 'number' &&
    typeof v.cagr_pct !== 'number' &&
    typeof v.sharpe !== 'number'
  ) {
    return undefined;
  }
  return v as BacktestMetrics;
}

function asYearlyMap(v: unknown): Record<string, number> | undefined {
  if (!isPlainObject(v)) return undefined;
  const out: Record<string, number> = {};
  for (const [k, val] of Object.entries(v)) {
    if (typeof val === 'number') out[k] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function asDrawdowns(v: unknown): BacktestDrawdown[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v.filter(
    (item): item is BacktestDrawdown =>
      isPlainObject(item) && typeof item.dd_pct === 'number'
  );
}

function extractRow(name: string, obj: Record<string, unknown>): NormalizedReportRow | null {
  const is = asMetrics(obj.is ?? obj.metrics_is);
  const oos = asMetrics(obj.oos ?? obj.metrics_oos);
  const full = asMetrics(obj.full ?? obj.metrics_full);
  const stress2x = asMetrics(obj.stress_2x_oos ?? obj.stress_2x_costs);
  if (!is && !oos && !full) return null;
  return {
    name,
    desc: typeof obj.desc === 'string' ? obj.desc : undefined,
    is,
    oos,
    full,
    stress_2x: stress2x,
    yearly_ret_pct: asYearlyMap(obj.yearly_ret_pct),
    worst_dd: asDrawdowns(obj.worst_3_drawdowns ?? obj.worst_3_dd ?? obj.worst_dd),
    diag: isPlainObject(obj.diag)
      ? (obj.diag as Record<string, number | string | null>)
      : undefined,
  };
}

function inferReportKind(filename: string): BacktestReportIndexItem['kind'] {
  if (filename.includes('audit')) return 'audit';
  if (filename.includes('research')) return 'research';
  if (filename.includes('sim_')) return 'simulation';
  if (filename.includes('analysis') || filename.includes('ceiling')) return 'analysis';
  return 'unknown';
}

function prettifyTitle(filename: string): string {
  return filename
    .replace(/\.json$/i, '')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export class BacktestService {
  private readonly rawResultsDir: string;

  constructor(resultsDir: string) {
    this.rawResultsDir = resultsDir.trim();
  }

  private get resultsDir(): string {
    if (!this.rawResultsDir) return '';
    // Allow pointing either directly at `results/` or at the parent `Backtest/` folder.
    const nestedResults = path.join(this.rawResultsDir, 'results');
    try {
      if (fs.existsSync(nestedResults) && fs.statSync(nestedResults).isDirectory()) {
        return nestedResults;
      }
    } catch {
      // Fall back to raw path
    }
    return this.rawResultsDir;
  }

  private resolveSafe(segments: string[]): string | null {
    if (!this.resultsDir) return null;
    for (const seg of segments) {
      if (!seg || !SAFE_ID_RE.test(seg) || seg.includes('..')) {
        return null;
      }
    }
    const base = path.resolve(this.resultsDir);
    const target = path.resolve(base, ...segments);
    if (!target.startsWith(base + path.sep)) {
      return null;
    }
    return target;
  }

  getOverview(): BacktestOverview {
    const nowIso = new Date().toISOString();
    if (!this.resultsDir) {
      return {
        configured: false,
        results_dir: '',
        exists: false,
        runs: [],
        reports: [],
        last_scanned_at: nowIso,
      };
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.resultsDir, { withFileTypes: true });
    } catch (err) {
      return {
        configured: true,
        results_dir: this.resultsDir,
        exists: false,
        error: err instanceof Error ? err.message : 'Unable to read backtest results directory',
        runs: [],
        reports: [],
        last_scanned_at: nowIso,
      };
    }

    const runs: BacktestRunSummary[] = [];
    const reports: BacktestReportIndexItem[] = [];

    for (const entry of entries) {
      if (entry.isDirectory() && SAFE_ID_RE.test(entry.name)) {
        const runSummary = this.readRunSummary(entry.name);
        if (runSummary) runs.push(runSummary);
      } else if (
        entry.isFile() &&
        entry.name.endsWith('.json') &&
        SAFE_ID_RE.test(entry.name)
      ) {
        const item = this.buildReportIndexItem(entry.name);
        if (item) reports.push(item);
      }
    }

    runs.sort((a, b) => b.run_id.localeCompare(a.run_id));
    reports.sort((a, b) => b.updated_at.localeCompare(a.updated_at));

    return {
      configured: true,
      results_dir: this.resultsDir,
      exists: true,
      runs,
      reports,
      last_scanned_at: nowIso,
    };
  }

  private readRunSummary(runId: string): BacktestRunSummary | null {
    const runDir = this.resolveSafe([runId]);
    if (!runDir) return null;
    const summaryPath = path.join(runDir, 'summary.json');
    if (!fs.existsSync(summaryPath)) return null;

    try {
      const stat = fs.statSync(summaryPath);
      const raw = JSON.parse(fs.readFileSync(summaryPath, 'utf8')) as Record<string, unknown>;
      return {
        run_id: typeof raw.run_id === 'string' ? raw.run_id : runId,
        strategy: typeof raw.strategy === 'string' ? raw.strategy : 'unknown',
        market: typeof raw.market === 'string' ? raw.market : 'unknown',
        verdict: typeof raw.verdict === 'string' ? raw.verdict : 'UNKNOWN',
        fail_reasons: Array.isArray(raw.fail_reasons)
          ? raw.fail_reasons.map((x) => String(x))
          : [],
        universe: isPlainObject(raw.universe)
          ? (raw.universe as BacktestRunSummary['universe'])
          : {},
        split: isPlainObject(raw.split) ? (raw.split as BacktestRunSummary['split']) : undefined,
        metrics_is: asMetrics(raw.metrics_is),
        metrics_oos: asMetrics(raw.metrics_oos),
        costs_paid_pct: isPlainObject(raw.costs_paid_pct)
          ? (raw.costs_paid_pct as BacktestRunSummary['costs_paid_pct'])
          : undefined,
        stress_2x_costs: isPlainObject(raw.stress_2x_costs)
          ? (raw.stress_2x_costs as BacktestRunSummary['stress_2x_costs'])
          : undefined,
        yearly_ret_pct: asYearlyMap(raw.yearly_ret_pct),
        worst_3_drawdowns: asDrawdowns(raw.worst_3_drawdowns),
        has_equity_png: fs.existsSync(path.join(runDir, 'equity.png')),
        has_config_yaml: fs.existsSync(path.join(runDir, 'config_snapshot.yaml')),
        has_trades_parquet: fs.existsSync(path.join(runDir, 'trades.parquet')),
        updated_at: stat.mtime.toISOString(),
      };
    } catch {
      return null;
    }
  }

  getRunDetail(runId: string): BacktestRunDetail | null {
    const summary = this.readRunSummary(runId);
    if (!summary) return null;
    const configPath = this.resolveSafe([runId, 'config_snapshot.yaml']);
    let configYaml: string | null = null;
    if (configPath && fs.existsSync(configPath)) {
      try {
        configYaml = fs.readFileSync(configPath, 'utf8');
      } catch {
        configYaml = null;
      }
    }
    return { summary, config_yaml: configYaml };
  }

  getEquityPngPath(runId: string): string | null {
    const p = this.resolveSafe([runId, 'equity.png']);
    if (!p || !fs.existsSync(p)) return null;
    return p;
  }

  private buildReportIndexItem(filename: string): BacktestReportIndexItem | null {
    const filePath = this.resolveSafe([filename]);
    if (!filePath) return null;
    try {
      const stat = fs.statSync(filePath);
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
      if (!isPlainObject(parsed)) return null;
      const normalized = this.normalizeReportObject(filename, stat.mtime.toISOString(), parsed);
      return {
        filename,
        size_bytes: stat.size,
        updated_at: stat.mtime.toISOString(),
        kind: inferReportKind(filename),
        title: prettifyTitle(filename),
        row_count: normalized.rows.length || normalized.is_screen.length || normalized.leverage_frontier.length,
        universe_count: typeof parsed.universe_count === 'number' ? parsed.universe_count : undefined,
        period: isPlainObject(parsed.period)
          ? (parsed.period as BacktestReportIndexItem['period'])
          : undefined,
      };
    } catch {
      return null;
    }
  }

  getReport(filename: string): NormalizedBacktestReport | null {
    if (!filename.endsWith('.json')) return null;
    const filePath = this.resolveSafe([filename]);
    if (!filePath || !fs.existsSync(filePath)) return null;
    try {
      const stat = fs.statSync(filePath);
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
      if (!isPlainObject(parsed)) return null;
      return this.normalizeReportObject(filename, stat.mtime.toISOString(), parsed);
    } catch {
      return null;
    }
  }

  private normalizeReportObject(
    filename: string,
    updatedAt: string,
    data: Record<string, unknown>
  ): NormalizedBacktestReport {
    const rows: NormalizedReportRow[] = [];
    const isScreen: NormalizedBacktestReport['is_screen'] = [];
    let leverageFrontier: Array<Record<string, unknown>> = [];
    let benchmarks: Record<string, unknown> | null = null;
    const meta: Record<string, unknown> = {};

    const recordContainers = ['results', 'evaluations', 'audit', 'runs'];
    let foundContainer = false;

    for (const key of recordContainers) {
      const val = data[key];
      if (isPlainObject(val)) {
        foundContainer = true;
        for (const [name, entry] of Object.entries(val)) {
          if (isPlainObject(entry)) {
            const row = extractRow(name, entry);
            if (row) rows.push(row);
          }
        }
      }
    }

    // Handle top-level strategy maps like exp_combo_audit.json
    if (!foundContainer) {
      for (const [name, entry] of Object.entries(data)) {
        if (isPlainObject(entry)) {
          const row = extractRow(name, entry);
          if (row) rows.push(row);
        }
      }
    }

    // Handle concentration_unlevered array (ceiling_500pct_analysis.json)
    if (Array.isArray(data.concentration_unlevered)) {
      for (const entry of data.concentration_unlevered) {
        if (isPlainObject(entry) && typeof entry.name === 'string') {
          const row = extractRow(entry.name, entry);
          if (row) rows.push(row);
        }
      }
    }

    // Handle IS screening arrays (is_screen, is_screening, is_hypotheses)
    const screenArrays = [data.is_screen, data.is_screening, data.is_hypotheses];
    for (const arr of screenArrays) {
      if (Array.isArray(arr)) {
        for (const entry of arr) {
          if (isPlainObject(entry) && typeof entry.name === 'string') {
            isScreen.push({
              name: entry.name,
              desc: typeof entry.desc === 'string' ? entry.desc : undefined,
              is: asMetrics(entry.is ?? entry.metrics_is),
              diag: isPlainObject(entry.diag)
                ? (entry.diag as Record<string, number | string | null>)
                : undefined,
            });
          }
        }
      }
    }

    // Handle leverage frontier arrays
    for (const [k, v] of Object.entries(data)) {
      if (k.startsWith('leverage_frontier') && Array.isArray(v)) {
        leverageFrontier = v.filter(isPlainObject);
      }
    }

    if (isPlainObject(data.benchmarks)) {
      benchmarks = data.benchmarks;
    }

    const metaKeys = [
      'universe_count',
      'universe_counts',
      'period',
      'selection_rule',
      'frozen_is_sharpe_winner',
      'frozen_is_cagr_winner',
      'initial_cash',
      'profit_multiple_vs_prev_E_433pct',
      'profit_multiple_vs_prev_A_140pct',
    ];
    for (const k of metaKeys) {
      if (data[k] !== undefined) meta[k] = data[k];
    }

    return {
      filename,
      title: prettifyTitle(filename),
      updated_at: updatedAt,
      meta,
      rows,
      is_screen: isScreen,
      leverage_frontier: leverageFrontier,
      benchmarks,
    };
  }
}
