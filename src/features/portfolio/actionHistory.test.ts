import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabase } from '../../db/database';
import { AccountRepository } from '../accounts/accountRepository';
import { UtaPortfolioRepository } from '../uta-portfolio/utaPortfolioRepo';
import { PortfolioRepository } from './portfolioRepository';

test('Single-strategy action history: records scans, entries, skips, filters, and stats', () => {
  const db = openDatabase(':memory:');
  try {
    const repo = new PortfolioRepository(db, 'acc-1', 'Primary Desk');

    const scanRecord = repo.recordStrategyAction({
      strategyId: 'idls_v2',
      strategyName: 'IDLS V2',
      timeframe: '1d',
      category: 'SCAN',
      actionType: 'UNIVERSE_SCAN',
      outcome: 'SCANNED',
      summary: 'Scanned 4 coins; 2 passed liquidity & return filters.',
      scannedCount: 4,
      passedCount: 2,
      symbolsScanned: ['SOLUSDT', 'DOGEUSDT', 'AVAXUSDT', 'PEPEUSDT'],
      scannedCoins: [
        {
          symbol: 'SOLUSDT',
          rank: 1,
          price: 182.5,
          ret24hPct: -8.4,
          turnover24hUsdt: 420_000_000,
          spreadBps: 1.5,
          funding24hPct: 0.03,
          decision: 'SELECTED',
          reason: 'Top loser passing EMA & funding filters',
        },
        {
          symbol: 'DOGEUSDT',
          rank: 2,
          price: 0.24,
          ret24hPct: -6.1,
          turnover24hUsdt: 310_000_000,
          spreadBps: 2.1,
          funding24hPct: 0.02,
          decision: 'SELECTED',
          reason: 'Passed all filters',
        },
        {
          symbol: 'AVAXUSDT',
          rank: 3,
          price: 29.1,
          ret24hPct: 1.4,
          turnover24hUsdt: 95_000_000,
          spreadBps: 3.0,
          funding24hPct: 0.01,
          decision: 'SKIPPED',
          reason: '24h return positive',
        },
        {
          symbol: 'PEPEUSDT',
          rank: 4,
          price: 0.000012,
          ret24hPct: -9.2,
          turnover24hUsdt: 4_000_000,
          spreadBps: 18.0,
          funding24hPct: -0.4,
          decision: 'REJECTED',
          reason: 'Spread > 10bps and funding < -0.25%/d',
        },
      ],
      details: { btc24hPct: 1.8, openSlots: 8 },
    });

    assert.equal(scanRecord.accountId, 'acc-1');
    assert.equal(scanRecord.scannedCount, 4);
    assert.equal(scanRecord.scannedCoins.length, 4);

    repo.recordStrategyAction({
      strategyId: 'idls_v2',
      strategyName: 'IDLS V2',
      timeframe: '1d',
      category: 'ENTRY',
      actionType: 'OPEN_SHORT',
      outcome: 'EXECUTED',
      symbol: 'SOLUSDT',
      side: 'SHORT',
      summary: 'Opened SHORT SOLUSDT at $182.50',
      details: { qty: 12.5, stopLoss: 219.0 },
    });

    repo.recordStrategyAction({
      strategyId: 'idls_v2',
      strategyName: 'IDLS V2',
      timeframe: '1d',
      category: 'SKIPPED',
      actionType: 'ENTRY_SKIPPED',
      outcome: 'SKIPPED',
      symbol: 'PEPEUSDT',
      summary: 'Skipped PEPEUSDT due to negative funding floor',
    });

    // Query all
    const all = repo.getStrategyActions({});
    assert.equal(all.total, 3);
    assert.equal(all.actions.length, 3);

    // Filter by category
    const entriesOnly = repo.getStrategyActions({ category: 'ENTRY' });
    assert.equal(entriesOnly.total, 1);
    assert.equal(entriesOnly.actions[0].symbol, 'SOLUSDT');

    // Filter by symbol (should match both direct symbol and symbolsScanned JSON)
    const dogeMatches = repo.getStrategyActions({ symbol: 'DOGEUSDT' });
    assert.equal(dogeMatches.total, 1);
    assert.equal(dogeMatches.actions[0].category, 'SCAN');

    // Filter by search
    const fundingSearch = repo.getStrategyActions({ search: 'funding floor' });
    assert.equal(fundingSearch.total, 1);
    assert.equal(fundingSearch.actions[0].symbol, 'PEPEUSDT');

    // Search with SQL LIKE wildcards (% or _) must match literally rather than returning all rows
    const percentWildcard = repo.getStrategyActions({ search: '100%' });
    assert.equal(percentWildcard.total, 0);
    const underscoreWildcard = repo.getStrategyActions({ search: '____' });
    assert.equal(underscoreWildcard.total, 0);

    // Stats check
    const stats = repo.getStrategyActionStats();
    assert.equal(stats.totalEvents, 3);
    assert.equal(stats.scansCount, 1);
    assert.equal(stats.entriesCount, 1);
    assert.equal(stats.skippedCount, 1);
    assert.equal(stats.uniqueCoinsScanned, 4);

    // Account isolation & cascade delete
    const otherRepo = new PortfolioRepository(db, 'acc-2', 'Secondary Desk');
    otherRepo.recordStrategyAction({
      strategyName: 'Preset B',
      category: 'CONFIG',
      actionType: 'BOT_PAUSED',
      outcome: 'EXECUTED',
      summary: 'Paused secondary desk',
    });
    assert.equal(repo.getStrategyActions({}).total, 3);
    assert.equal(otherRepo.getStrategyActions({}).total, 1);

    const accountRepo = new AccountRepository(db);
    accountRepo.deleteAccountCascade('acc-1');
    assert.equal(repo.getStrategyActions({}).total, 0);
    assert.equal(otherRepo.getStrategyActions({}).total, 1);
  } finally {
    db.close();
  }
});

