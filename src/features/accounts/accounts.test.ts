import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type {
  AccountSummary,
  EquitySnapshot,
  FillRecord,
  NetSymbolExposure,
  Position,
  TradeRecord,
} from '../../../shared/schemas/trading';
import { openDatabase } from '../../db/database';
import {
  computeAccountEquityShares,
  computeConsolidatedDailyReturns,
  computeConsolidatedKpis,
  computeConsolidatedMonthlyReturns,
  mergeEquityHistories,
  mergeExecutionStats,
  mergeNetSymbolExposures,
} from './accountAggregation';
import {
  buildDailyCalendarMonth,
  computeReturnIntensity,
  listAvailableMonths,
  shiftCalendarMonth,
} from '../../utils/returnCalendar';
import { AccountRepository } from './accountRepository';
import {
  decryptCredentials,
  deriveEncryptionKey,
  encryptCredentials,
  maskApiKey,
  resolveAccountCredentials,
} from './credentialCrypto';

describe('credentialCrypto', () => {
  it('derives a 32-byte key from hex or arbitrary passphrase', () => {
    const hexKey = deriveEncryptionKey('a'.repeat(64));
    assert.equal(hexKey.length, 32);

    const phraseKey = deriveEncryptionKey('my-server-passphrase');
    assert.equal(phraseKey.length, 32);
    assert.notDeepEqual(hexKey, phraseKey);
  });

  it('encrypts and decrypts Bybit credentials with AES-256-GCM and rejects tampering', () => {
    const key = deriveEncryptionKey('test-encryption-secret');
    const envelope = encryptCredentials(
      { apiKey: 'BYBIT_KEY_1234567890', apiSecret: 'BYBIT_SECRET_ABCDEF987654' },
      key
    );

    assert.equal(envelope.includes('BYBIT_KEY_1234567890'), false);
    assert.equal(envelope.includes('BYBIT_SECRET_ABCDEF987654'), false);

    const roundtrip = decryptCredentials(envelope, key);
    assert.equal(roundtrip.apiKey, 'BYBIT_KEY_1234567890');
    assert.equal(roundtrip.apiSecret, 'BYBIT_SECRET_ABCDEF987654');

    // Tamper ciphertext byte -> GCM auth tag must fail
    const parts = envelope.split(':');
    const tamperedCipher = `${parts[2].slice(0, -2)}${parts[2].endsWith('00') ? 'ff' : '00'}`;
    assert.throws(() => decryptCredentials(`${parts[0]}:${parts[1]}:${tamperedCipher}`, key));

    // Wrong key must also fail
    const wrongKey = deriveEncryptionKey('different-secret');
    assert.throws(() => decryptCredentials(envelope, wrongKey));
  });

  it('masks API keys without exposing full credentials', () => {
    assert.equal(maskApiKey(''), '');
    assert.equal(maskApiKey('abc123'), 'ab••••');
    assert.equal(maskApiKey('12345678'), '123••••78');
    assert.equal(maskApiKey('BYBIT_KEY_9876543210'), 'BYBI••••3210');
  });

  it('resolves STORED, ENV, and NONE credential sources cleanly', () => {
    const key = deriveEncryptionKey('resolve-test-key');
    const encrypted = encryptCredentials(
      { apiKey: 'STORED_KEY_999999', apiSecret: 'STORED_SEC_888888' },
      key
    );

    const stored = resolveAccountCredentials({
      credentialSource: 'STORED',
      envPrefix: '',
      encryptedCredentials: encrypted,
      encryptionKey: key,
    });
    assert.equal(stored.hasCredentials, true);
    assert.equal(stored.apiKey, 'STORED_KEY_999999');
    assert.equal(stored.apiKeyMasked, 'STOR••••9999');

    const envResolved = resolveAccountCredentials({
      credentialSource: 'ENV',
      envPrefix: 'BYBIT_SUB1',
      encryptedCredentials: null,
      encryptionKey: key,
      envSource: {
        BYBIT_SUB1_API_KEY: 'ENV_KEY_ALPHA_1234',
        BYBIT_SUB1_API_SECRET: 'ENV_SECRET_ALPHA',
      },
    });
    assert.equal(envResolved.hasCredentials, true);
    assert.equal(envResolved.apiKey, 'ENV_KEY_ALPHA_1234');
    assert.equal(envResolved.apiKeyMasked, 'ENV_••••1234');

    const none = resolveAccountCredentials({
      credentialSource: 'NONE',
      envPrefix: 'BYBIT_SUB1',
      encryptedCredentials: encrypted,
      encryptionKey: key,
    });
    assert.equal(none.hasCredentials, false);
    assert.equal(none.apiKeyMasked, '');
  });
});

