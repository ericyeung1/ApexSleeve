import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { AlertRule, BotConfig, SleeveState } from '../../../shared/schemas/trading';
import { openDatabase } from '../../db/database';
import { deriveEncryptionKey } from '../accounts/credentialCrypto';
import { AgentRepository, computeNextScheduleRunAt } from '../agents/agentRepository';
import {
  validateAndBuildProposalDiff,
  type UtaDeskTelemetrySummary,
} from '../agents/agentDeskService';
import { TradeJournalRepository } from '../execution/tradeJournalRepository';
import { evaluateAlertRules } from './alertRuleEngine';
import { AlertService } from './alertService';
import { NotificationRepository } from './notificationRepository';
import { NotificationSettingsRepository } from './notificationSettingsRepository';

function makeTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apexsleeve-alerts-test-'));
  const dbPath = path.join(dir, 'test.sqlite');
  const db = openDatabase(dbPath);
  return {
    db,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeBaseRule(overrides: Partial<AlertRule>): AlertRule {
  return {
    id: overrides.id ?? 'rule-1',
    accountId: 'default',
    ruleType: 'PRICE_ABOVE',
    symbol: 'BTCUSDT',
    threshold: 100000,
    enabled: true,
    cooldownMin: 30,
    note: '',
    lastTriggeredAt: null,
    triggerCount: 0,
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('Alerts, Notifications, AI Desk Schedule & Trade Journal', () => {
  it('evaluates all 8 alert rule types and honors cooldowns', () => {
    const now = 1_700_001_000_000;
    const rules: AlertRule[] = [
      makeBaseRule({ id: 'r-price-hi', ruleType: 'PRICE_ABOVE', symbol: 'BTCUSDT', threshold: 105000 }),
      makeBaseRule({ id: 'r-price-lo', ruleType: 'PRICE_BELOW', symbol: 'ETHUSDT', threshold: 2800 }),
      makeBaseRule({ id: 'r-dd', ruleType: 'DRAWDOWN_ABOVE', symbol: null, threshold: 5 }),
      makeBaseRule({ id: 'r-funding', ruleType: 'FUNDING_ABS_ABOVE', symbol: null, threshold: 0.05 }),
      makeBaseRule({ id: 'r-mmr', ruleType: 'MMR_ABOVE', symbol: null, threshold: 50 }),
      makeBaseRule({ id: 'r-ws', ruleType: 'WS_DISCONNECT', symbol: null, threshold: 60 }),
      makeBaseRule({ id: 'r-pnl-hi', ruleType: 'POSITION_PNL_PCT_ABOVE', symbol: 'BTCUSDT', threshold: 10 }),
      makeBaseRule({ id: 'r-pnl-lo', ruleType: 'POSITION_PNL_PCT_BELOW', symbol: null, threshold: 8 }),
      makeBaseRule({
        id: 'r-cooldown',
        ruleType: 'MMR_ABOVE',
        symbol: null,
        threshold: 50,
        lastTriggeredAt: now - 60_000,
        cooldownMin: 30,
      }),
    ];

    const triggers = evaluateAlertRules({
      rules,
      tickers: {
        BTCUSDT: { symbol: 'BTCUSDT', price: 112000, change24hPct: 2, updatedAt: now },
        ETHUSDT: { symbol: 'ETHUSDT', price: 2700, change24hPct: -3, updatedAt: now },
      },
      currentDrawdownPct: 6.2,
      fundingRates: { BTCUSDT: 0.0001, SOLUSDT: -0.0008 }, // -0.08%
      currentMmrPct: 58.5,
      wsDisconnectedSec: 95,
      positions: [
        { symbol: 'BTCUSDT', side: 'LONG', unrealizedPnlPct: 12.0, unrealizedPnl: 1200 },
        { symbol: 'ETHUSDT', side: 'LONG', unrealizedPnlPct: -10.0, unrealizedPnl: -300 },
      ],
      nowMs: now,
    });

    const ids = new Set(triggers.map((t) => t.rule.id));
    assert.equal(ids.size, 8);
    assert.ok(ids.has('r-price-hi'));
    assert.ok(ids.has('r-price-lo'));
    assert.ok(ids.has('r-dd'));
    assert.ok(ids.has('r-funding'));
    assert.ok(ids.has('r-mmr'));
    assert.ok(ids.has('r-ws'));
    assert.ok(ids.has('r-pnl-hi'));
    assert.ok(ids.has('r-pnl-lo'));
    assert.ok(!ids.has('r-cooldown'), 'Rule inside cooldown window should be suppressed');

    const fundingHit = triggers.find((t) => t.rule.id === 'r-funding');
    assert.equal(fundingHit?.symbol, 'SOLUSDT');
  });

  it('encrypts Telegram credentials, masks public output, and resolves UTA Discord fallback/override', () => {
    const { db, cleanup } = makeTempDb();
    try {
      const key = deriveEncryptionKey('unit-test-encryption-secret');
      const repo = new NotificationSettingsRepository(db, key, {
        telegramBotToken: 'env-token-123456',
        telegramChatId: '-100999888',
        discordWebhookUrl: 'https://discord.com/api/webhooks/111/env-default',
      });

      const initial = repo.getPublicSettings('https://discord.com/api/webhooks/111/primary');
      assert.equal(initial.telegramSource, 'ENV');
      assert.equal(initial.telegramConfigured, true);
      assert.equal(initial.shareWithUta, true);

      const updated = repo.updateSettings({
        telegramBotToken: '987654321:AA-super-secret-bot-token',
        telegramChatId: '-1001234567890',
        telegramEnabled: true,
        shareWithUta: true,
        utaDiscordWebhookUrl: 'https://discord.com/api/webhooks/222/uta-only',
      });
      assert.equal(updated.telegramSource, 'STORED');
      assert.ok(!updated.telegramBotTokenMasked.includes('super-secret'));
      assert.ok(!updated.telegramChatIdMasked.includes('1234567890'));

      const resolved = repo.resolveTelegramConfig();
      assert.equal(resolved.enabled, true);
      assert.equal(resolved.botToken, '987654321:AA-super-secret-bot-token');
      assert.equal(resolved.chatId, '-1001234567890');

      assert.equal(
        repo.resolveUtaDiscordWebhook('https://discord.com/api/webhooks/111/primary'),
        'https://discord.com/api/webhooks/222/uta-only'
      );

      // Clearing stored credentials falls back cleanly
      const cleared = repo.updateSettings({ clearTelegramCredentials: true, utaDiscordWebhookUrl: '' });
      assert.equal(cleared.telegramSource, 'ENV');
      assert.equal(
        repo.resolveUtaDiscordWebhook('https://discord.com/api/webhooks/111/primary'),
        'https://discord.com/api/webhooks/111/primary'
      );
    } finally {
      cleanup();
    }
  });

  it('persists, filters, marks read, and clears notifications', () => {
    const { db, cleanup } = makeTempDb();
    try {
      const repo = new NotificationRepository(db);
      const n1 = repo.create({
        source: 'ALERT_RULE',
        severity: 'WARN',
        title: 'BTC Price Alert',
        message: 'BTC crossed 100k',
        symbol: 'BTCUSDT',
      });
      repo.create({
        source: 'UTA',
        severity: 'CRITICAL',
        title: 'UTA Flatten',
        message: 'Emergency flatten triggered',
      });

      assert.equal(repo.getUnreadCount(), 2);
      assert.equal(repo.list({ source: 'UTA' }).notifications.length, 1);

      repo.markRead(n1.id);
      assert.equal(repo.getUnreadCount(), 1);
      assert.equal(repo.list({ unreadOnly: true }).notifications.length, 1);

      repo.markAllRead();
      assert.equal(repo.getUnreadCount(), 0);

      repo.clearAll();
      assert.equal(repo.list().notifications.length, 0);
    } finally {
      cleanup();
    }
  });

  it('persists trade journals for account and UTA trades and lists distinct tags', () => {
    const { db, cleanup } = makeTempDb();
    try {
      const repo = new TradeJournalRepository(db);
      const saved = repo.upsert('trade-abc', 'UTA_PORTFOLIO', {
        tradeSource: 'UTA',
        accountId: 'UTA_PORTFOLIO',
        rating: 5,
        tags: ['A+ Setup', 'Trend Follow', 'A+ Setup'],
        notes: 'Clean breakout entry with low slippage.',
        markReviewed: true,
      });

      assert.equal(saved.rating, 5);
      assert.deepEqual(saved.tags, ['A+ Setup', 'Trend Follow']);
      assert.ok(saved.reviewedAt !== null);

      const map = repo.getMapForTrades([
        { tradeSource: 'UTA', tradeId: 'trade-abc' },
        { tradeSource: 'ACCOUNT', tradeId: 'missing-id' },
      ]);
      assert.equal(map.size, 1);
      assert.equal(map.get('UTA:trade-abc')?.notes, 'Clean breakout entry with low slippage.');
      assert.deepEqual(repo.listDistinctTags(), ['A+ Setup', 'Trend Follow']);
    } finally {
      cleanup();
    }
  });

  it('computes AI Desk periodic schedule windows and validates UTA governance proposals', () => {
    const { db, cleanup } = makeTempDb();
    try {
      const repo = new AgentRepository(db);
      const def = repo.getSchedule();
      assert.equal(def.enabled, false);

      const now = Date.UTC(2026, 4, 10, 10, 30, 0);
      const nextDaily = computeNextScheduleRunAt('DAILY_UTC', 12, now);
      assert.equal(nextDaily, Date.UTC(2026, 4, 10, 12, 5, 0));
      const nextSixH = computeNextScheduleRunAt('EVERY_6H', 0, now);
      assert.equal(nextSixH, now + 6 * 3_600_000);

      const updated = repo.upsertSchedule({
        enabled: true,
        cadence: 'EVERY_12H',
        utcHour: 0,
        includeUta: true,
        autoDispatchAlerts: true,
      });
      assert.equal(updated.enabled, true);
      assert.ok(updated.nextRunAt !== null && updated.nextRunAt > Date.now());

      const mockConfig = { slMinDistancePct: 1.5, slMaxDistancePct: 12 } as BotConfig;
      const mockSleeves: SleeveState[] = [];
      const utaSummary: UtaDeskTelemetrySummary = {
        mode: 'PAPER',
        enabled: true,
        grossTargetLeverage: 2.5,
        paperEquityUsdt: 10000,
        paperSpotBtcQty: 0.05,
        latestMmrPct: 12,
        openPositions: [],
        sleeves: [
          { sleeveId: 'TREND_L', code: 'TREND_L', enabled: true, weight: 0.85, marginMode: 'ISOLATED' },
          { sleeveId: 'PFADE', code: 'PFADE', enabled: true, weight: 0.35, marginMode: 'CROSS' },
        ],
        recentActions: [],
      };

      const toggleRes = validateAndBuildProposalDiff(
        {
          agentRole: 'RISK_MANAGEMENT',
          actionType: 'UTA_TOGGLE_SLEEVE',
          title: 'Pause PFADE sleeve',
          rationale: 'Reduce short exposure during rally',
          expectedImpact: 'Lower short bleed',
          utaSleeveId: 'PFADE',
          enabled: false,
        },
        mockConfig,
        mockSleeves,
        utaSummary
      );
      assert.equal(toggleRes.valid, true);
      assert.equal(toggleRes.diffPreview?.[0]?.after, 'Disabled');

      const weightRes = validateAndBuildProposalDiff(
        {
          agentRole: 'STRATEGY_VALIDATION',
          actionType: 'UTA_UPDATE_SLEEVE_WEIGHT',
          title: 'Trim TREND_L weight',
          rationale: 'Keep gross leverage moderate',
          expectedImpact: 'Lower variance',
          utaSleeveId: 'TREND_L',
          utaWeight: 0.6,
        },
        mockConfig,
        mockSleeves,
        utaSummary
      );
      assert.equal(weightRes.valid, true);
      assert.equal(weightRes.diffPreview?.[0]?.before, '0.85x');
      assert.equal(weightRes.diffPreview?.[0]?.after, '0.60x');
    } finally {
      cleanup();
    }
  });

  it('honors recordLocalNotification=false to avoid duplicate notifications and returns sent=true from sendBriefing', async () => {
    const originalFetch = globalThis.fetch;
    const hookCalls: Array<{ category: string; title: string }> = [];
    globalThis.fetch = (async () =>
      new Response(null, {
        status: 204,
      })) as typeof fetch;

    try {
      const alertService = new AlertService(
        () => 'https://discord.com/api/webhooks/123456/test-token',
        '',
        '',
        () => {},
        (payload) => {
          hookCalls.push({ category: payload.category, title: payload.title });
        }
      );

      // Default behavior invokes local notification hook
      await alertService.sendAlert('RISK', 'Drawdown Warning', 'Drawdown at 6%');
      assert.equal(hookCalls.length, 1);

      // Callers that already persist their own notification suppress duplicate hook
      await alertService.sendAlert('RISK', 'Rule Triggered', 'Rule fired', {
        recordLocalNotification: false,
      });
      assert.equal(hookCalls.length, 1);

      const briefingRes = await alertService.sendBriefing(
        'AI Desk Daily Review',
        'Posture: CONSTRUCTIVE',
        { recordLocalNotification: false }
      );
      assert.equal(briefingRes.ok, true);
      assert.equal(briefingRes.sent, true);
      assert.equal(hookCalls.length, 1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('degrades gracefully when stored Telegram ciphertext cannot be decrypted with a rotated key', () => {
    const { db, cleanup } = makeTempDb();
    try {
      const oldKey = deriveEncryptionKey('old-encryption-secret');
      const newKey = deriveEncryptionKey('rotated-encryption-secret');
      const oldRepo = new NotificationSettingsRepository(db, oldKey, {
        telegramBotToken: 'env-fallback-token',
        telegramChatId: '-100777888',
        discordWebhookUrl: '',
      });
      oldRepo.updateSettings({
        telegramBotToken: '111222:AA-stored-secret',
        telegramChatId: '-100111222',
        telegramEnabled: true,
      });

      const rotatedRepo = new NotificationSettingsRepository(db, newKey, {
        telegramBotToken: 'env-fallback-token',
        telegramChatId: '-100777888',
        discordWebhookUrl: '',
      });

      const resolved = rotatedRepo.resolveTelegramConfig();
      assert.equal(resolved.enabled, true);
      assert.equal(resolved.source, 'ENV');
      assert.equal(resolved.botToken, 'env-fallback-token');
      assert.equal(resolved.chatId, '-100777888');

      // Updating an unrelated field should not throw even with undecryptable prior ciphertext
      const updated = rotatedRepo.updateSettings({ shareWithUta: false });
      assert.equal(updated.shareWithUta, false);
    } finally {
      cleanup();
    }
  });
});
