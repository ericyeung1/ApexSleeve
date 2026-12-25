import React from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';

export const DashboardSkeleton: React.FC = () => {
  return (
    <div className="space-y-4 animate-pulse" aria-label="Loading trading workspace">
      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
        {Array.from({ length: 6 }).map((_, idx) => (
          <div
            key={idx}
            className="h-[88px] rounded-lg border border-border-subtle bg-surface-elevated p-4"
          >
            <div className="h-3 w-20 rounded bg-surface-hover mb-3" />
            <div className="h-6 w-28 rounded bg-surface-hover" />
          </div>
        ))}
      </div>
      <div className="h-[280px] rounded-lg border border-border-subtle bg-surface-elevated p-4">
        <div className="h-4 w-40 rounded bg-surface-hover mb-4" />
        <div className="h-[210px] w-full rounded bg-surface-hover/60" />
      </div>
      <div className="h-[220px] rounded-lg border border-border-subtle bg-surface-elevated p-4 space-y-3">
        <div className="h-4 w-48 rounded bg-surface-hover" />
        {Array.from({ length: 4 }).map((_, idx) => (
          <div key={idx} className="h-9 w-full rounded bg-surface-hover/60" />
        ))}
      </div>
    </div>
  );
};

export const ErrorRetryBanner: React.FC<{
  title?: string;
  message: string;
  onRetry: () => void;
}> = ({ title = 'Connection interrupted', message, onRetry }) => {
  return (
    <div
      role="alert"
      className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-lg border border-semantic-red/40 bg-semantic-red-muted/40 px-4 py-3"
    >
      <div className="flex items-start gap-3 min-w-0">
        <AlertTriangle className="h-5 w-5 text-semantic-red shrink-0 mt-0.5" aria-hidden="true" />
        <div className="min-w-0">
          <p className="text-sm font-semibold text-text-primary">{title}</p>
          <p className="text-xs text-text-secondary mt-0.5 break-words">{message}</p>
        </div>
      </div>
      <button
        type="button"
        onClick={onRetry}
        className="inline-flex items-center justify-center gap-2 rounded-md border border-border-strong bg-surface-elevated px-3.5 py-2 text-xs font-medium text-text-primary hover:bg-surface-hover transition-colors whitespace-nowrap shrink-0 min-h-[40px]"
      >
        <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
        Retry
      </button>
    </div>
  );
};

export const EmptyPanelState: React.FC<{
  title: string;
  description: string;
  actionLabel?: string;
  onAction?: () => void;
}> = ({ title, description, actionLabel, onAction }) => {
  return (
    <div className="flex flex-col items-center justify-center text-center py-10 px-4 rounded-lg border border-dashed border-border-subtle bg-surface/40">
      <p className="text-sm font-semibold text-text-primary">{title}</p>
      <p className="text-xs text-text-muted mt-1 max-w-md">{description}</p>
      {actionLabel && onAction && (
        <button
          type="button"
          onClick={onAction}
          className="mt-4 inline-flex items-center justify-center rounded-md bg-accent-primary px-4 py-2 text-xs font-medium text-text-primary hover:bg-accent-primary-hover transition-colors whitespace-nowrap min-h-[40px]"
        >
          {actionLabel}
        </button>
      )}
    </div>
  );
};
