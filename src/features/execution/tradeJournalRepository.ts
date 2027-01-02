import type Database from 'better-sqlite3';
import type {
  TradeJournal,
  TradeSource,
  UpdateTradeJournalInput,
} from '../../../shared/schemas/trading';

interface TradeJournalRow {
  trade_source: TradeSource;
  trade_id: string;
  account_id: string;
  rating: number | null;
  tags_json: string;
  notes: string;
  reviewed_at: number | null;
  updated_at: number;
}

function mapRow(row: TradeJournalRow): TradeJournal {
  let tags: string[] = [];
  try {
    const parsed = JSON.parse(row.tags_json);
    if (Array.isArray(parsed)) {
      tags = parsed.filter((t): t is string => typeof t === 'string' && t.trim().length > 0);
    }
  } catch {
    tags = [];
  }
  return {
    tradeSource: row.trade_source,
    tradeId: row.trade_id,
    accountId: row.account_id,
    rating: row.rating,
    tags,
    notes: row.notes,
    reviewedAt: row.reviewed_at,
    updatedAt: row.updated_at,
  };
}

export class TradeJournalRepository {
  constructor(private readonly db: Database.Database) {}

  public getByKey(tradeSource: TradeSource, tradeId: string): TradeJournal | null {
    const row = this.db
      .prepare('SELECT * FROM trade_journals WHERE trade_source = ? AND trade_id = ?')
      .get(tradeSource, tradeId) as TradeJournalRow | undefined;
    return row ? mapRow(row) : null;
  }

  public getMapForTrades(keys: Array<{ tradeSource: TradeSource; tradeId: string }>): Map<string, TradeJournal> {
    const out = new Map<string, TradeJournal>();
    if (keys.length === 0) return out;

    const allRows = this.db
      .prepare('SELECT * FROM trade_journals')
      .all() as TradeJournalRow[];
    const needed = new Set(keys.map((k) => `${k.tradeSource}:${k.tradeId}`));
    for (const row of allRows) {
      const key = `${row.trade_source}:${row.trade_id}`;
      if (needed.has(key)) {
        out.set(key, mapRow(row));
      }
    }
    return out;
  }

  public upsert(
    tradeId: string,
    accountId: string,
    input: UpdateTradeJournalInput
  ): TradeJournal {
    const now = Date.now();
    const existing = this.getByKey(input.tradeSource, tradeId);
    const cleanTags = Array.from(
      new Set(
        input.tags
          .map((t) => t.trim())
          .filter((t) => t.length > 0)
          .slice(0, 12)
      )
    );
    const rating = input.rating ?? null;
    const notes = input.notes.trim();
    const reviewedAt = input.markReviewed ? (existing?.reviewedAt ?? now) : null;

    this.db
      .prepare(
        `
        INSERT INTO trade_journals (
          trade_source, trade_id, account_id, rating, tags_json, notes, reviewed_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(trade_source, trade_id) DO UPDATE SET
          account_id = excluded.account_id,
          rating = excluded.rating,
          tags_json = excluded.tags_json,
          notes = excluded.notes,
          reviewed_at = excluded.reviewed_at,
          updated_at = excluded.updated_at
      `
      )
      .run(
        input.tradeSource,
        tradeId,
        accountId,
        rating,
        JSON.stringify(cleanTags),
        notes,
        reviewedAt,
        now
      );

    return {
      tradeSource: input.tradeSource,
      tradeId,
      accountId,
      rating,
      tags: cleanTags,
      notes,
      reviewedAt,
      updatedAt: now,
    };
  }

  public listDistinctTags(): string[] {
    const rows = this.db
      .prepare('SELECT tags_json FROM trade_journals')
      .all() as Array<{ tags_json: string }>;
    const set = new Set<string>();
    for (const r of rows) {
      try {
        const parsed = JSON.parse(r.tags_json);
        if (Array.isArray(parsed)) {
          for (const t of parsed) {
            if (typeof t === 'string' && t.trim()) set.add(t.trim());
          }
        }
      } catch {
        // Ignore malformed json
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }
}
