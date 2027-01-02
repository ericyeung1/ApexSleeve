import React, { useEffect, useState } from 'react';
import { BookOpen, Check, Loader2, Plus, Star, X } from 'lucide-react';
import type {
  TradeJournal,
  TradeRecord,
  UpdateTradeJournalInput,
} from '../../shared/schemas/trading';
import { formatDateTime, formatPrice, formatUsdt } from '../utils/format';

interface TradeJournalDrawerProps {
  trade: TradeRecord | null;
  availableTags: string[];
  onClose: () => void;
  onSaveJournal: (
    tradeId: string,
    input: UpdateTradeJournalInput
  ) => Promise<{ ok: boolean; data?: { journal: TradeJournal }; error?: string }>;
}

const PRESET_TAGS = [
  'A+ Setup',
  'Clean Breakout',
  'Trend Follow',
  'Mean Reversion',
  'Early Exit',
  'Late Entry',
  'Slippage',
  'Funding Drag',
  'Rule Violation',
  'Oversized',
];

const RATING_LABELS: Record<number, string> = {
  1: '1 · Poor',
  2: '2 · Subpar',
  3: '3 · Solid',
  4: '4 · Strong',
  5: '5 · A+',
};

export const TradeJournalDrawer: React.FC<TradeJournalDrawerProps> = ({
  trade,
  availableTags,
  onClose,
  onSaveJournal,
}) => {
  const [rating, setRating] = useState<number | null>(null);
  const [tags, setTags] = useState<string[]>([]);
  const [customTagInput, setCustomTagInput] = useState('');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    if (!trade) return;
    setRating(trade.journal?.rating ?? null);
    setTags(trade.journal?.tags ?? []);
    setNotes(trade.journal?.notes ?? '');
    setCustomTagInput('');
    setNotice(null);
  }, [trade]);

  useEffect(() => {
    if (!trade) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [trade, saving, onClose]);

  if (!trade) return null;

  const suggestedTags = Array.from(new Set([...PRESET_TAGS, ...availableTags])).slice(0, 16);

  const toggleTag = (tag: string) => {
    setTags((prev) => {
      if (prev.includes(tag)) {
        return prev.filter((t) => t !== tag);
      }
      if (prev.length >= 10) return prev;
      return [...prev, tag];
    });
  };

  const addCustomTag = () => {
    const clean = customTagInput.trim();
    if (!clean) return;
    if (clean.length > 32) {
      setNotice({ type: 'err', text: 'Tags must be 32 characters or fewer.' });
      return;
    }
    if (!tags.includes(clean) && tags.length < 10) {
      setTags((prev) => [...prev, clean]);
    }
    setCustomTagInput('');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setNotice(null);
    const res = await onSaveJournal(trade.id, {
      tradeSource: trade.tradeSource ?? 'ACCOUNT',
      accountId: trade.accountId,
      rating,
      tags,
      notes,
      markReviewed: true,
    });
    setSaving(false);
    if (res.ok) {
      setNotice({ type: 'ok', text: 'Trade journal saved.' });
    } else if (res.error) {
      setNotice({ type: 'err', text: res.error });
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div
        className="fixed inset-0 bg-black/60 backdrop-blur-[1px]"
        aria-hidden="true"
        onClick={() => {
          if (!saving) onClose();
        }}
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={`Trade journal for ${trade.symbol}`}
        data-testid="trade-journal-drawer"
        className="relative z-10 flex h-full w-full sm:w-[460px] max-w-full flex-col border-l border-border-strong bg-surface-elevated shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2 border-b border-border-subtle px-4 py-3.5">
          <div className="flex items-center gap-2 min-w-0">
            <BookOpen className="h-4 w-4 text-accent-primary shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-text-primary truncate">
                Trade Review — {trade.symbol} {trade.side}
              </h2>
              <p className="font-mono text-[11px] text-text-muted truncate">
                {trade.tradeSource === 'UTA' ? 'UTA 7-Engine' : trade.accountName ?? trade.accountId}
                {' · '}
                {formatDateTime(trade.closedAt)}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            aria-label="Close trade journal"
            className="inline-flex items-center justify-center rounded-md p-1.5 text-text-muted hover:bg-surface-hover hover:text-text-primary min-h-[44px] min-w-[44px] sm:min-h-[34px] sm:min-w-[34px]"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Execution Summary Strip */}
        <div className="border-b border-border-subtle bg-surface/50 px-4 py-3 grid grid-cols-3 gap-2.5 text-xs font-mono tabular-nums">
          <div>
            <span className="block font-sans text-[10px] text-text-muted">Net PnL</span>
            <span
              className={`font-semibold ${
                trade.netPnl >= 0 ? 'text-semantic-green' : 'text-semantic-red'
              }`}
            >
              {formatUsdt(trade.netPnl, true)}
            </span>
          </div>
          <div>
            <span className="block font-sans text-[10px] text-text-muted">R-Multiple</span>
            <span
              className={trade.rMultiple >= 0 ? 'text-semantic-green' : 'text-semantic-red'}
            >
              {trade.rMultiple >= 0 ? '+' : ''}
              {trade.rMultiple.toFixed(2)}R
            </span>
          </div>
          <div className="text-right">
            <span className="block font-sans text-[10px] text-text-muted">Exit Reason</span>
            <span className="text-text-secondary truncate block">
              {trade.exitReason.replace(/_/g, ' ')}
            </span>
          </div>
          <div className="col-span-2">
            <span className="block font-sans text-[10px] text-text-muted">Entry → Exit</span>
            <span className="text-text-primary">
              {formatPrice(trade.symbol, trade.entryPrice)} → {formatPrice(trade.symbol, trade.exitPrice)}
            </span>
          </div>
          <div className="text-right">
            <span className="block font-sans text-[10px] text-text-muted">Fees</span>
            <span className="text-text-muted">${trade.fees.toFixed(2)}</span>
          </div>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto px-4 pt-4 pb-[calc(1rem+env(safe-area-inset-bottom,0px))] space-y-5">
          {notice && (
            <div
              role="status"
              className={`rounded-md border px-3 py-2 text-xs ${
                notice.type === 'ok'
                  ? 'border-semantic-green/40 bg-semantic-green-muted/40 text-semantic-green'
                  : 'border-semantic-red/40 bg-semantic-red-muted/40 text-semantic-red'
              }`}
            >
              {notice.text}
            </div>
          )}

          {/* Execution Quality Rating */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label className="text-xs font-semibold text-text-primary">
                Execution Quality Rating
              </label>
              {rating !== null && (
                <button
                  type="button"
                  onClick={() => setRating(null)}
                  className="text-[11px] text-text-muted hover:text-text-primary"
                >
                  Clear rating
                </button>
              )}
            </div>
            <div className="grid grid-cols-5 gap-1.5">
              {[1, 2, 3, 4, 5].map((value) => {
                const active = rating === value;
                return (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setRating(active ? null : value)}
                    className={`flex flex-col items-center justify-center gap-0.5 rounded-md border py-2 text-[11px] font-mono transition-colors min-h-[44px] ${
                      active
                        ? 'border-accent-primary bg-accent-primary/20 text-text-primary font-semibold'
                        : 'border-border-subtle bg-surface text-text-secondary hover:border-border-strong hover:text-text-primary'
                    }`}
                  >
                    <Star
                      className={`h-3.5 w-3.5 ${
                        rating !== null && value <= rating
                          ? 'text-semantic-amber fill-semantic-amber'
                          : 'text-text-muted'
                      }`}
                      aria-hidden="true"
                    />
                    <span>{RATING_LABELS[value].split(' · ')[0]}</span>
                  </button>
                );
              })}
            </div>
            {rating !== null && (
              <p className="text-[11px] font-mono text-text-muted">{RATING_LABELS[rating]}</p>
            )}
          </div>

          {/* Setup & Mistake Tags */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label className="text-xs font-semibold text-text-primary">
                Setup &amp; Mistake Tags
              </label>
              <span className="font-mono text-[11px] text-text-muted">{tags.length}/10</span>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {suggestedTags.map((tag) => {
                const active = tags.includes(tag);
                return (
                  <button
                    key={tag}
                    type="button"
                    aria-pressed={active}
                    onClick={() => toggleTag(tag)}
                    className={`rounded border px-2.5 py-1 text-[11px] font-medium transition-colors whitespace-nowrap min-h-[36px] sm:min-h-[30px] ${
                      active
                        ? 'border-accent-primary bg-accent-primary/20 text-text-primary'
                        : 'border-border-subtle bg-surface text-text-secondary hover:border-border-strong hover:text-text-primary'
                    }`}
                  >
                    {tag}
                  </button>
                );
              })}
            </div>

            {tags.filter((t) => !suggestedTags.includes(t)).length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {tags
                  .filter((t) => !suggestedTags.includes(t))
                  .map((tag) => (
                    <button
                      key={tag}
                      type="button"
                      onClick={() => toggleTag(tag)}
                      className="inline-flex items-center gap-1 rounded border border-accent-primary bg-accent-primary/20 px-2 py-1 text-[11px] font-medium text-text-primary"
                    >
                      <span>{tag}</span>
                      <X className="h-3 w-3" aria-hidden="true" />
                    </button>
                  ))}
              </div>
            )}

            <div className="flex items-center gap-2 pt-1">
              <input
                type="text"
                value={customTagInput}
                onChange={(e) => setCustomTagInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addCustomTag();
                  }
                }}
                maxLength={32}
                placeholder="Add custom tag (e.g., CPI Volatility)..."
                className="flex-1 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs text-text-primary placeholder:text-text-muted min-h-[36px]"
              />
              <button
                type="button"
                onClick={addCustomTag}
                disabled={!customTagInput.trim() || tags.length >= 10}
                className="inline-flex items-center gap-1 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover disabled:opacity-40 whitespace-nowrap min-h-[36px]"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Add</span>
              </button>
            </div>
          </div>

          {/* Notes */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label htmlFor="trade-journal-notes" className="text-xs font-semibold text-text-primary">
                Post-Trade Notes
              </label>
              <span className="font-mono text-[10px] text-text-muted">{notes.length}/2000</span>
            </div>
            <textarea
              id="trade-journal-notes"
              rows={6}
              maxLength={2000}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Document regime alignment, fill quality, funding impact, and execution adjustments for next time..."
              className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs text-text-primary placeholder:text-text-muted focus:border-accent-primary focus:outline-none leading-relaxed"
            />
          </div>

          {trade.journal?.reviewedAt && (
            <p className="font-mono text-[11px] text-text-muted">
              Last reviewed {formatDateTime(trade.journal.reviewedAt)}
            </p>
          )}

          {/* Footer Submit */}
          <div className="flex items-center justify-end gap-2 pt-2 border-t border-border-subtle">
            <button
              type="button"
              disabled={saving}
              onClick={onClose}
              className="rounded-md border border-border-strong bg-surface px-3.5 py-2 text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover min-h-[44px] sm:min-h-[38px]"
            >
              Close
            </button>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-1.5 rounded-md bg-accent-primary px-4 py-2 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover disabled:opacity-50 min-h-[44px] sm:min-h-[38px]"
            >
              {saving ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  <span>Saving...</span>
                </>
              ) : (
                <>
                  <Check className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Save Review</span>
                </>
              )}
            </button>
          </div>
        </form>
      </aside>
    </div>
  );
};
