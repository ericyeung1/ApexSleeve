import React, { useMemo, useState } from 'react';
import { ArrowDownRight, ArrowUpRight, X } from 'lucide-react';
import type {
  DashboardState,
  ManualOrderInput,
  PositionSide,
} from '../../shared/schemas/trading';
import { formatPrice, formatUsdt } from '../utils/format';

interface ManualOrderModalProps {
  state: DashboardState;
  onClose: () => void;
  onSubmit: (
    input: ManualOrderInput,
    accountId?: string
  ) => Promise<{ ok: boolean; error?: string }>;
}

export const ManualOrderModal: React.FC<ManualOrderModalProps> = ({
  state,
  onClose,
  onSubmit,
}) => {
  const { sleeves, positions, tickers, accounts, isConsolidated, selectedAccountId, config } = state;

  const openKeys = useMemo(
    () => new Set(positions.map((p) => `${p.accountId ?? selectedAccountId}:${p.sleeveId}`)),
    [positions, selectedAccountId]
  );

  const flatSleeves = useMemo(
    () =>
      sleeves.filter(
        (s) => !openKeys.has(`${s.accountId ?? selectedAccountId}:${s.id}`)
      ),
    [sleeves, openKeys, selectedAccountId]
  );

  const [selectedKey, setSelectedKey] = useState<string>(() => {
    const first = flatSleeves[0];
    return first ? `${first.accountId ?? selectedAccountId}:${first.id}` : '';
  });
  const [side, setSide] = useState<PositionSide>('LONG');
  const [riskPct, setRiskPct] = useState<string>(String(config.riskPerTradePct));
  const [customSl, setCustomSl] = useState<string>('');
  const [customTp, setCustomTp] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedSleeve = useMemo(() => {
    return (
      flatSleeves.find((s) => `${s.accountId ?? selectedAccountId}:${s.id}` === selectedKey) ??
      flatSleeves[0] ??
      null
    );
  }, [flatSleeves, selectedKey, selectedAccountId]);

  const livePrice = selectedSleeve ? (tickers[selectedSleeve.symbol]?.price ?? 0) : 0;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedSleeve) return;

    const riskNum = Number(riskPct);
    if (!Number.isFinite(riskNum) || riskNum < 0.25 || riskNum > 25) {
      setError('Risk per trade must be between 0.25% and 25%.');
      return;
    }

    const payload: ManualOrderInput = {
      sleeveId: selectedSleeve.id,
      side,
      riskPctOverride: riskNum,
    };

    if (customSl.trim()) {
      const slNum = Number(customSl);
      if (!Number.isFinite(slNum) || slNum <= 0) {
        setError('Custom Stop-Loss must be a valid positive number.');
        return;
      }
      payload.stopLoss = slNum;
    }

    if (customTp.trim()) {
      const tpNum = Number(customTp);
      if (!Number.isFinite(tpNum) || tpNum <= 0) {
        setError('Custom Take-Profit must be a valid positive number.');
        return;
      }
      payload.takeProfit = tpNum;
    }

    setSubmitting(true);
    setError(null);
    const targetAccount = selectedSleeve.accountId ?? (isConsolidated ? accounts[0]?.id : selectedAccountId);
    const res = await onSubmit(payload, targetAccount);
    setSubmitting(false);
    if (res.ok) {
      onClose();
    } else {
      setError(res.error ?? 'Failed to open manual position');
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label="Manual Quick Trade Ticket"
    >
      <div className="w-full max-w-md max-h-[90dvh] overflow-y-auto rounded-lg border border-border-strong bg-surface-elevated p-5 shadow-2xl space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-text-primary">Quick Manual Trade</h2>
            <p className="text-xs text-text-muted mt-0.5">
              Opens a risk-sized Market order on a flat sleeve with automatic or custom SL/TP protection.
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

        {flatSleeves.length === 0 ? (
          <div className="rounded-md border border-border-subtle bg-surface p-4 text-xs text-text-muted text-center">
            All sleeves currently hold active positions. Close a position first to open a manual trade.
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-3.5">
            <div>
              <label htmlFor="manual-sleeve-select" className="block text-xs text-text-secondary mb-1">
                Target Flat Sleeve
              </label>
              <select
                id="manual-sleeve-select"
                value={selectedSleeve ? `${selectedSleeve.accountId ?? selectedAccountId}:${selectedSleeve.id}` : ''}
                onChange={(e) => setSelectedKey(e.target.value)}
                className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs text-text-primary min-h-[38px]"
              >
                {flatSleeves.map((s) => {
                  const key = `${s.accountId ?? selectedAccountId}:${s.id}`;
                  const acctPrefix = isConsolidated && s.accountName ? `[${s.accountName}] ` : '';
                  const eng =
                    s.engine === 'KELTNER_BREAKOUT'
                      ? 'Keltner'
                      : s.engine === 'DONCHIAN_SUPERTREND'
                        ? 'Donchian'
                        : s.engine === 'CUSTOM_SPEC'
                          ? 'Custom'
                          : s.engine === 'EXCHANGE_SYNC'
                            ? 'Exchange Sync'
                            : 'Supertrend';
                  return (
                    <option key={key} value={key}>
                      {acctPrefix}
                      {s.symbol} · {eng} ({formatUsdt(s.allocatedEquity)})
                    </option>
                  );
                })}
              </select>
            </div>

            {/* Direction Toggle */}
            <div>
              <span className="block text-xs text-text-secondary mb-1">Direction</span>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setSide('LONG')}
                  className={`flex items-center justify-center gap-1.5 rounded-md border px-3 py-2 text-xs font-semibold min-h-[40px] transition-colors ${
                    side === 'LONG'
                      ? 'border-semantic-green bg-semantic-green-muted text-semantic-green'
                      : 'border-border-strong bg-surface text-text-secondary hover:bg-surface-hover'
                  }`}
                >
                  <ArrowUpRight className="h-3.5 w-3.5" />
                  LONG / BUY
                </button>
                <button
                  type="button"
                  onClick={() => setSide('SHORT')}
                  className={`flex items-center justify-center gap-1.5 rounded-md border px-3 py-2 text-xs font-semibold min-h-[40px] transition-colors ${
                    side === 'SHORT'
                      ? 'border-semantic-red bg-semantic-red-muted text-semantic-red'
                      : 'border-border-strong bg-surface text-text-secondary hover:bg-surface-hover'
                  }`}
                >
                  <ArrowDownRight className="h-3.5 w-3.5" />
                  SHORT / SELL
                </button>
              </div>
            </div>

            {selectedSleeve && (
              <div className="grid grid-cols-2 gap-2 rounded-md border border-border-subtle bg-surface px-3 py-2 text-xs font-mono tabular-nums">
                <div>
                  <span className="block font-sans text-[10px] text-text-muted">Live Mark</span>
                  <span className="text-text-primary font-semibold">
                    {formatPrice(selectedSleeve.symbol, livePrice)}
                  </span>
                </div>
                <div className="text-right">
                  <span className="block font-sans text-[10px] text-text-muted">Sleeve Equity</span>
                  <span className="text-text-primary font-semibold">
                    {formatUsdt(selectedSleeve.allocatedEquity)}
                  </span>
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div>
                <label htmlFor="manual-risk-pct" className="block text-[11px] text-text-secondary mb-1">
                  Risk (%)
                </label>
                <input
                  id="manual-risk-pct"
                  type="number"
                  step="0.25"
                  min={0.25}
                  max={25}
                  value={riskPct}
                  onChange={(e) => setRiskPct(e.target.value)}
                  className="w-full rounded-md border border-border-strong bg-surface px-2.5 py-2 font-mono text-xs text-text-primary tabular-nums min-h-[38px]"
                />
              </div>
              <div>
                <label htmlFor="manual-sl" className="block text-[11px] text-text-secondary mb-1">
                  SL (auto if blank)
                </label>
                <input
                  id="manual-sl"
                  type="number"
                  step="any"
                  placeholder="Auto ATR"
                  value={customSl}
                  onChange={(e) => setCustomSl(e.target.value)}
                  className="w-full rounded-md border border-border-strong bg-surface px-2.5 py-2 font-mono text-xs text-text-primary tabular-nums min-h-[38px]"
                />
              </div>
              <div>
                <label htmlFor="manual-tp" className="block text-[11px] text-text-secondary mb-1">
                  TP (auto if blank)
                </label>
                <input
                  id="manual-tp"
                  type="number"
                  step="any"
                  placeholder={`${config.tpRMultiple}R`}
                  value={customTp}
                  onChange={(e) => setCustomTp(e.target.value)}
                  className="w-full rounded-md border border-border-strong bg-surface px-2.5 py-2 font-mono text-xs text-text-primary tabular-nums min-h-[38px]"
                />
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
                className={`rounded-md px-4 py-2 text-xs font-semibold text-text-primary disabled:opacity-50 min-h-[44px] sm:min-h-[38px] ${
                  side === 'LONG'
                    ? 'bg-semantic-green hover:bg-semantic-green/90'
                    : 'bg-semantic-red hover:bg-semantic-red/90'
                }`}
              >
                {submitting ? 'Submitting...' : `Open ${side} Market`}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
