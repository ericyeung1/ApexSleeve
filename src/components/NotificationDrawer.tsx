import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  CheckCheck,
  Info,
  Loader2,
  OctagonAlert,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import type {
  NotificationItem,
  NotificationSeverity,
  NotificationSource,
} from '../../shared/schemas/trading';
import { formatDateTime } from '../utils/format';

interface NotificationDrawerProps {
  open: boolean;
  onClose: () => void;
  unreadCount: number;
  latestNotification: NotificationItem | null;
  onFetchNotifications: (filters?: {
    source?: string;
    unreadOnly?: boolean;
    limit?: number;
  }) => Promise<{
    ok: boolean;
    data?: { notifications: NotificationItem[]; unreadCount: number };
    error?: string;
  }>;
  onMarkRead: (id: string) => Promise<{ ok: boolean; data?: { unreadCount: number }; error?: string }>;
  onMarkAllRead: () => Promise<{ ok: boolean; data?: { unreadCount: number }; error?: string }>;
  onClearHistory: () => Promise<{ ok: boolean; data?: { unreadCount: number }; error?: string }>;
}

const SOURCE_FILTERS: Array<{ id: 'ALL' | NotificationSource; label: string }> = [
  { id: 'ALL', label: 'All' },
  { id: 'ALERT_RULE', label: 'Alert Rules' },
  { id: 'RISK', label: 'Risk' },
  { id: 'UTA', label: 'UTA 7-Engine' },
  { id: 'AI_DESK', label: 'AI Desk' },
  { id: 'SYSTEM', label: 'System' },
];

const SOURCE_LABELS: Record<NotificationSource, string> = {
  ALERT_RULE: 'Alert Rule',
  RISK: 'Risk',
  UTA: 'UTA 7-Engine',
  AI_DESK: 'AI Desk',
  SYSTEM: 'System',
};

function renderSeverityIcon(severity: NotificationSeverity) {
  if (severity === 'CRITICAL') {
    return <OctagonAlert className="h-3.5 w-3.5 text-semantic-red shrink-0 mt-0.5" aria-hidden="true" />;
  }
  if (severity === 'WARN') {
    return <AlertTriangle className="h-3.5 w-3.5 text-semantic-amber shrink-0 mt-0.5" aria-hidden="true" />;
  }
  return <Info className="h-3.5 w-3.5 text-accent-primary shrink-0 mt-0.5" aria-hidden="true" />;
}

