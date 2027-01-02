import React, { useEffect, useState } from 'react';
import { ShieldCheck, X } from 'lucide-react';
import type { Position, UpdatePositionStopsInput } from '../../shared/schemas/trading';
import { formatPrice, formatUsdt } from '../utils/format';

interface EditStopsModalProps {
  position: Position | null;
  onClose: () => void;
  onSave: (
    sleeveId: string,
    input: UpdatePositionStopsInput,
    accountId?: string
  ) => Promise<{ ok: boolean; error?: string }>;
}

export const EditStopsModal: React.FC<EditStopsModalProps> = ({
  position,
  onClose,
  onSave,
}) => {
  const [stopLossInput, setStopLossInput] = useState('');
  const [takeProfitInput, setTakeProfitInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (position) {
      setStopLossInput(String(position.stopLoss));
      setTakeProfitInput(position.takeProfit !== null ? String(position.takeProfit) : '');
      setError(null);
      setSaving(false);
    }
  }, [position]);

  if (!position) return null;

  const parsedSl = Number(stopLossInput);
  const parsedTp = takeProfitInput.trim() === '' ? null : Number(takeProfitInput);

  const canMoveToBreakeven =
    position.side === 'LONG'
      ? position.entryPrice < position.markPrice
      : position.entryPrice > position.markPrice;

  const riskUsd =
    Number.isFinite(parsedSl) && parsedSl > 0
      ? Math.abs(position.entryPrice - parsedSl) * position.qty
      : null;
  const rewardUsd =
    parsedTp !== null && Number.isFinite(parsedTp) && parsedTp > 0
      ? Math.abs(parsedTp - position.entryPrice) * position.qty
      : null;
  const rrRatio =
    riskUsd && rewardUsd && riskUsd > 1e-6 ? Number((rewardUsd / riskUsd).toFixed(2)) : null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!Number.isFinite(parsedSl) || parsedSl <= 0) {
      setError('Enter a valid positive Stop-Loss price.');
      return;
    }
    if (parsedTp !== null && (!Number.isFinite(parsedTp) || parsedTp <= 0)) {
      setError('Take-Profit must be a valid positive price or left blank.');
      return;
    }

    setSaving(true);
    const res = await onSave(
      position.sleeveId,
      { stopLoss: parsedSl, takeProfit: parsedTp },
      position.accountId
    );
    setSaving(false);
    if (res.ok) {
      onClose();
    } else if (res.error) {
      setError(res.error);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="edit-stops-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
    >
      <div className="w-full max-w-md max-h-[90dvh] overflow-y-auto rounded-lg border border-border-strong bg-surface-elevated p-5 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 id="edit-stops-title" className="text-sm font-semibold text-text-primary">
              Edit SL / TP — {position.symbol} ({position.side})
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
            aria-label="Close edit stops dialog"
            className="inline-flex items-center justify-center rounded-md p-1.5 text-text-muted hover:text-text-primary hover:bg-surface-hover transition-colors min-h-[44px] min-w-[44px] sm:min-h-[36px] sm:min-w-[36px] shrink-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="grid grid-cols-3 gap-2 rounded-md border border-border-subtle bg-surface p-2.5 text-xs font-mono tabular-nums">
          <div>
            <span className="block text-[10px] font-sans text-text-muted">Entry</span>
            <span className="text-text-secondary">{formatPrice(position.symbol, position.entryPrice)}</span>
          </div>
          <div>
            <span className="block text-[10px] font-sans text-text-muted">Live Mark</span>
            <span className="text-text-primary font-semibold">{formatPrice(position.symbol, position.markPrice)}</span>
          </div>
          <div className="text-right">
            <span className="block text-[10px] font-sans text-text-muted">Est. R:R</span>
            <span className="text-accent-primary font-semibold">
              {rrRatio !== null ? `${rrRatio}R` : '—'}
            </span>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3.5">
          <div>
            <div className="flex items-center justify-between mb-1">
              <label htmlFor="edit-sl-input" className="text-xs text-text-muted">
                Stop-Loss Price ({position.side === 'LONG' ? 'below mark' : 'above mark'})
              </label>
              <button
                type="button"
                disabled={!canMoveToBreakeven}
                onClick={() => setStopLossInput(String(position.entryPrice))}
                title={
                  canMoveToBreakeven
                    ? 'Set Stop-Loss equal to entry price'
                    : 'Position must be in profit to move stop to breakeven'
                }
                className="inline-flex items-center gap-1 text-[11px] font-medium text-accent-primary hover:underline disabled:opacity-40 disabled:no-underline"
              >
                <ShieldCheck className="h-3 w-3" aria-hidden="true" />
                <span>Breakeven</span>
              </button>
            </div>
            <input
              id="edit-sl-input"
              type="number"
              step="any"
              required
              value={stopLossInput}
              onChange={(e) => setStopLossInput(e.target.value)}
              className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono tabular-nums text-text-primary focus:border-accent-primary focus:outline-none min-h-[40px]"
            />
          </div>

          <div>
            <label htmlFor="edit-tp-input" className="block text-xs text-text-muted mb-1">
              Take-Profit Price (optional, {position.side === 'LONG' ? 'above mark' : 'below mark'})
            </label>
            <input
              id="edit-tp-input"
              type="number"
              step="any"
              value={takeProfitInput}
              onChange={(e) => setTakeProfitInput(e.target.value)}
              placeholder="Leave empty to run without fixed TP"
              className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono tabular-nums text-text-primary placeholder:text-text-muted focus:border-accent-primary focus:outline-none min-h-[40px]"
            />
          </div>

          {riskUsd !== null && (
            <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-text-muted">
              <span>Risk at SL: {formatUsdt(riskUsd)}</span>
              <span>Target Reward: {rewardUsd !== null ? formatUsdt(rewardUsd) : 'Open / Trail'}</span>
            </div>
          )}

          {error && (
            <p role="alert" className="text-xs text-semantic-red">
              {error}
            </p>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-border-strong bg-surface px-3.5 py-2 text-xs font-medium text-text-secondary hover:text-text-primary min-h-[44px] sm:min-h-[40px]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="rounded-md bg-accent-primary px-4 py-2 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover disabled:opacity-50 min-h-[44px] sm:min-h-[40px]"
            >
              {saving ? 'Updating...' : 'Save SL / TP'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
