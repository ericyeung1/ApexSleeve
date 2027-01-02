import React, { useMemo, useState } from 'react';
import { Scissors, X } from 'lucide-react';
import type { Position } from '../../shared/schemas/trading';
import { formatPrice, formatUsdt } from '../utils/format';

interface PartialCloseModalProps {
  position: Position;
  onClose: () => void;
  onConfirm: (closePct: number) => Promise<{ ok: boolean; error?: string }>;
}

const PRESET_PCTS = [25, 50, 75, 100] as const;

export const PartialCloseModal: React.FC<PartialCloseModalProps> = ({
  position,
  onClose,
  onConfirm,
}) => {
  const [closePct, setClosePct] = useState<number>(50);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const preview = useMemo(() => {
    const ratio = Math.max(0.05, Math.min(1, closePct / 100));
    const closeQty = position.qty * ratio;
    const remainingQty = Math.max(0, position.qty - closeQty);
    const estRealizedPnl = position.unrealizedPnl * ratio;
    return { closeQty, remainingQty, estRealizedPnl };
  }, [closePct, position]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    const res = await onConfirm(closePct);
    setSubmitting(false);
    if (res.ok) {
      onClose();
    } else {
      setError(res.error ?? 'Partial close failed');
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label={`Partial close ${position.symbol}`}
    >
      <div className="w-full max-w-md max-h-[90dvh] overflow-y-auto rounded-lg border border-border-strong bg-surface-elevated p-5 shadow-2xl space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-text-primary flex items-center gap-1.5">
              <Scissors className="h-4 w-4 text-accent-primary" />
              Partial Close — {position.symbol} ({position.side})
            </h2>
            <p className="text-xs text-text-muted mt-0.5">
              {position.engine === 'KELTNER_BREAKOUT'
                ? 'Engine A · Keltner'
                : position.engine === 'DONCHIAN_SUPERTREND'
                  ? 'Donchian · Supertrend'
                  : position.engine === 'CUSTOM_SPEC'
                    ? 'Custom Spec'
                    : position.engine === 'EXCHANGE_SYNC'
                      ? 'Exchange Sync'
                      : 'Engine B · Supertrend'}
              {position.accountName ? ` · ${position.accountName}` : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="inline-flex items-center justify-center rounded-md p-1.5 text-text-muted hover:text-text-primary hover:bg-surface-hover min-h-[44px] min-w-[44px] sm:min-h-[36px] sm:min-w-[36px] shrink-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          {/* Quick Percentage Chips */}
          <div>
            <span className="block text-xs text-text-secondary mb-2">Close Percentage</span>
            <div className="grid grid-cols-4 gap-2">
              {PRESET_PCTS.map((pct) => (
                <button
                  key={pct}
                  type="button"
                  onClick={() => setClosePct(pct)}
                  className={`rounded-md border px-2 py-2 font-mono text-xs font-semibold tabular-nums transition-colors min-h-[44px] sm:min-h-[38px] ${
                    closePct === pct
                      ? 'border-accent-primary bg-accent-primary/20 text-text-primary'
                      : 'border-border-strong bg-surface text-text-secondary hover:bg-surface-hover'
                  }`}
                >
                  {pct}%
                </button>
              ))}
            </div>
          </div>

          {/* Fine Slider + Numeric Readout */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <label htmlFor="partial-close-slider" className="text-text-muted">
                Custom Trim %
              </label>
              <span className="font-mono font-semibold text-text-primary tabular-nums">
                {closePct}%
              </span>
            </div>
            <input
              id="partial-close-slider"
              type="range"
              min={10}
              max={100}
              step={5}
              value={closePct}
              onChange={(e) => setClosePct(Number(e.target.value))}
              className="w-full accent-accent-primary"
            />
          </div>

          {/* Live Breakdown Summary */}
          <div className="grid grid-cols-2 gap-2.5 rounded-md border border-border-subtle bg-surface p-3 text-xs font-mono tabular-nums">
            <div>
              <span className="block font-sans text-[11px] text-text-muted">Live Mark</span>
              <span className="text-text-primary font-semibold">
                {formatPrice(position.symbol, position.markPrice)}
              </span>
            </div>
            <div className="text-right">
              <span className="block font-sans text-[11px] text-text-muted">Est. Realized PnL</span>
              <span
                className={`font-semibold ${
                  preview.estRealizedPnl >= 0 ? 'text-semantic-green' : 'text-semantic-red'
                }`}
              >
                {formatUsdt(preview.estRealizedPnl, true)}
              </span>
            </div>
            <div>
              <span className="block font-sans text-[11px] text-text-muted">Closing Qty</span>
              <span className="text-text-secondary">{Number(preview.closeQty.toPrecision(5))}</span>
            </div>
            <div className="text-right">
              <span className="block font-sans text-[11px] text-text-muted">Remaining Qty</span>
              <span className="text-text-secondary">{Number(preview.remainingQty.toPrecision(5))}</span>
            </div>
          </div>

          {error && (
            <div className="rounded-md border border-semantic-red/40 bg-semantic-red-muted px-3 py-2 text-xs text-semantic-red">
              {error}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-border-strong bg-surface px-3.5 py-2 text-xs font-medium text-text-secondary hover:bg-surface-hover min-h-[44px] sm:min-h-[38px]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="rounded-md bg-accent-primary px-4 py-2 text-xs font-semibold text-text-primary hover:bg-accent-primary/90 disabled:opacity-50 min-h-[44px] sm:min-h-[38px]"
            >
              {submitting ? 'Executing...' : `Close ${closePct}% Now`}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
