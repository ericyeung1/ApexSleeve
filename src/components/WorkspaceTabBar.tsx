import React from 'react';
import { getHealthDotClass, type BotHealthLevel } from '../utils/botHealth';

export type UnifiedStrategyTabId = 'monitor' | 'setup' | 'activity' | 'lab';

export interface WorkspaceTabItem<T extends string = UnifiedStrategyTabId> {
  id: T;
  label: string;
  mobileLabel?: string;
  Icon: React.ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
  testId?: string;
  badgeText?: string;
  dotLevel?: BotHealthLevel;
  showUnsavedDot?: boolean;
}

interface WorkspaceTabBarProps<T extends string = UnifiedStrategyTabId> {
  ariaLabel: string;
  tabs: ReadonlyArray<WorkspaceTabItem<T>>;
  activeTab: T;
  onSelect: (tab: T) => void;
}

export function WorkspaceTabBar<T extends string = UnifiedStrategyTabId>({
  ariaLabel,
  tabs,
  activeTab,
  onSelect,
}: WorkspaceTabBarProps<T>) {
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className="grid grid-cols-4 sm:flex sm:flex-nowrap items-center gap-1 sm:gap-1.5 rounded-lg border border-border-subtle bg-surface-elevated p-1 sm:p-1.5"
    >
      {tabs.map((tab) => {
        const active = activeTab === tab.id;
        const { Icon } = tab;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={active}
            data-testid={tab.testId}
            onClick={() => onSelect(tab.id)}
            className={`inline-flex flex-col sm:flex-row items-center justify-center gap-1 sm:gap-1.5 rounded-md px-1.5 sm:px-3.5 py-2 text-[11px] sm:text-xs font-semibold transition-colors min-h-[48px] sm:min-h-[38px] min-w-0 sm:whitespace-nowrap sm:shrink-0 ${
              active
                ? 'bg-accent-primary text-text-primary'
                : 'text-text-secondary hover:text-text-primary hover:bg-surface-hover'
            }`}
          >
            <div className="relative flex items-center justify-center shrink-0">
              <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden={true} />
              {tab.dotLevel && tab.dotLevel !== 'IDLE' && (
                <span
                  className={`sm:hidden absolute -top-1 -right-1.5 h-1.5 w-1.5 rounded-full ${
                    active && tab.dotLevel === 'HEALTHY'
                      ? 'bg-white'
                      : getHealthDotClass(tab.dotLevel)
                  }`}
                  aria-hidden="true"
                />
              )}
              {tab.showUnsavedDot && (
                <span
                  title="Unsaved changes"
                  aria-label="Unsaved changes"
                  className="sm:hidden absolute -top-1 -right-1.5 h-1.5 w-1.5 rounded-full bg-semantic-amber"
                />
              )}
            </div>
            {tab.mobileLabel ? (
              <>
                <span className="sm:hidden truncate max-w-full leading-none">{tab.mobileLabel}</span>
                <span className="hidden sm:inline">{tab.label}</span>
              </>
            ) : (
              <span className="truncate max-w-full leading-none sm:leading-normal">{tab.label}</span>
            )}
            {tab.dotLevel && tab.dotLevel !== 'IDLE' && (
              <span
                className={`hidden sm:inline-block h-1.5 w-1.5 rounded-full shrink-0 ${
                  active && tab.dotLevel === 'HEALTHY'
                    ? 'bg-white'
                    : getHealthDotClass(tab.dotLevel)
                }`}
                aria-hidden="true"
              />
            )}
            {tab.showUnsavedDot && (
              <span
                title="Unsaved changes"
                aria-label="Unsaved changes"
                className="hidden sm:inline-block h-1.5 w-1.5 rounded-full bg-semantic-amber shrink-0"
              />
            )}
            {tab.badgeText && (
              <span
                className={`hidden sm:inline-block rounded px-1.5 py-0.5 font-mono text-[10px] tabular-nums shrink-0 ${
                  active ? 'bg-black/20 text-white' : 'bg-surface text-text-muted'
                }`}
              >
                {tab.badgeText}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