test('UTA 7-Engine action history: strictly isolated in uta_portfolio_actions table', () => {
  const db = openDatabase(':memory:');
  try {
    const singleRepo = new PortfolioRepository(db, 'default', 'Default Desk');
    const utaRepo = new UtaPortfolioRepository(db);

    utaRepo.recordAction({
      mode: 'PAPER',
      sleeveId: 'TREND_L',
      timeframe: '4H',
      category: 'SCAN',
      actionType: '4H_SLEEVE_SCAN',
      outcome: 'SCANNED',
      summary: 'Scanned 5 top-liquidity coins for TREND_L',
      scannedCount: 3,
      passedCount: 1,
      symbolsScanned: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'],
      scannedCoins: [
        {
          symbol: 'SOLUSDT',
          sleeveId: 'TREND_L',
          rank: 1,
          price: 185,
          turnoverUsdt: 400_000_000,
          metricLabel: 'DH34 break',
          decision: 'ENTER_LONG',
          reason: 'BTC > EMA100 rising & prem_avg6 <= 0',
        },
        {
          symbol: 'ETHUSDT',
          sleeveId: 'TREND_L',
          rank: 2,
          price: 3420,
          turnoverUsdt: 900_000_000,
          decision: 'HOLD',
          reason: 'Below Donchian high',
        },
        {
          symbol: 'BTCUSDT',
          sleeveId: 'TREND_L',
          rank: 3,
          price: 96000,
          turnoverUsdt: 2_500_000_000,
          decision: 'HOLD',
          reason: 'No breakout',
        },
      ],
    });

    utaRepo.recordAction({
      mode: 'PAPER',
      sleeveId: 'SPOT_BTC',
      timeframe: '1D',
      category: 'REBALANCE',
      actionType: 'SPOT_BTC_REBALANCE',
      outcome: 'EXECUTED',
      symbol: 'BTCUSDT',
      side: 'LONG',
      summary: 'Rebalanced Spot BTC collateral to 0.55x target weight',
    });

    // Strict isolation: Single-strategy table has 0 rows
    assert.equal(singleRepo.getStrategyActions({}).total, 0);

    // Query UTA history
    const allUta = utaRepo.listActions({});
    assert.equal(allUta.total, 2);

    const trendOnly = utaRepo.listActions({ sleeveId: 'TREND_L' });
    assert.equal(trendOnly.total, 1);
    assert.equal(trendOnly.actions[0].scannedCoins.length, 3);

    const rebalOnly = utaRepo.listActions({ category: 'REBALANCE' });
    assert.equal(rebalOnly.total, 1);
    assert.equal(rebalOnly.actions[0].sleeveId, 'SPOT_BTC');

    const stats = utaRepo.getActionStats();
    assert.equal(stats.totalEvents, 2);
    assert.equal(stats.scansCount, 1);
    assert.equal(stats.rebalancesCount, 1);
    assert.equal(stats.uniqueCoinsScanned, 3);
  } finally {
    db.close();
  }
});
