import React, { useEffect, useState } from 'react';
import { OctagonAlert, X } from 'lucide-react';
import type { TradingMode } from '../../shared/schemas/trading';

interface KillSwitchResult {
  ok: boolean;
  error?: string;
  needsAuth?: boolean;
}

interface KillSwitchModalProps {
  open: boolean;
  mode: TradingMode;
  scopeLabel?: string;
  openPositionCount: number;
  onClose: () => void;
  onConfirm: () => Promise<KillSwitchResult | void>;
}

export const KillSwitchModal: React.FC<KillSwitchModalProps> = ({
  open,
  mode,
  scopeLabel,
  openPositionCount,
  onClose,
  onConfirm,
}) => {
  const [executing, setExecuting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setErrorMsg(null);
    }
  }, [open]);

  if (!open) return null;

  const handleConfirm = async () => {
    setExecuting(true);
    setErrorMsg(null);
    try {
      const res = await onConfirm();
      if (res && !res.ok && !res.needsAuth) {
        setErrorMsg(res.error ?? 'Failed to execute emergency kill switch.');
        return;
      }
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to execute emergency kill switch.');
    } finally {
      setExecuting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-surface/80 backdrop-blur-sm p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="kill-switch-title"
    >
      <div className="w-full max-w-md max-h-[90dvh] overflow-y-auto rounded-xl border border-semantic-red/50 bg-surface-elevated p-5 shadow-2xl">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-semantic-red-muted text-semantic-red shrink-0">
              <OctagonAlert className="h-5 w-5" />
            </div>
            <div>
              <h2 id="kill-switch-title" className="text-base font-semibold text-text-primary">
                Activate Emergency Kill Switch
              </h2>
              <p className="text-xs text-text-muted mt-0.5">
                Scope: {scopeLabel ?? mode} · Open positions: {openPositionCount}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cancel emergency kill switch"
            className="rounded-md p-1.5 text-text-muted hover:bg-surface-hover hover:text-text-primary min-h-[44px] min-w-[44px] sm:min-h-[36px] sm:min-w-[36px] flex items-center justify-center shrink-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-4 rounded-lg border border-border-subtle bg-surface p-3.5 text-xs text-text-secondary space-y-1.5">
          <p className="font-medium text-text-primary">Execution sequence:</p>
          <p>1. Cancel all pending Post-Only, limit, and conditional orders on Bybit.</p>
          <p>2. Close all {openPositionCount} sleeve positions and sweep any unmapped live exchange positions via reduceOnly market orders.</p>
          <p>3. Pause all active strategy sleeves until manually resumed.</p>
        </div>

        {errorMsg && (
          <div
            role="alert"
            className="mt-3 rounded-lg border border-semantic-red/40 bg-semantic-red-muted px-3 py-2 text-xs text-semantic-red"
          >
            {errorMsg}
          </div>
        )}

        <div className="mt-5 flex items-center justify-end gap-2.5">
          <button
            type="button"
            onClick={onClose}
            disabled={executing}
            className="rounded-md border border-border-strong bg-surface px-4 py-2 text-xs font-medium text-text-primary hover:bg-surface-hover transition-colors min-h-[44px]"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleConfirm}
            disabled={executing}
            className="rounded-md bg-semantic-red px-4 py-2 text-xs font-semibold text-text-primary hover:opacity-90 disabled:opacity-50 transition-opacity min-h-[44px]"
          >
            {executing ? 'Executing Kill Switch...' : 'Confirm Kill Switch'}
          </button>
        </div>
      </div>
    </div>
  );
};
