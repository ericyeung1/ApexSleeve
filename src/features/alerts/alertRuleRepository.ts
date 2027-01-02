import crypto from 'crypto';
import type Database from 'better-sqlite3';
import type {
  AlertRule,
  AlertRuleType,
  CreateAlertRuleInput,
  TradingSymbol,
  UpdateAlertRuleInput,
} from '../../../shared/schemas/trading';

interface AlertRuleRow {
  id: string;
  account_id: string;
  rule_type: AlertRuleType;
  symbol: TradingSymbol | null;
  threshold: number;
  note: string;
  enabled: number;
  cooldown_min: number;
  last_triggered_at: number | null;
  trigger_count: number;
  created_at: number;
}

export class AlertRuleRepository {
  constructor(private readonly db: Database.Database) {}

  private mapRow(row: AlertRuleRow, accountNameLookup?: (id: string) => string | undefined): AlertRule {
    return {
      id: row.id,
      accountId: row.account_id,
      accountName: accountNameLookup?.(row.account_id),
      ruleType: row.rule_type,
      symbol: row.symbol,
      threshold: row.threshold,
      note: row.note,
      enabled: row.enabled === 1,
      cooldownMin: row.cooldown_min,
      lastTriggeredAt: row.last_triggered_at,
      triggerCount: row.trigger_count,
      createdAt: row.created_at,
    };
  }

  public listRules(
    accountId?: string,
    accountNameLookup?: (id: string) => string | undefined
  ): AlertRule[] {
    const rows = accountId
      ? (this.db
          .prepare('SELECT * FROM alert_rules WHERE account_id = ? ORDER BY created_at DESC')
          .all(accountId) as AlertRuleRow[])
      : (this.db
          .prepare('SELECT * FROM alert_rules ORDER BY created_at DESC')
          .all() as AlertRuleRow[]);
    return rows.map((r) => this.mapRow(r, accountNameLookup));
  }

  public getById(
    id: string,
    accountNameLookup?: (id: string) => string | undefined
  ): AlertRule | null {
    const row = this.db
      .prepare('SELECT * FROM alert_rules WHERE id = ?')
      .get(id) as AlertRuleRow | undefined;
    return row ? this.mapRow(row, accountNameLookup) : null;
  }

  public createRule(
    accountId: string,
    input: CreateAlertRuleInput,
    accountNameLookup?: (id: string) => string | undefined
  ): AlertRule {
    const id = `ar-${crypto.randomUUID().slice(0, 12)}`;
    const now = Date.now();
    const portfolioWideTypes = new Set<AlertRuleType>([
      'DRAWDOWN_ABOVE',
      'MMR_ABOVE',
      'WS_DISCONNECT',
    ]);
    const symbol = portfolioWideTypes.has(input.ruleType) ? null : (input.symbol ?? null);

    this.db
      .prepare(`
        INSERT INTO alert_rules (
          id, account_id, rule_type, symbol, threshold, note, enabled, cooldown_min,
          last_triggered_at, trigger_count, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, NULL, 0, ?)
      `)
      .run(id, accountId, input.ruleType, symbol, input.threshold, input.note ?? '', input.cooldownMin ?? 15, now);

    return this.getById(id, accountNameLookup)!;
  }

  public updateRule(
    id: string,
    patch: UpdateAlertRuleInput,
    accountNameLookup?: (id: string) => string | undefined
  ): AlertRule | null {
    const existing = this.getById(id, accountNameLookup);
    if (!existing) return null;

    const nextEnabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;
    const nextThreshold = patch.threshold !== undefined ? patch.threshold : existing.threshold;
    const nextCooldown = patch.cooldownMin !== undefined ? patch.cooldownMin : existing.cooldownMin;
    const nextNote = patch.note !== undefined ? patch.note : existing.note;

    if ((existing.ruleType === 'DRAWDOWN_ABOVE' || existing.ruleType === 'MMR_ABOVE') && nextThreshold > 100) {
      throw new Error('Percentage threshold cannot exceed 100%');
    }
    if (existing.ruleType === 'FUNDING_ABS_ABOVE' && nextThreshold > 10) {
      throw new Error('Funding rate threshold cannot exceed 10%');
    }
    if (existing.ruleType === 'WS_DISCONNECT' && nextThreshold > 3600) {
      throw new Error('WS disconnect threshold cannot exceed 3600 seconds');
    }

    this.db
      .prepare(`
        UPDATE alert_rules
        SET enabled = ?, threshold = ?, cooldown_min = ?, note = ?
        WHERE id = ?
      `)
      .run(nextEnabled ? 1 : 0, nextThreshold, nextCooldown, nextNote, id);

    return this.getById(id, accountNameLookup);
  }

  public markTriggered(id: string, nowMs: number): void {
    this.db
      .prepare(`
        UPDATE alert_rules
        SET last_triggered_at = ?, trigger_count = trigger_count + 1
        WHERE id = ?
      `)
      .run(nowMs, id);
  }

  public deleteRule(id: string): boolean {
    const info = this.db.prepare('DELETE FROM alert_rules WHERE id = ?').run(id);
    return info.changes > 0;
  }

  public deleteByAccount(accountId: string): void {
    this.db.prepare('DELETE FROM alert_rules WHERE account_id = ?').run(accountId);
  }
}