export const NotificationDrawer: React.FC<NotificationDrawerProps> = ({
  open,
  onClose,
  unreadCount,
  latestNotification,
  onFetchNotifications,
  onMarkRead,
  onMarkAllRead,
  onClearHistory,
}) => {
  const [sourceFilter, setSourceFilter] = useState<'ALL' | NotificationSource>('ALL');
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);

  const loadNotifications = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await onFetchNotifications({
      source: sourceFilter === 'ALL' ? undefined : sourceFilter,
      unreadOnly,
      limit: 150,
    });
    setLoading(false);
    if (res.ok && res.data) {
      setItems(res.data.notifications);
    } else if (res.error) {
      setError(res.error);
    }
  }, [onFetchNotifications, sourceFilter, unreadOnly]);

  useEffect(() => {
    if (!open) {
      setConfirmClear(false);
      return;
    }
    void loadNotifications();
  }, [open, loadNotifications]);

  // Live-append incoming WS notifications when drawer is open
  useEffect(() => {
    if (!open || !latestNotification) return;
    if (sourceFilter !== 'ALL' && latestNotification.source !== sourceFilter) return;
    setItems((prev) => {
      if (prev.some((n) => n.id === latestNotification.id)) return prev;
      return [latestNotification, ...prev].slice(0, 150);
    });
  }, [open, latestNotification, sourceFilter]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const handleMarkItemRead = async (item: NotificationItem) => {
    if (item.readAt !== null) return;
    const res = await onMarkRead(item.id);
    if (res.ok) {
      const now = Date.now();
      setItems((prev) =>
        unreadOnly
          ? prev.filter((n) => n.id !== item.id)
          : prev.map((n) => (n.id === item.id ? { ...n, readAt: now } : n))
      );
    }
  };

  const handleMarkAll = async () => {
    setBusyAction('read-all');
    const res = await onMarkAllRead();
    setBusyAction(null);
    if (res.ok) {
      const now = Date.now();
      setItems((prev) =>
        unreadOnly ? [] : prev.map((n) => (n.readAt === null ? { ...n, readAt: now } : n))
      );
    } else if (res.error) {
      setError(res.error);
    }
  };

  const handleClearAll = async () => {
    setBusyAction('clear');
    const res = await onClearHistory();
    setBusyAction(null);
    setConfirmClear(false);
    if (res.ok) {
      setItems([]);
    } else if (res.error) {
      setError(res.error);
    }
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div
        className="fixed inset-0 bg-black/60 backdrop-blur-[1px]"
        aria-hidden="true"
        onClick={onClose}
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="Notification history center"
        data-testid="notification-drawer"
        className="relative z-10 flex h-full w-full sm:w-[440px] max-w-full flex-col border-l border-border-strong bg-surface-elevated shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2 border-b border-border-subtle px-4 py-3.5">
          <div className="flex items-center gap-2 min-w-0">
            <Bell className="h-4 w-4 text-accent-primary shrink-0" aria-hidden="true" />
            <h2 className="text-sm font-semibold text-text-primary truncate">
              Notification Center
            </h2>
            {unreadCount > 0 && (
              <span className="font-mono text-[11px] font-semibold tabular-nums text-semantic-amber">
                {unreadCount} unread
              </span>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => void loadNotifications()}
              disabled={loading}
              aria-label="Refresh notifications"
              className="inline-flex items-center justify-center rounded-md p-1.5 text-text-muted hover:bg-surface-hover hover:text-text-primary min-h-[44px] min-w-[44px] sm:min-h-[34px] sm:min-w-[34px]"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close notifications"
              className="inline-flex items-center justify-center rounded-md p-1.5 text-text-muted hover:bg-surface-hover hover:text-text-primary min-h-[44px] min-w-[44px] sm:min-h-[34px] sm:min-w-[34px]"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Filters & Bulk Actions */}
        <div className="border-b border-border-subtle px-4 py-2.5 space-y-2.5 bg-surface/40">
          <div className="flex items-center gap-1 overflow-x-auto no-scrollbar">
            {SOURCE_FILTERS.map((f) => {
              const active = sourceFilter === f.id;
              return (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setSourceFilter(f.id)}
                  className={`rounded px-2.5 py-1 text-[11px] font-medium whitespace-nowrap transition-colors min-h-[36px] sm:min-h-[30px] ${
                    active
                      ? 'bg-accent-primary text-text-primary'
                      : 'border border-border-subtle bg-surface text-text-muted hover:text-text-primary'
                  }`}
                >
                  {f.label}
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <label className="inline-flex items-center gap-2 text-[11px] text-text-secondary cursor-pointer select-none">
              <input
                type="checkbox"
                checked={unreadOnly}
                onChange={(e) => setUnreadOnly(e.target.checked)}
                className="h-3.5 w-3.5 accent-accent-primary"
              />
              <span>Unread only</span>
            </label>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={busyAction !== null || unreadCount === 0}
                onClick={() => void handleMarkAll()}
                className="inline-flex items-center gap-1 rounded border border-border-strong bg-surface px-2 py-1 text-[11px] font-medium text-text-secondary hover:text-text-primary hover:bg-surface-hover disabled:opacity-40 whitespace-nowrap"
              >
                <CheckCheck className="h-3 w-3" aria-hidden="true" />
                <span>Mark all read</span>
              </button>

              {confirmClear ? (
                <div className="inline-flex items-center gap-1">
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void handleClearAll()}
                    className="rounded bg-semantic-red px-2 py-1 text-[11px] font-semibold text-text-primary hover:opacity-90 whitespace-nowrap"
                  >
                    Confirm Clear
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClear(false)}
                    className="rounded border border-border-subtle px-2 py-1 text-[11px] text-text-muted hover:text-text-primary whitespace-nowrap"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={busyAction !== null || items.length === 0}
                  onClick={() => setConfirmClear(true)}
                  className="inline-flex items-center gap-1 rounded border border-border-strong bg-surface px-2 py-1 text-[11px] font-medium text-text-muted hover:text-semantic-red hover:border-semantic-red/40 disabled:opacity-40 whitespace-nowrap"
                >
                  <Trash2 className="h-3 w-3" aria-hidden="true" />
                  <span>Clear</span>
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Feed Body */}
        <div className="flex-1 overflow-y-auto pb-[env(safe-area-inset-bottom,0px)]">
          {error && (
            <div className="m-3 rounded-md border border-semantic-red/40 bg-semantic-red-muted/40 px-3 py-2 text-xs text-semantic-red flex items-center justify-between gap-2">
              <span>{error}</span>
              <button
                type="button"
                onClick={() => void loadNotifications()}
                className="underline font-medium shrink-0"
              >
                Retry
              </button>
            </div>
          )}

          {loading && items.length === 0 ? (
            <div className="flex items-center justify-center gap-2 py-12 text-xs text-text-muted">
              <Loader2 className="h-4 w-4 animate-spin text-accent-primary" aria-hidden="true" />
              <span>Loading notification history...</span>
            </div>
          ) : items.length === 0 ? (
            <div className="px-6 py-14 text-center space-y-2">
              <Bell className="h-6 w-6 text-text-muted mx-auto opacity-60" aria-hidden="true" />
              <p className="text-xs font-semibold text-text-primary">
                {unreadOnly ? 'All caught up' : 'No notifications recorded'}
              </p>
              <p className="text-[11px] text-text-muted leading-relaxed">
                {unreadOnly
                  ? 'No unread alerts match this filter.'
                  : 'Alert rule triggers, circuit breakers, UTA events, and AI Desk dispatches will persist here.'}
              </p>
            </div>
          ) : (
            <div className="divide-y divide-border-subtle">
              {items.map((item) => {
                const isUnread = item.readAt === null;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => void handleMarkItemRead(item)}
                    className={`w-full text-left px-4 py-3 transition-colors hover:bg-surface-hover/60 ${
                      isUnread ? 'bg-surface/80' : ''
                    }`}
                  >
                    <div className="flex items-start gap-2.5">
                      {renderSeverityIcon(item.severity)}
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-text-primary truncate">
                            {item.title}
                          </span>
                          <div className="flex items-center gap-1.5 shrink-0">
                            {isUnread && (
                              <span
                                className="h-2 w-2 rounded-full bg-accent-primary"
                                aria-label="Unread"
                              />
                            )}
                            <span className="font-mono text-[10px] tabular-nums text-text-muted whitespace-nowrap">
                              {formatDateTime(item.createdAt)}
                            </span>
                          </div>
                        </div>

                        <p className="text-xs text-text-secondary leading-relaxed break-words">
                          {item.message}
                        </p>

                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[10px] text-text-muted">
                          <span>{SOURCE_LABELS[item.source] ?? item.source}</span>
                          {item.accountName && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="truncate max-w-[160px]">{item.accountName}</span>
                            </>
                          )}
                          {item.symbol && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>{item.symbol}</span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </aside>
    </div>
  );
};
