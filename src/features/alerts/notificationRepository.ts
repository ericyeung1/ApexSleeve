import crypto from 'crypto';
import type Database from 'better-sqlite3';
import type {
  NotificationItem,
  NotificationSeverity,
  NotificationSource,
} from '../../../shared/schemas/trading';

interface NotificationRow {
  id: string;
  account_id: string;
  account_name: string;
  source: NotificationSource;
  severity: NotificationSeverity;
  title: string;
  message: string;
  symbol: string | null;
  meta_json: string | null;
  read_at: number | null;
  created_at: number;
}

export interface CreateNotificationInput {
  accountId?: string;
  accountName?: string;
  source: NotificationSource;
  severity: NotificationSeverity;
  title: string;
  message: string;
  symbol?: string | null;
  meta?: Record<string, unknown> | null;
  createdAt?: number;
}

export interface NotificationQueryFilters {
  source?: NotificationSource;
  severity?: NotificationSeverity;
  unreadOnly?: boolean;
  limit?: number;
  offset?: number;
}

function mapRow(row: NotificationRow): NotificationItem {
  let meta: Record<string, unknown> | null = null;
  if (row.meta_json) {
    try {
      meta = JSON.parse(row.meta_json) as Record<string, unknown>;
    } catch {
      meta = null;
    }
  }
  return {
    id: row.id,
    accountId: row.account_id,
    accountName: row.account_name,
    source: row.source,
    severity: row.severity,
    title: row.title,
    message: row.message,
    symbol: row.symbol,
    meta,
    readAt: row.read_at,
    createdAt: row.created_at,
  };
}

export class NotificationRepository {
  private insertCounter = 0;

  constructor(private readonly db: Database.Database) {}

  public create(input: CreateNotificationInput): NotificationItem {
    const id = crypto.randomUUID();
    const createdAt = input.createdAt ?? Date.now();
    const accountId = input.accountId?.trim() || 'default';
    const accountName = input.accountName?.trim() || '';
    const symbol = input.symbol?.trim() || null;
    const metaJson = input.meta ? JSON.stringify(input.meta) : null;

    this.db
      .prepare(
        `
        INSERT INTO notifications (
          id, account_id, account_name, source, severity, title, message, symbol, meta_json, read_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
      `
      )
      .run(
        id,
        accountId,
        accountName,
        input.source,
        input.severity,
        input.title.slice(0, 180),
        input.message.slice(0, 1200),
        symbol,
        metaJson,
        createdAt
      );

    this.insertCounter += 1;
    if (this.insertCounter % 40 === 0) {
      this.db
        .prepare(
          `DELETE FROM notifications
           WHERE id NOT IN (SELECT id FROM notifications ORDER BY created_at DESC LIMIT 1000)`
        )
        .run();
    }

    return {
      id,
      accountId,
      accountName,
      source: input.source,
      severity: input.severity,
      title: input.title.slice(0, 180),
      message: input.message.slice(0, 1200),
      symbol,
      meta: input.meta ?? null,
      readAt: null,
      createdAt,
    };
  }

  public list(filters: NotificationQueryFilters = {}): {
    notifications: NotificationItem[];
    unreadCount: number;
    total: number;
  } {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filters.source) {
      clauses.push('source = ?');
      params.push(filters.source);
    }
    if (filters.severity) {
      clauses.push('severity = ?');
      params.push(filters.severity);
    }
    if (filters.unreadOnly) {
      clauses.push('read_at IS NULL');
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(200, Math.floor(filters.limit ?? 80)));
    const offset = Math.max(0, Math.floor(filters.offset ?? 0));

    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM notifications ${where}`)
      .get(...params) as { cnt: number };
    const rows = this.db
      .prepare(
        `SELECT * FROM notifications ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset) as NotificationRow[];

    return {
      notifications: rows.map(mapRow),
      unreadCount: this.getUnreadCount(),
      total: totalRow.cnt,
    };
  }

  public getUnreadCount(): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM notifications WHERE read_at IS NULL')
      .get() as { cnt: number };
    return row.cnt;
  }

  public markRead(id: string): NotificationItem | null {
    const now = Date.now();
    this.db
      .prepare('UPDATE notifications SET read_at = COALESCE(read_at, ?) WHERE id = ?')
      .run(now, id);
    const row = this.db
      .prepare('SELECT * FROM notifications WHERE id = ?')
      .get(id) as NotificationRow | undefined;
    return row ? mapRow(row) : null;
  }

  public markAllRead(): number {
    const info = this.db
      .prepare('UPDATE notifications SET read_at = ? WHERE read_at IS NULL')
      .run(Date.now());
    return info.changes;
  }

  public clearAll(): number {
    const info = this.db.prepare('DELETE FROM notifications').run();
    return info.changes;
  }
}
