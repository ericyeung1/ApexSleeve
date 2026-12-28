import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Download,
  FileCode2,
  FolderInput,
  Play,
  Power,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Upload,
} from 'lucide-react';
import type {
  CustomStrategySummary,
  StrategySemanticIssue,
} from '../../shared/schemas/strategySpec';
import type {
  AccountProvisionResult,
  TradingMode,
  TradingSymbol,
} from '../../shared/schemas/trading';
import { formatPrice } from '../utils/format';
import { ProvisioningChecklistCard } from './ProvisioningChecklistCard';

export interface StrategyDryRunPreviewItem {
  symbol: TradingSymbol;
  timeframe: string;
  close: number | null;
  rawSignal: 1 | 0 | -1;
  action: 'OPEN_LONG' | 'OPEN_SHORT' | 'EXIT_TO_FLAT' | 'HOLD';
  reason: string;
  slPct: number | null;
  score: number;
  indicators: Record<string, number | null>;
}

export interface StrategyValidationResponse {
  valid: boolean;
  errors: StrategySemanticIssue[];
  resolved?: {
    id: string;
    name: string;
    schemaVersion: string;
    timeframe: string;
    symbolMode: string;
    activeSymbols: string[];
    unsupportedSymbols: string[];
    maxConcurrentPositions: number;
    rankBy: string;
    sizingMode?: string;
    slotNotionalPct?: number | null;
    maxHoldBars?: number | null;
    spotCollateralOverlay?: {
      enabled: boolean;
      symbol: string;
      targetWeight: number;
      rebalanceFreq: string;
    } | null;
    riskPerTradePct: number;
    maxLeverage: number;
    maxGrossLeverageCap: number;
    slMode: string;
    marginMode: string;
    isolatedMarginCapPct: number | null;
    indicatorCount: number;
    phase2Notices: string[];
  };
  previews: StrategyDryRunPreviewItem[];
}

interface StrategyUploadPanelProps {
  strategies: CustomStrategySummary[];
  targetAccountId: string;
  targetAccountLabel: string;
  targetAccountMode: TradingMode;
  onValidateSpec: (specJson: string) => Promise<{
    ok: boolean;
    error?: string;
    data?: StrategyValidationResponse;
  }>;
  onUploadSpec: (specJson: string) => Promise<{ ok: boolean; error?: string }>;
  onUpdateSpec: (id: string, specJson: string) => Promise<{ ok: boolean; error?: string }>;
  onActivateSpec: (
    id: string,
    accountId?: string,
    options?: { executeInitialSpotRebalance?: boolean }
  ) => Promise<{
    ok: boolean;
    error?: string;
    data?: { notices?: string[]; provisioning?: AccountProvisionResult };
  }>;
  onDeactivateSpec: (id: string, accountId?: string) => Promise<{ ok: boolean; error?: string }>;
  onDeleteSpec: (id: string) => Promise<{ ok: boolean; error?: string }>;
  onSyncAccountToStrategy: (
    accountId: string,
    options?: { executeInitialSpotRebalance?: boolean }
  ) => Promise<{
    ok: boolean;
    error?: string;
    data?: { accountId: string; provisioning: AccountProvisionResult };
  }>;
}

const MAX_PAYLOAD_BYTES = 256 * 1024;