describe('accountAggregation', () => {
  it('computes equity shares summing to 100%', () => {
    const withShares = computeAccountEquityShares([
      { id: 'a', totalEquity: 25_000 },
      { id: 'b', totalEquity: 15_000 },
    ]);
    assert.equal(withShares[0].equitySharePct, 62.5);
    assert.equal(withShares[1].equitySharePct, 37.5);
  });

  it('merges multi-account equity curves with forward-fill and computes peak-to-trough drawdown', () => {
    const t0 = 1_700_000_040_000;
    const t1 = t0 + 60_000;
    const t2 = t0 + 120_000;

    const seriesA: EquitySnapshot[] = [
      { timestamp: t0, totalEquity: 25_000, unrealizedPnl: 0, realizedPnl: 0, grossLeverage: 1.0, drawdownPct: 0 },
      { timestamp: t2, totalEquity: 24_000, unrealizedPnl: -1_000, realizedPnl: 0, grossLeverage: 1.5, drawdownPct: 4 },
    ];
    const seriesB: EquitySnapshot[] = [
      { timestamp: t0, totalEquity: 15_000, unrealizedPnl: 0, realizedPnl: 0, grossLeverage: 0.5, drawdownPct: 0 },
      { timestamp: t1, totalEquity: 16_000, unrealizedPnl: 500, realizedPnl: 500, grossLeverage: 1.0, drawdownPct: 0 },
    ];

    const merged = mergeEquityHistories([seriesA, seriesB], 100);
    assert.equal(merged.length, 3);
    assert.equal(merged[0].totalEquity, 40_000);
    assert.equal(merged[1].totalEquity, 41_000);
    assert.equal(merged[2].totalEquity, 40_000);
    assert.equal(merged[2].drawdownPct, 2.44);
  });

  it('computes consolidated KPIs, monthly returns, execution stats, and net exposures', () => {
    const summaries: AccountSummary[] = [
      {
        id: 'default',
        name: 'Primary Desk',
        label: '',
        bybitUid: '',
        mode: 'PAPER',
        credentialSource: 'NONE',
        envPrefix: '',
        apiKeyMasked: '',
        hasCredentials: false,
        recvWindow: 5000,
        initialPaperEquity: 25_000,
        isDefault: true,
        preset: '8Sleeve_Dual',
        riskProfile: 'BALANCED',
        orderMode: 'POST_ONLY_LIMIT',
        botPaused: false,
        dailyDrawdownTripped: false,
        totalEquity: 26_000,
        startingEquity: 25_000,
        dailyPnl: 400,
        dailyPnlPct: 1.56,
        unrealizedPnl: 150,
        realizedPnl: 850,
        cumulativeFundingUsdt: -12,
        activeGrossLeverage: 1.2,
        openPositionCount: 1,
        enabledSleeveCount: 8,
        totalSleeveCount: 8,
        totalTrades: 2,
        winRatePct: 50,
        profitFactor: 2.1,
        equitySharePct: 63.4,
        privateWsConnected: false,
        privateWsAuthenticated: false,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'sub-1',
        name: 'Keltner Sub',
        label: '',
        bybitUid: '',
        mode: 'PAPER',
        credentialSource: 'NONE',
        envPrefix: '',
        apiKeyMasked: '',
        hasCredentials: false,
        recvWindow: 5000,
        initialPaperEquity: 15_000,
        isDefault: false,
        preset: '4Coin_Keltner',
        riskProfile: 'AGGRESSIVE',
        orderMode: 'POST_ONLY_CHASE',
        botPaused: false,
        dailyDrawdownTripped: false,
        totalEquity: 15_000,
        startingEquity: 15_000,
        dailyPnl: -100,
        dailyPnlPct: -0.66,
        unrealizedPnl: -50,
        realizedPnl: 50,
        cumulativeFundingUsdt: 4,
        activeGrossLeverage: 0.8,
        openPositionCount: 1,
        enabledSleeveCount: 4,
        totalSleeveCount: 4,
        totalTrades: 1,
        winRatePct: 100,
        profitFactor: 9.99,
        equitySharePct: 36.6,
        privateWsConnected: false,
        privateWsAuthenticated: false,
        createdAt: 2,
        updatedAt: 2,
      },
    ];

    const positions: Position[] = [
      {
        id: 'p1',
        accountId: 'default',
        accountName: 'Primary Desk',
        sleeveId: 'BTCUSDT_KELTNER',
        symbol: 'BTCUSDT',
        engine: 'KELTNER_BREAKOUT',
        side: 'LONG',
        qty: 0.2,
        entryPrice: 90_000,
        markPrice: 90_750,
        stopLoss: 87_000,
        takeProfit: 99_000,
        trailingStopPrice: null,
        leverage: 3,
        notionalUsdt: 18_000,
        marginUsdt: 6_000,
        unrealizedPnl: 150,
        unrealizedPnlPct: 2.5,
        slDistancePct: 3.33,
        exchangeOrderId: 'ex-1',
        openedAt: 1000,
      },
      {
        id: 'p2',
        accountId: 'sub-1',
        accountName: 'Keltner Sub',
        sleeveId: 'ETHUSDT_KELTNER',
        symbol: 'ETHUSDT',
        engine: 'KELTNER_BREAKOUT',
        side: 'SHORT',
        qty: 4,
        entryPrice: 3_000,
        markPrice: 3_012.5,
        stopLoss: 3_150,
        takeProfit: 2_550,
        trailingStopPrice: null,
        leverage: 3,
        notionalUsdt: 12_000,
        marginUsdt: 4_000,
        unrealizedPnl: -50,
        unrealizedPnlPct: -1.25,
        slDistancePct: 5.0,
        exchangeOrderId: 'ex-2',
        openedAt: 1000,
      },
    ];

    const trades: TradeRecord[] = [
      {
        id: 't1',
        accountId: 'default',
        sleeveId: 'BTCUSDT_KELTNER',
        symbol: 'BTCUSDT',
        engine: 'KELTNER_BREAKOUT',
        side: 'LONG',
        qty: 0.1,
        entryPrice: 80_000,
        exitPrice: 85_000,
        stopLoss: 77_000,
        takeProfit: 89_000,
        grossPnl: 500,
        fees: 10,
        netPnl: 490,
        rMultiple: 1.5,
        exitReason: 'TAKE_PROFIT',
        orderType: 'POST_ONLY_LIMIT',
        openedAt: Date.UTC(2025, 0, 5),
        closedAt: Date.UTC(2025, 0, 10),
      },
      {
        id: 't2',
        accountId: 'sub-1',
        sleeveId: 'ETHUSDT_KELTNER',
        symbol: 'ETHUSDT',
        engine: 'KELTNER_BREAKOUT',
        side: 'SHORT',
        qty: 2,
        entryPrice: 3_000,
        exitPrice: 3_100,
        stopLoss: 3_100,
        takeProfit: 2_700,
        grossPnl: -200,
        fees: 5,
        netPnl: -205,
        rMultiple: -0.8,
        exitReason: 'STOP_LOSS',
        orderType: 'POST_ONLY_CHASE',
        openedAt: Date.UTC(2025, 0, 12),
        closedAt: Date.UTC(2025, 0, 15),
      },
    ];

    const kpis = computeConsolidatedKpis({
      summaries,
      allPositions: positions,
      allTrades: trades,
      mergedHistory: [
        { timestamp: 1, totalEquity: 42_000, unrealizedPnl: 0, realizedPnl: 0, grossLeverage: 1, drawdownPct: 0 },
        { timestamp: 2, totalEquity: 41_000, unrealizedPnl: 100, realizedPnl: 285, grossLeverage: 0.73, drawdownPct: 2.38 },
      ],
      nextCandleCloseMs: 999999,
    });

    assert.equal(kpis.totalEquity, 41_000);
    assert.equal(kpis.startingEquity, 40_000);
    assert.equal(kpis.dailyPnl, 300);
    assert.equal(kpis.unrealizedPnl, 100);
    assert.equal(kpis.cumulativeFundingUsdt, -8);
    assert.equal(kpis.activeGrossLeverage, Number((30_000 / 41_000).toFixed(2)));
    assert.equal(kpis.winRatePct, 50);
    assert.equal(kpis.maxDrawdownPct, 2.38);

    const monthly = computeConsolidatedMonthlyReturns(trades, 40_000);
    assert.equal(monthly.length, 1);
    assert.equal(monthly[0].netPnl, 285);
    assert.equal(monthly[0].tradeCount, 2);

    const daily = computeConsolidatedDailyReturns(trades, 40_000);
    assert.equal(daily.length, 2);
    assert.equal(daily[0].date, '2025-01-10');
    assert.equal(daily[0].day, 10);
    assert.equal(daily[0].netPnl, 490);
    assert.equal(daily[1].date, '2025-01-15');
    assert.equal(daily[1].day, 15);
    assert.equal(daily[1].netPnl, -205);

    const cal = buildDailyCalendarMonth(2025, 1, daily);
    assert.equal(cal.totalTrades, 2);
    assert.equal(cal.winDays, 1);
    assert.equal(cal.lossDays, 1);
    assert.equal(cal.totalNetPnl, 285);
    assert.equal(cal.cells.length % 7, 0);
    const jan10 = cal.cells.find((c) => c.date === '2025-01-10');
    const jan15 = cal.cells.find((c) => c.date === '2025-01-15');
    assert.equal(jan10?.intensity, 3);
    assert.equal(jan15?.intensity, 2);
    assert.deepEqual(shiftCalendarMonth(2025, 1, -1), { year: 2024, month: 12 });
    assert.deepEqual(shiftCalendarMonth(2025, 12, 1), { year: 2026, month: 1 });
    assert.equal(computeReturnIntensity(0.2, 1.0), 1);
    assert.equal(listAvailableMonths(daily, monthly)[0].month, 1);

    const fills: FillRecord[] = [
      {
        id: 'f1',
        accountId: 'default',
        orderId: 'o1',
        sleeveId: 'BTCUSDT_KELTNER',
        symbol: 'BTCUSDT',
        side: 'LONG',
        qty: 0.1,
        fillPrice: 90_000,
        benchmarkPrice: 90_000,
        slippageBps: 0,
        slippageUsdt: 0,
        feeUsdt: 1.8,
        isMaker: true,
        algoType: 'POST_ONLY_LIMIT',
        chaseAttempts: 0,
        filledAt: 1000,
      },
    ];
    const execStats = mergeExecutionStats(fills, 2);
    assert.equal(execStats.totalFills, 1);
    assert.equal(execStats.makerFillRatePct, 100);
    assert.equal(execStats.activeAlgoOrders, 2);

    const expA: NetSymbolExposure[] = [
      {
        symbol: 'BTCUSDT',
        virtualLongQty: 0.2,
        virtualShortQty: 0,
        virtualNetQty: 0.2,
        virtualNetSide: 'LONG',
        exchangeSide: 'LONG',
        exchangeQty: 0.2,
        exchangeAvgPrice: 90_000,
        exchangeStopCount: 1,
        driftQty: 0,
        status: 'SYNCED',
        activeSleeves: [
          {
            sleeveId: 'BTCUSDT_KELTNER',
            engine: 'KELTNER_BREAKOUT',
            side: 'LONG',
            qty: 0.2,
            stopLoss: 87_000,
            takeProfit: 99_000,
            trailingStopPrice: null,
          },
        ],
      },
    ];
    const expB: NetSymbolExposure[] = [
      {
        symbol: 'BTCUSDT',
        virtualLongQty: 0,
        virtualShortQty: 0.05,
        virtualNetQty: 0.05,
        virtualNetSide: 'SHORT',
        exchangeSide: 'SHORT',
        exchangeQty: 0.05,
        exchangeAvgPrice: 90_000,
        exchangeStopCount: 1,
        driftQty: 0,
        status: 'SYNCED',
        activeSleeves: [
          {
            sleeveId: 'BTCUSDT_KELTNER',
            engine: 'KELTNER_BREAKOUT',
            side: 'SHORT',
            qty: 0.05,
            stopLoss: 93_000,
            takeProfit: 84_000,
            trailingStopPrice: null,
          },
        ],
      },
    ];
    const mergedExp = mergeNetSymbolExposures([expA, expB]);
    const btcExp = mergedExp.find((e) => e.symbol === 'BTCUSDT')!;
    assert.equal(btcExp.virtualLongQty, 0.2);
    assert.equal(btcExp.virtualShortQty, 0.05);
    assert.equal(btcExp.virtualNetSide, 'LONG');
    assert.equal(btcExp.virtualNetQty, 0.15);
    assert.equal(btcExp.exchangeStopCount, 2);
    assert.equal(btcExp.status, 'SYNCED');
  });
});

