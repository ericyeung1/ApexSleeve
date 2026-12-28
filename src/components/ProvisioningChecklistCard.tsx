import React from 'react';
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react';
import type {
  AccountProvisionResult,
  AccountProvisionStatus,
} from '../../shared/schemas/trading';
import { getModeBadgeClass } from '../utils/modeStyles';

interface ProvisioningChecklistCardProps {
  result: AccountProvisionResult;
  onDismiss?: () => void;
}

function statusMeta(status: AccountProvisionStatus): {
  badgeClass: string;
  icon: React.ReactNode;
} {
  switch (status) {
    case 'OK':
      return {
        badgeClass: 'border-semantic-green/40 bg-semantic-green-muted/40 text-semantic-green',
        icon: <CheckCircle2 className="h-3.5 w-3.5 text-semantic-green shrink-0" aria-hidden="true" />,
      };
    case 'WARN':
      return {
        badgeClass: 'border-semantic-amber/40 bg-semantic-amber-muted/40 text-semantic-amber',
        icon: <AlertTriangle className="h-3.5 w-3.5 text-semantic-amber shrink-0" aria-hidden="true" />,
      };
    case 'ERROR':
      return {
        badgeClass: 'border-semantic-red/40 bg-semantic-red-muted/40 text-semantic-red',
        icon: <XCircle className="h-3.5 w-3.5 text-semantic-red shrink-0" aria-hidden="true" />,
      };
    case 'SKIPPED':
    default:
      return {
        badgeClass: 'border-border-strong bg-surface-elevated text-text-muted',
        icon: <Info className="h-3.5 w-3.5 text-text-muted shrink-0" aria-hidden="true" />,
      };
  }
}

export const ProvisioningChecklistCard: React.FC<ProvisioningChecklistCardProps> = ({
  result,
  onDismiss,
}) => {
  const hasErrors = result.steps.some((s) => s.status === 'ERROR');
  const hasWarnings = result.steps.some((s) => s.status === 'WARN');

  const borderClass = hasErrors
    ? 'border-semantic-red/40'
    : hasWarnings
      ? 'border-semantic-amber/40'
      : 'border-semantic-green/40';

  return (
    <div
      role="status"
      data-testid="provisioning-checklist-card"
      className={`rounded-lg border ${borderClass} bg-surface p-3.5 space-y-2.5`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="text-xs font-semibold text-text-primary">
            Bybit UTA Provisioning Checklist
          </span>
          <span
            className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${getModeBadgeClass(result.mode)}`}
          >
            {result.mode}
          </span>
          <span className="font-mono text-[11px] text-text-muted truncate">
            {result.strategyName}
          </span>
        </div>
        {onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss provisioning checklist"
            className="rounded p-1 text-text-muted hover:bg-surface-hover hover:text-text-primary shrink-0"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
      </div>

      <ul className="space-y-1.5">
        {result.steps.map((item, idx) => {
          const meta = statusMeta(item.status);
          return (
            <li
              key={`${item.step}-${idx}`}
              className="flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 rounded-md border border-border-subtle bg-surface-elevated px-2.5 py-2 text-xs"
            >
              <div className="flex items-start sm:items-center gap-2 min-w-0">
                <div className="mt-0.5 sm:mt-0">{meta.icon}</div>
                <span className="font-medium text-text-primary whitespace-nowrap">
                  {item.step}
                </span>
                <span className="text-text-secondary break-words">{item.detail}</span>
              </div>
              <span
                className={`self-start sm:self-center rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold shrink-0 ${meta.badgeClass}`}
              >
                {item.status}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
};