export const StrategyUploadPanel: React.FC<StrategyUploadPanelProps> = ({
  strategies,
  targetAccountId,
  targetAccountLabel,
  targetAccountMode,
  onValidateSpec,
  onUploadSpec,
  onUpdateSpec,
  onActivateSpec,
  onDeactivateSpec,
  onDeleteSpec,
  onSyncAccountToStrategy,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [editorText, setEditorText] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [validating, setValidating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [syncingAccount, setSyncingAccount] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [validation, setValidation] = useState<StrategyValidationResponse | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [provisioningResult, setProvisioningResult] = useState<AccountProvisionResult | null>(null);
  const [executeInitialSpotRebalance, setExecuteInitialSpotRebalance] = useState<boolean>(
    targetAccountMode === 'TESTNET' || targetAccountMode === 'DEMO'
  );
  const [copiedSchema, setCopiedSchema] = useState(false);
  const [runIdInput, setRunIdInput] = useState('');
  const [importingRun, setImportingRun] = useState(false);

  useEffect(() => {
    setExecuteInitialSpotRebalance(targetAccountMode === 'TESTNET' || targetAccountMode === 'DEMO');
  }, [targetAccountMode, targetAccountId]);

  const byteSize = new TextEncoder().encode(editorText).length;
  const overLimit = byteSize > MAX_PAYLOAD_BYTES;

  const loadFile = async (file: File) => {
    if (file.size > MAX_PAYLOAD_BYTES) {
      setFeedback({
        type: 'err',
        text: `File "${file.name}" is ${(file.size / 1024).toFixed(1)} KB (max 256 KB).`,
      });
      return;
    }
    const text = await file.text();
    setEditorText(text);
    setEditingId(null);
    setValidation(null);
    setFeedback({
      type: 'ok',
      text: `Loaded "${file.name}" (${(file.size / 1024).toFixed(1)} KB). Click Validate & Preview to inspect signals.`,
    });
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      void loadFile(file);
    }
    e.target.value = '';
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      void loadFile(file);
    }
  };

  const handleDownloadExample = async (template: 'd34' | 'idls-v2' | 'idls-v2-q' = 'd34') => {
    setFeedback(null);
    try {
      const urlPath =
        template === 'idls-v2-q'
          ? '/api/strategies/example?template=idls-v2-q'
          : template === 'idls-v2'
            ? '/api/strategies/example?template=idls-v2'
            : '/api/strategies/example';
      const res = await fetch(urlPath);
      if (!res.ok) throw new Error(`Failed to fetch example (${res.status})`);
      const data = (await res.json()) as { spec: Record<string, unknown> };
      const pretty = JSON.stringify(data.spec, null, 2);
      setEditorText(pretty);
      setEditingId(null);
      setValidation(null);

      const blob = new Blob([pretty], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download =
        template === 'idls-v2-q'
          ? 'idls-v2-btc-spot-full-neutral-quarterly.strategy.json'
          : template === 'idls-v2'
            ? 'idls-v2-btc-spot-full-neutral.strategy.json'
            : 'd34-st34-iso-1pct-v1.strategy.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);

      setFeedback({
        type: 'ok',
        text:
          template === 'idls-v2-q'
            ? 'Loaded IDLS-v2 + 1xL BTC Spot Full Neutral (Quarterly) example JSON into the editor.'
            : template === 'idls-v2'
              ? 'Loaded IDLS-v2 + 1xL BTC Spot Full Neutral (Monthly) example JSON into the editor.'
              : 'Downloaded D34/ST3.4 ISO 1% example JSON and loaded it into the editor.',
      });
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to download example spec',
      });
    }
  };

  const handleCopySchemaUrl = async () => {
    const fullUrl = `${window.location.origin}/api/strategies/schema`;
    try {
      await navigator.clipboard.writeText(fullUrl);
      setCopiedSchema(true);
      setTimeout(() => setCopiedSchema(false), 2000);
    } catch {
      setFeedback({ type: 'ok', text: `Schema endpoint: ${fullUrl}` });
    }
  };

  const handleImportBacktestRun = async () => {
    const trimmed = runIdInput.trim();
    if (!trimmed) return;
    setImportingRun(true);
    setFeedback(null);
    try {
      const res = await fetch(
        `/api/backtests/runs/${encodeURIComponent(trimmed)}/strategy-spec`
      );
      const data = (await res.json()) as {
        error?: string;
        spec?: unknown;
        valid?: boolean;
      };
      if (!res.ok || !data.spec) {
        setFeedback({
          type: 'err',
          text: data.error ?? `No strategy_spec.json found for run "${trimmed}"`,
        });
      } else {
        setEditorText(JSON.stringify(data.spec, null, 2));
        setEditingId(null);
        setValidation(null);
        setFeedback({
          type: 'ok',
          text: `Imported strategy_spec.json from backtest run "${trimmed}". Click Validate & Preview.`,
        });
      }
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to fetch backtest run spec',
      });
    } finally {
      setImportingRun(false);
    }
  };

  const handleValidate = async () => {
    if (!editorText.trim()) {
      setFeedback({ type: 'err', text: 'Paste or upload a strategy JSON file first.' });
      return;
    }
    if (overLimit) {
      setFeedback({ type: 'err', text: 'Strategy JSON exceeds the 256 KB server limit.' });
      return;
    }
    setValidating(true);
    setFeedback(null);
    const res = await onValidateSpec(editorText);
    setValidating(false);
    if (!res.ok) {
      setFeedback({ type: 'err', text: res.error ?? 'Validation request failed' });
      return;
    }
    if (res.data) {
      setValidation(res.data);
      if (res.data.valid) {
        setFeedback({
          type: 'ok',
          text: `Valid apexsleeve.strategy.v1 spec "${res.data.resolved?.name ?? ''}" — dry-run signals computed on ${res.data.previews.length} pair(s).`,
        });
      } else {
        setFeedback({
          type: 'err',
          text: `Validation failed with ${res.data.errors.length} issue(s). See details below.`,
        });
      }
    }
  };

  const handleSave = async () => {
    if (!editorText.trim()) {
      setFeedback({ type: 'err', text: 'Paste or upload a strategy JSON file first.' });
      return;
    }
    if (overLimit) {
      setFeedback({ type: 'err', text: 'Strategy JSON exceeds the 256 KB server limit.' });
      return;
    }
    setSaving(true);
    setFeedback(null);
    const res = editingId
      ? await onUpdateSpec(editingId, editorText)
      : await onUploadSpec(editorText);
    setSaving(false);
    if (res.ok) {
      setFeedback({
        type: 'ok',
        text: editingId
          ? `Updated strategy "${editingId}".`
          : 'Uploaded and saved custom strategy to SQLite.',
      });
      setEditingId(null);
    } else if (res.error) {
      setFeedback({ type: 'err', text: res.error });
    }
  };

  const handleEditStrategy = async (id: string) => {
    setBusyId(id);
    setFeedback(null);
    try {
      const res = await fetch(`/api/strategies/${encodeURIComponent(id)}`);
      const data = (await res.json()) as { spec?: unknown; rawSpecJson?: string; error?: string };
      if (!res.ok) {
        setFeedback({ type: 'err', text: data.error ?? 'Failed to load strategy JSON' });
      } else {
        setEditorText(
          data.spec ? JSON.stringify(data.spec, null, 2) : (data.rawSpecJson ?? '')
        );
        setEditingId(id);
        setValidation(null);
        setFeedback({
          type: 'ok',
          text: `Loaded "${id}" into editor for editing.`,
        });
      }
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to load strategy JSON',
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleActivate = async (id: string) => {
    setBusyId(id);
    setFeedback(null);
    const res = await onActivateSpec(id, targetAccountId, {
      executeInitialSpotRebalance:
        targetAccountMode !== 'PAPER' ? executeInitialSpotRebalance : undefined,
    });
    setBusyId(null);
    if (res.ok) {
      const notices = res.data?.notices ?? [];
      if (res.data?.provisioning) {
        setProvisioningResult(res.data.provisioning);
      }
      setFeedback({
        type: 'ok',
        text:
          notices.length > 0
            ? `Activated "${id}" on ${targetAccountLabel}. Notice: ${notices[0]}`
            : `Activated "${id}" on ${targetAccountLabel} and rebuilt sleeves atomically.`,
      });
    } else if (res.error) {
      setFeedback({ type: 'err', text: res.error });
    }
  };

  const handleSyncAccount = async () => {
    setSyncingAccount(true);
    setFeedback(null);
    try {
      const res = await onSyncAccountToStrategy(targetAccountId, {
        executeInitialSpotRebalance:
          targetAccountMode !== 'PAPER' ? executeInitialSpotRebalance : undefined,
      });
      if (res.ok && res.data?.provisioning) {
        setProvisioningResult(res.data.provisioning);
        setFeedback({
          type: 'ok',
          text: `Synced ${targetAccountLabel} to active strategy (${res.data.provisioning.strategyName}).`,
        });
      } else if (res.error) {
        setFeedback({ type: 'err', text: res.error });
      }
    } finally {
      setSyncingAccount(false);
    }
  };

  const handleDeactivate = async (id: string) => {
    setBusyId(id);
    setFeedback(null);
    const res = await onDeactivateSpec(id, targetAccountId);
    setBusyId(null);
    if (res.ok) {
      setFeedback({
        type: 'ok',
        text: `Deactivated "${id}" and restored built-in sleeves on ${targetAccountLabel}.`,
      });
    } else if (res.error) {
      setFeedback({ type: 'err', text: res.error });
    }
  };

  const handleDelete = async (id: string) => {
    setBusyId(id);
    setFeedback(null);
    const res = await onDeleteSpec(id);
    setBusyId(null);
    if (res.ok) {
      if (editingId === id) setEditingId(null);
      setFeedback({ type: 'ok', text: `Deleted strategy "${id}".` });
    } else if (res.error) {
      setFeedback({ type: 'err', text: res.error });
    }
  };

  return (
    <section
      aria-label="Uploadable Strategy Engine"
      className="rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-4"
    >
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <FileCode2 className="h-4 w-4 text-accent-primary shrink-0" aria-hidden="true" />
            <h2 className="text-sm font-semibold text-text-primary">
              Uploadable Strategy Engine
            </h2>
            <span className="rounded border border-border-strong bg-surface px-1.5 py-0.5 font-mono text-[10px] text-accent-primary">
              apexsleeve.strategy.v1
            </span>
            <span className="text-[11px] font-mono text-text-muted">
              Zero-rebuild · Declarative AST
            </span>
          </div>
          <p className="text-xs text-text-muted mt-1">
            Upload any validated strategy JSON exported from your Backtest repo. Strictly causal
            (zero eval, zero look-ahead). Activation applies to{' '}
            <span className="font-mono text-text-secondary">{targetAccountLabel}</span>.
          </p>
        </div>

        <div className="flex flex-wrap xl:flex-nowrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void handleDownloadExample('idls-v2-q')}
            data-testid="load-idls-v2-quarterly-example-btn"
            className="inline-flex items-center gap-1.5 rounded-md border border-accent-primary/60 bg-accent-primary/15 px-3 py-2 text-xs font-medium text-text-primary hover:bg-accent-primary/25 transition-colors whitespace-nowrap min-h-[38px]"
          >
            <Download className="h-3.5 w-3.5 text-accent-primary shrink-0" aria-hidden="true" />
            <span>Example (IDLS-v2 Quarterly)</span>
          </button>

          <button
            type="button"
            onClick={() => void handleDownloadExample('idls-v2')}
            data-testid="load-idls-v2-example-btn"
            className="inline-flex items-center gap-1.5 rounded-md border border-accent-primary/40 bg-accent-primary/10 px-3 py-2 text-xs font-medium text-text-primary hover:bg-accent-primary/20 transition-colors whitespace-nowrap min-h-[38px]"
          >
            <Download className="h-3.5 w-3.5 text-accent-primary shrink-0" aria-hidden="true" />
            <span>Example (IDLS-v2 Monthly)</span>
          </button>

          <button
            type="button"
            onClick={() => void handleDownloadExample('d34')}
            className="inline-flex items-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-primary hover:bg-surface-hover transition-colors whitespace-nowrap min-h-[38px]"
          >
            <Download className="h-3.5 w-3.5 text-accent-primary shrink-0" aria-hidden="true" />
            <span>Example (D34/ST3.4 ISO 1%)</span>
          </button>

          <button
            type="button"
            onClick={() => void handleCopySchemaUrl()}
            className="inline-flex items-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover transition-colors whitespace-nowrap min-h-[38px]"
          >
            <Copy className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{copiedSchema ? 'Copied Schema URL' : 'Copy Schema URL'}</span>
          </button>

          <a
            href="/api/strategies/schema"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 rounded-md border border-border-subtle bg-surface px-2.5 py-2 text-xs font-mono text-text-muted hover:text-text-primary hover:border-border-strong transition-colors whitespace-nowrap min-h-[38px]"
          >
            /api/strategies/schema
          </a>
        </div>
      </div>

      {/* Dropzone + Backtest Run Import */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={handleDrop}
          className={`lg:col-span-2 rounded-md border border-dashed p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 transition-colors ${
            isDragging
              ? 'border-accent-primary bg-accent-primary/10'
              : 'border-border-strong bg-surface hover:border-accent-primary/60'
          }`}
        >
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-border-subtle bg-surface-elevated text-accent-primary">
              <Upload className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <div className="text-xs font-semibold text-text-primary">
                Drop a <span className="font-mono">.json</span> strategy spec here
              </div>
              <div className="text-[11px] text-text-muted">
                Strict Zod schema validation · Max 256 KB · Risk &amp; leverage bounded &le; 25
              </div>
            </div>
          </div>
          <div className="shrink-0">
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              onChange={handleFileChange}
              className="hidden"
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="rounded-md border border-border-strong bg-surface-elevated px-3 py-2 text-xs font-medium text-text-primary hover:bg-surface-hover transition-colors min-h-[40px] w-full sm:w-auto"
            >
              Browse JSON File
            </button>
          </div>
        </div>

        {/* Import from Backtest Run Folder */}
        <div className="rounded-md border border-border-subtle bg-surface p-3.5 space-y-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-text-secondary">
            <FolderInput className="h-3.5 w-3.5 text-accent-primary" aria-hidden="true" />
            <span>Import from Backtest Run</span>
          </div>
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={runIdInput}
              onChange={(e) => setRunIdInput(e.target.value)}
              placeholder="runId (e.g. run_2026_01)"
              aria-label="Backtest Run ID"
              className="w-full min-w-0 rounded-md border border-border-strong bg-surface-elevated px-2.5 py-2 font-mono text-xs text-text-primary placeholder:text-text-muted min-h-[40px]"
            />
            <button
              type="button"
              disabled={importingRun || !runIdInput.trim()}
              onClick={() => void handleImportBacktestRun()}
              className="rounded-md border border-border-strong bg-surface-elevated px-3 py-2 text-xs font-medium text-text-primary hover:bg-surface-hover disabled:opacity-50 transition-colors whitespace-nowrap min-h-[40px]"
            >
              {importingRun ? 'Loading...' : 'Import'}
            </button>
          </div>
        </div>
      </div>

      {/* JSON Editor */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2">
            <label htmlFor="strategy-spec-json" className="font-medium text-text-secondary">
              Strategy Specification JSON
            </label>
            {editingId && (
              <span className="rounded bg-accent-primary/15 px-1.5 py-0.5 font-mono text-[11px] text-accent-primary">
                Editing: {editingId}
              </span>
            )}
          </div>
          <div className="flex items-center gap-3">
            <span
              className={`font-mono text-[11px] tabular-nums ${
                overLimit ? 'text-semantic-red' : 'text-text-muted'
              }`}
            >
              {(byteSize / 1024).toFixed(1)} / 256 KB
            </span>
            {editorText && (
              <button
                type="button"
                onClick={() => {
                  setEditorText('');
                  setEditingId(null);
                  setValidation(null);
                  setFeedback(null);
                }}
                className="text-[11px] text-text-muted hover:text-text-primary transition-colors"
              >
                Clear
              </button>
            )}
          </div>
        </div>

        <textarea
          id="strategy-spec-json"
          value={editorText}
          onChange={(e) => {
            setEditorText(e.target.value);
            setValidation(null);
          }}
          rows={9}
          spellCheck={false}
          placeholder='Paste an apexsleeve.strategy.v1 JSON spec here, or click "Download Example (D34/ST3.4 ISO 1%)" to inspect the champion template...'
          className="w-full rounded-md border border-border-strong bg-surface p-3 font-mono text-xs text-text-primary placeholder:text-text-muted focus:border-accent-primary focus:outline-none"
        />

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={validating || !editorText.trim() || overLimit}
              onClick={() => void handleValidate()}
              className="inline-flex items-center gap-1.5 rounded-md border border-border-strong bg-surface px-3.5 py-2 text-xs font-semibold text-text-primary hover:bg-surface-hover disabled:opacity-50 transition-colors min-h-[40px]"
            >
              <ShieldCheck className="h-3.5 w-3.5 text-semantic-green" aria-hidden="true" />
              <span>{validating ? 'Validating...' : 'Validate & Preview'}</span>
            </button>

            <button
              type="button"
              disabled={saving || !editorText.trim() || overLimit}
              onClick={() => void handleSave()}
              className="inline-flex items-center gap-1.5 rounded-md bg-accent-primary px-4 py-2 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover disabled:opacity-50 transition-colors min-h-[40px]"
            >
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              <span>
                {saving
                  ? 'Saving...'
                  : editingId
                    ? `Update "${editingId}"`
                    : 'Save Strategy'}
              </span>
            </button>
          </div>
        </div>
      </div>

      {/* Feedback Banner */}
      {feedback && (
        <div
          role="status"
          className={`rounded-md border px-3 py-2 text-xs ${
            feedback.type === 'ok'
              ? 'border-semantic-green/40 bg-semantic-green-muted/40 text-semantic-green'
              : 'border-semantic-red/40 bg-semantic-red-muted/40 text-semantic-red'
          }`}
        >
          {feedback.text}
        </div>
      )}

      {/* Validation Result & Dry-Run Signal Preview */}
      {validation && !validation.valid && (
        <div className="rounded-md border border-semantic-red/40 bg-semantic-red-muted/20 p-3 space-y-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-semantic-red">
            <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>Schema / Semantic Validation Errors ({validation.errors.length})</span>
          </div>
          <ul className="space-y-1 text-xs font-mono text-text-secondary">
            {validation.errors.slice(0, 12).map((err, idx) => (
              <li key={`${err.path}-${idx}`} className="break-words">
                <span className="text-semantic-red">{err.path}</span>: {err.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      {validation && validation.valid && validation.resolved && (
        <div className="rounded-md border border-semantic-green/35 bg-surface p-3.5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-semantic-green">
              <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>
                Validated: {validation.resolved.name} ({validation.resolved.id})
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono text-text-secondary">
              <span>TF {validation.resolved.timeframe}</span>
              <span>·</span>
              <span>
                {validation.resolved.sizingMode === 'FIXED_NOTIONAL_PCT'
                  ? `Slot ${validation.resolved.slotNotionalPct ?? 10}%`
                  : `Risk ${validation.resolved.riskPerTradePct}%`}
              </span>
              <span>·</span>
              <span>MaxLev {validation.resolved.maxLeverage}x</span>
              <span>·</span>
              <span>
                {validation.resolved.marginMode}
                {validation.resolved.isolatedMarginCapPct !== null
                  ? ` (Cap ${validation.resolved.isolatedMarginCapPct}%)`
                  : ''}
              </span>
              {validation.resolved.maxHoldBars && (
                <>
                  <span>·</span>
                  <span>TimeStop {validation.resolved.maxHoldBars}d</span>
                </>
              )}
              {validation.resolved.spotCollateralOverlay?.enabled && (
                <>
                  <span>·</span>
                  <span className="text-accent-primary">
                    1xL {validation.resolved.spotCollateralOverlay.symbol} ({validation.resolved.spotCollateralOverlay.rebalanceFreq})
                  </span>
                </>
              )}
              <span>·</span>
              <span>{validation.resolved.indicatorCount} indicators</span>
            </div>
          </div>

          {validation.resolved.phase2Notices.length > 0 && (
            <div className="rounded border border-semantic-amber/35 bg-semantic-amber/10 px-3 py-2 space-y-1">
              {validation.resolved.phase2Notices.map((notice, idx) => (
                <div key={idx} className="text-[11px] text-semantic-amber">
                  Note: {notice}
                </div>
              ))}
            </div>
          )}

          {/* Dry-Run Signals Table (Desktop) */}
          <div className="hidden md:block overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-border-subtle text-[11px] uppercase tracking-wider text-text-muted">
                  <th className="py-1.5 pr-2 font-medium">Symbol</th>
                  <th className="py-1.5 px-2 font-medium text-right">Last Close</th>
                  <th className="py-1.5 px-2 font-medium text-center">Signal</th>
                  <th className="py-1.5 px-2 font-medium text-center">Action</th>
                  <th className="py-1.5 px-2 font-medium text-right">Planned SL</th>
                  <th className="py-1.5 px-2 font-medium text-right">Score</th>
                  <th className="py-1.5 pl-2 font-medium">Reason</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle/60 text-xs">
                {validation.previews.map((p) => (
                  <tr key={p.symbol}>
                    <td className="py-2 pr-2 font-semibold text-text-primary">
                      {p.symbol}{' '}
                      <span className="font-mono text-[10px] text-text-muted">{p.timeframe}</span>
                    </td>
                    <td className="py-2 px-2 text-right font-mono tabular-nums text-text-secondary">
                      {formatPrice(p.symbol, p.close)}
                    </td>
                    <td className="py-2 px-2 text-center font-mono">
                      <span
                        className={
                          p.rawSignal === 1
                            ? 'text-semantic-green'
                            : p.rawSignal === -1
                              ? 'text-semantic-red'
                              : 'text-text-muted'
                        }
                      >
                        {p.rawSignal === 1 ? 'LONG' : p.rawSignal === -1 ? 'SHORT' : 'FLAT'}
                      </span>
                    </td>
                    <td className="py-2 px-2 text-center font-mono text-text-primary">
                      {p.action}
                    </td>
                    <td className="py-2 px-2 text-right font-mono tabular-nums text-text-secondary">
                      {p.slPct !== null ? `${p.slPct.toFixed(2)}%` : '—'}
                    </td>
                    <td className="py-2 px-2 text-right font-mono tabular-nums text-text-muted">
                      {p.score.toFixed(2)}
                    </td>
                    <td className="py-2 pl-2 text-text-secondary">{p.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Dry-Run Signals Mobile Cards */}
          <div className="md:hidden space-y-2">
            {validation.previews.map((p) => (
              <div
                key={p.symbol}
                className="rounded border border-border-subtle bg-surface-elevated p-2.5 space-y-1 text-xs"
              >
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-text-primary">
                    {p.symbol} · {p.timeframe}
                  </span>
                  <span className="font-mono text-[11px] text-accent-primary">{p.action}</span>
                </div>
                <div className="flex items-center justify-between font-mono text-[11px] text-text-muted">
                  <span>Close: {formatPrice(p.symbol, p.close)}</span>
                  <span>SL: {p.slPct !== null ? `${p.slPct.toFixed(2)}%` : '—'}</span>
                </div>
                <p className="text-[11px] text-text-secondary">{p.reason}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Uploaded Strategies Library */}
      <div className="space-y-3 pt-2 border-t border-border-subtle">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-text-secondary">
            Uploaded Strategies ({strategies.length})
          </h3>
          <div className="flex flex-wrap items-center gap-3">
            {targetAccountMode !== 'PAPER' && (
              <label className="inline-flex items-center gap-2 text-xs text-text-secondary cursor-pointer select-none">
                <input
                  type="checkbox"
                  data-testid="library-execute-spot-rebalance-checkbox"
                  checked={executeInitialSpotRebalance}
                  onChange={(e) => setExecuteInitialSpotRebalance(e.target.checked)}
                  className="h-3.5 w-3.5 accent-accent-primary rounded"
                />
                <span>Execute initial Spot BTC rebalance now</span>
              </label>
            )}
            <button
              type="button"
              disabled={syncingAccount}
              onClick={() => void handleSyncAccount()}
              data-testid="library-sync-account-btn"
              className="inline-flex items-center gap-1.5 rounded-md border border-border-strong bg-surface px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-surface-hover disabled:opacity-50 transition-colors whitespace-nowrap min-h-[34px]"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 text-accent-primary ${syncingAccount ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>{syncingAccount ? 'Syncing Account...' : 'Sync Account to Strategy'}</span>
            </button>
          </div>
        </div>

        {provisioningResult && (
          <ProvisioningChecklistCard
            result={provisioningResult}
            onDismiss={() => setProvisioningResult(null)}
          />
        )}

        {strategies.length === 0 ? (
          <div className="rounded-md border border-border-subtle bg-surface px-4 py-6 text-center text-xs text-text-muted">
            No custom strategies uploaded yet. Download the{' '}
            <span className="font-mono text-text-secondary">D34/ST3.4 ISO 1%</span> example above
            or drop a JSON file exported from your Backtest repo.
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            {strategies.map((strat) => {
              const isBusy = busyId === strat.id;
              return (
                <article
                  key={strat.id}
                  className={`rounded-md border p-3.5 space-y-3 transition-colors ${
                    strat.active
                      ? 'border-accent-primary bg-accent-primary/10'
                      : 'border-border-subtle bg-surface'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <h4 className="text-sm font-semibold text-text-primary truncate">
                          {strat.name}
                        </h4>
                        {strat.active && (
                          <span className="rounded bg-semantic-green-muted px-1.5 py-0.5 font-mono text-[10px] font-semibold text-semantic-green">
                            ACTIVE
                          </span>
                        )}
                        {!strat.valid && (
                          <span className="rounded bg-semantic-red-muted px-1.5 py-0.5 font-mono text-[10px] font-semibold text-semantic-red">
                            INVALID
                          </span>
                        )}
                      </div>
                      <div className="font-mono text-[11px] text-text-muted truncate mt-0.5">
                        {strat.id} · {strat.version}
                      </div>
                    </div>
                    <span className="rounded border border-border-strong bg-surface-elevated px-2 py-0.5 font-mono text-[11px] text-text-secondary shrink-0">
                      {strat.timeframe}
                    </span>
                  </div>

                  {strat.description && (
                    <p className="text-xs text-text-secondary line-clamp-2">{strat.description}</p>
                  )}

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px] font-mono tabular-nums">
                    <div className="rounded border border-border-subtle bg-surface-elevated px-2 py-1.5">
                      <div className="text-text-muted font-sans text-[10px]">Risk / Trade</div>
                      <div className="text-text-primary">{strat.riskPerTradePct}%</div>
                    </div>
                    <div className="rounded border border-border-subtle bg-surface-elevated px-2 py-1.5">
                      <div className="text-text-muted font-sans text-[10px]">Max Leverage</div>
                      <div className="text-text-primary">{strat.maxLeverage}x</div>
                    </div>
                    <div className="rounded border border-border-subtle bg-surface-elevated px-2 py-1.5">
                      <div className="text-text-muted font-sans text-[10px]">Margin Mode</div>
                      <div className="text-text-primary">
                        {strat.marginMode}
                        {strat.isolatedMarginCapPct !== null
                          ? ` ${strat.isolatedMarginCapPct}%`
                          : ''}
                      </div>
                    </div>
                    <div className="rounded border border-border-subtle bg-surface-elevated px-2 py-1.5">
                      <div className="text-text-muted font-sans text-[10px]">Universe</div>
                      <div className="text-text-primary truncate">
                        {strat.symbolMode === 'FIXED'
                          ? `${strat.symbols.length} pairs`
                          : 'DYNAMIC'}
                      </div>
                    </div>
                  </div>

                  {strat.backtestRef && (
                    <div className="rounded border border-border-subtle/80 bg-surface-elevated/70 px-2.5 py-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] font-mono tabular-nums text-text-secondary">
                      <span className="text-text-muted font-sans">
                        Backtest ({strat.backtestRef.runId}):
                      </span>
                      {strat.backtestRef.cagr !== undefined && strat.backtestRef.cagr !== null && (
                        <span className="text-semantic-green">
                          CAGR {strat.backtestRef.cagr.toFixed(1)}%
                        </span>
                      )}
                      {strat.backtestRef.sharpe !== undefined &&
                        strat.backtestRef.sharpe !== null && (
                          <span>Sharpe {strat.backtestRef.sharpe.toFixed(2)}</span>
                        )}
                      {strat.backtestRef.maxDrawdownPct !== undefined &&
                        strat.backtestRef.maxDrawdownPct !== null && (
                          <span className="text-semantic-amber">
                            MaxDD {strat.backtestRef.maxDrawdownPct.toFixed(1)}%
                          </span>
                        )}
                      {strat.backtestRef.winRatePct !== undefined &&
                        strat.backtestRef.winRatePct !== null && (
                          <span>Win {strat.backtestRef.winRatePct.toFixed(1)}%</span>
                        )}
                      {strat.backtestRef.profitFactor !== undefined &&
                        strat.backtestRef.profitFactor !== null && (
                          <span>PF {strat.backtestRef.profitFactor.toFixed(2)}</span>
                        )}
                    </div>
                  )}

                  {strat.lastError && (
                    <div className="text-[11px] font-mono text-semantic-red break-words">
                      Error: {strat.lastError}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    {strat.active ? (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleDeactivate(strat.id)}
                        className="inline-flex items-center gap-1.5 rounded-md border border-semantic-amber/50 bg-semantic-amber/15 px-3 py-1.5 text-xs font-semibold text-semantic-amber hover:bg-semantic-amber/25 disabled:opacity-50 transition-colors min-h-[36px]"
                      >
                        <Power className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{isBusy ? 'Working...' : 'Deactivate'}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={isBusy || !strat.valid}
                        onClick={() => void handleActivate(strat.id)}
                        className="inline-flex items-center gap-1.5 rounded-md bg-accent-primary px-3 py-1.5 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover disabled:opacity-50 transition-colors min-h-[36px]"
                      >
                        <Play className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{isBusy ? 'Activating...' : 'Activate'}</span>
                      </button>
                    )}

                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleEditStrategy(strat.id)}
                      className="inline-flex items-center gap-1 rounded-md border border-border-strong bg-surface-elevated px-2.5 py-1.5 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover disabled:opacity-50 transition-colors min-h-[36px]"
                    >
                      Edit JSON
                    </button>

                    <a
                      href={`/api/strategies/${encodeURIComponent(strat.id)}/export`}
                      download={`${strat.id}.strategy.json`}
                      className="inline-flex items-center gap-1 rounded-md border border-border-strong bg-surface-elevated px-2.5 py-1.5 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover transition-colors min-h-[36px]"
                    >
                      <Download className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Export JSON</span>
                    </a>

                    <button
                      type="button"
                      disabled={isBusy || strat.active}
                      title={
                        strat.active
                          ? 'Deactivate this strategy before deleting it'
                          : 'Delete uploaded strategy'
                      }
                      onClick={() => void handleDelete(strat.id)}
                      className="inline-flex items-center gap-1 rounded-md border border-border-strong bg-surface-elevated px-2.5 py-1.5 text-xs font-medium text-semantic-red hover:bg-semantic-red-muted/30 disabled:opacity-40 disabled:cursor-not-allowed transition-colors min-h-[36px] ml-auto"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Delete</span>
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
};