describe('SQLite v4 schema and AccountRepository', () => {
  it('supports server secrets, multi-account sleeves with identical IDs, and isolated cascade deletes', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apexsleeve-multi-acct-'));
    const dbPath = path.join(tmpDir, 'test.db');

    try {
      const db = openDatabase(dbPath);
      const repo = new AccountRepository(db);

      // Server encryption secret creation + idempotent reload
      const secret1 = repo.getOrCreateServerSecretHex('account_encryption_key');
      const secret2 = repo.getOrCreateServerSecretHex('account_encryption_key');
      assert.equal(secret1.length, 64);
      assert.equal(secret1, secret2);

      // Insert two accounts
      const now = Date.now();
      repo.insertAccount({
        id: 'default',
        name: 'Primary Desk',
        label: '',
        bybitUid: '',
        mode: 'PAPER',
        credentialSource: 'NONE',
        envPrefix: '',
        encryptedCredentials: null,
        apiKeyMasked: '',
        recvWindow: 5000,
        initialPaperEquity: 25_000,
        isDefault: true,
        createdAt: now,
        updatedAt: now,
      });
      repo.insertAccount({
        id: 'sub-alpha',
        name: 'Sub Alpha',
        label: 'Keltner',
        bybitUid: '12345',
        mode: 'PAPER',
        credentialSource: 'NONE',
        envPrefix: '',
        encryptedCredentials: null,
        apiKeyMasked: '',
        recvWindow: 5000,
        initialPaperEquity: 15_000,
        isDefault: false,
        createdAt: now + 1,
        updatedAt: now + 1,
      });

      // Both accounts can own the same sleeve ID independently via composite PK (account_id, id)
      db.prepare(`
        INSERT INTO sleeves (account_id, id, symbol, engine, timeframe, enabled, allocated_equity, realized_pnl, raw_signal)
        VALUES ('default', 'BTCUSDT_KELTNER', 'BTCUSDT', 'KELTNER_BREAKOUT', '4H', 1, 3125, 0, 0)
      `).run();
      db.prepare(`
        INSERT INTO sleeves (account_id, id, symbol, engine, timeframe, enabled, allocated_equity, realized_pnl, raw_signal)
        VALUES ('sub-alpha', 'BTCUSDT_KELTNER', 'BTCUSDT', 'KELTNER_BREAKOUT', '4H', 1, 3750, 0, 0)
      `).run();

      assert.equal(repo.getAccountCount(), 2);

      // Update stored encrypted credentials and verify roundtrip
      const key = deriveEncryptionKey(secret1);
      const enc = encryptCredentials({ apiKey: 'DEMO_KEY_9999', apiSecret: 'DEMO_SEC_9999' }, key);
      const existingSub = repo.getAccountById('sub-alpha')!;
      repo.updateAccount({
        ...existingSub,
        credentialSource: 'STORED',
        encryptedCredentials: enc,
        apiKeyMasked: maskApiKey('DEMO_KEY_9999'),
        updatedAt: now + 5,
      });
      const reloadedSub = repo.getAccountById('sub-alpha')!;
      assert.equal(reloadedSub.apiKeyMasked, 'DEMO••••9999');
      assert.equal(reloadedSub.encryptedCredentials, enc);

      // Seed auxiliary account-scoped rows that must be cleaned on cascade delete
      db.prepare(`
        INSERT INTO notifications (id, account_id, source, severity, title, message, read_at, created_at)
        VALUES ('notif-sub', 'sub-alpha', 'SYSTEM', 'INFO', 'Test', 'Sub notif', NULL, ?)
      `).run(now);
      db.prepare(`
        INSERT INTO trade_journals (trade_source, trade_id, account_id, rating, tags_json, notes, reviewed_at, updated_at)
        VALUES ('ACCOUNT', 't-sub-1', 'sub-alpha', 4, '[]', 'Sub note', ?, ?),
               ('UTA', 't-uta-1', 'UTA_PORTFOLIO', 5, '[]', 'UTA note', ?, ?)
      `).run(now, now, now, now);
      db.prepare(`
        INSERT INTO ai_desk_schedules (account_id, enabled, cadence, utc_hour, include_uta, auto_dispatch_alerts, updated_at)
        VALUES ('sub-alpha', 1, 'DAILY_UTC', 8, 1, 0, ?)
      `).run(now);
      db.prepare(`
        INSERT INTO account_spot_overlay_state (account_id, enabled, symbol, paper_btc_qty, updated_at)
        VALUES ('sub-alpha', 1, 'BTCUSDT', 0.1, ?)
      `).run(now);

      repo.deleteAccountCascade('sub-alpha');
      assert.equal(repo.getAccountCount(), 1);

      const remainingSleeves = db
        .prepare('SELECT account_id, id FROM sleeves')
        .all() as Array<{ account_id: string; id: string }>;
      assert.equal(remainingSleeves.length, 1);
      assert.equal(remainingSleeves[0].account_id, 'default');

      assert.equal(
        (db.prepare("SELECT COUNT(*) as c FROM notifications WHERE account_id = 'sub-alpha'").get() as { c: number }).c,
        0
      );
      assert.equal(
        (db.prepare("SELECT COUNT(*) as c FROM trade_journals WHERE account_id = 'sub-alpha'").get() as { c: number }).c,
        0
      );
      assert.equal(
        (db.prepare("SELECT COUNT(*) as c FROM trade_journals WHERE trade_source = 'UTA'").get() as { c: number }).c,
        1
      );
      assert.equal(
        (db.prepare("SELECT COUNT(*) as c FROM ai_desk_schedules WHERE account_id = 'sub-alpha'").get() as { c: number }).c,
        0
      );
      assert.equal(
        (db.prepare("SELECT COUNT(*) as c FROM account_spot_overlay_state WHERE account_id = 'sub-alpha'").get() as { c: number }).c,
        0
      );

      db.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
