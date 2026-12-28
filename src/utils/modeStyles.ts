import type { TradingMode } from '../../shared/schemas/trading';

export function getModeBadgeClass(mode: TradingMode): string {
  switch (mode) {
    case 'MAINNET':
      return 'bg-semantic-red-muted text-semantic-red border-semantic-red/40';
    case 'TESTNET':
      return 'bg-semantic-amber-muted text-semantic-amber border-semantic-amber/40';
    case 'DEMO':
      return 'bg-cyan-500/15 text-cyan-400 border-cyan-400/40';
    case 'PAPER':
    default:
      return 'bg-accent-primary/15 text-accent-primary border-accent-primary/40';
  }
}

export function getModeTextClass(mode: TradingMode): string {
  switch (mode) {
    case 'MAINNET':
      return 'text-semantic-red';
    case 'TESTNET':
      return 'text-semantic-amber';
    case 'DEMO':
      return 'text-cyan-400';
    case 'PAPER':
    default:
      return 'text-accent-primary';
  }
}

export function getModeActiveButtonClass(mode: TradingMode): string {
  switch (mode) {
    case 'MAINNET':
      return 'border-semantic-red bg-semantic-red-muted text-semantic-red';
    case 'TESTNET':
      return 'border-semantic-amber bg-semantic-amber-muted text-semantic-amber';
    case 'DEMO':
      return 'border-cyan-400 bg-cyan-500/15 text-cyan-400';
    case 'PAPER':
    default:
      return 'border-accent-primary bg-accent-primary/20 text-accent-primary';
  }
}
