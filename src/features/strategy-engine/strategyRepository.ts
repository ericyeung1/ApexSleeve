import type Database from 'better-sqlite3';
import type {
  CustomStrategySummary,
  StrategySpec,
} from '../../../shared/schemas/strategySpec';
import {
  parseAndValidateStrategySpec,
  STRATEGY_SPEC_SCHEMA_VERSION,
} from '../../../shared/schemas/strategySpec';

interface StrategyRow {
  id: string;
  name: string;
  version: string;
  spec_json: string;
  active: number;
  created_at: number;
  updated_at: number;
  last_error: string | null;
}

export interface StoredCustomStrategy {
  id: string;
  name: string;
  version: string;
  spec: StrategySpec | null;
  rawSpecJson: string;
  active: boolean;
  valid: boolean;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export class StrategyRepository {
  private readonly db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
  }

  private hydrateRow(row: StrategyRow): StoredCustomStrategy {
    let spec: StrategySpec | null = null;
    let valid = false;
    let parseError = row.last_error;

    try {
      const parsedJson = JSON.parse(row.spec_json) as unknown;
      const result = parseAndValidateStrategySpec(parsedJson);
      if (result.valid && result.spec) {
        spec = result.spec;
        valid = true;
      } else {
        parseError = result.errors.map((e) => `${e.path}: ${e.message}`).join('; ');
      }
    } catch (err) {
      parseError = err instanceof Error ? err.message : 'Corrupt strategy JSON';
    }

    return {
      id: row.id,
      name: row.name,
      version: row.version,
      spec,
      rawSpecJson: row.spec_json,
      active: row.active === 1,
      valid,
      lastError: parseError,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  toSummary(item: StoredCustomStrategy): CustomStrategySummary {
    const spec = item.spec;
    return {
      id: item.id,
      name: spec?.name ?? item.name,
      version: spec?.schemaVersion ?? item.version ?? STRATEGY_SPEC_SCHEMA_VERSION,
      description: spec?.description ?? '',
      author: spec?.author ?? 'Unknown',
      tags: spec?.tags ?? [],
      timeframe: spec?.universe.timeframe ?? '4H',
      symbolMode: spec?.universe.symbolMode ?? 'FIXED',
      symbols: spec?.universe.symbols ?? [],
      riskPerTradePct: spec?.risk.riskPerTradePct ?? 0,
      maxLeverage: spec?.risk.maxLeverage ?? 1,
      marginMode: spec?.risk.marginMode ?? 'CROSS',
      isolatedMarginCapPct: spec?.risk.isolatedMarginCapPct ?? null,
      backtestRef: spec?.backtestRef,
      active: item.active,
      valid: item.valid,
      lastError: item.lastError,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    };
  }

  listSummaries(): CustomStrategySummary[] {
    const rows = this.db
      .prepare(
        `SELECT id, name, version, spec_json, active, created_at, updated_at, last_error
         FROM custom_strategies
         ORDER BY active DESC, updated_at DESC`
      )
      .all() as StrategyRow[];
    return rows.map((row) => this.toSummary(this.hydrateRow(row)));
  }

  getById(id: string): StoredCustomStrategy | null {
    const row = this.db
      .prepare(
        `SELECT id, name, version, spec_json, active, created_at, updated_at, last_error
         FROM custom_strategies
         WHERE id = ?`
      )
      .get(id) as StrategyRow | undefined;
    return row ? this.hydrateRow(row) : null;
  }

  getActive(): StoredCustomStrategy | null {
    const row = this.db
      .prepare(
        `SELECT id, name, version, spec_json, active, created_at, updated_at, last_error
         FROM custom_strategies
         WHERE active = 1
         ORDER BY updated_at DESC
         LIMIT 1`
      )
      .get() as StrategyRow | undefined;
    return row ? this.hydrateRow(row) : null;
  }

  create(spec: StrategySpec): StoredCustomStrategy {
    const existing = this.getById(spec.id);
    if (existing) {
      throw new Error(`Strategy with id "${spec.id}" already exists. Use PUT to update it.`);
    }
    const now = Date.now();
    const specJson = JSON.stringify(spec, null, 2);
    this.db
      .prepare(
        `INSERT INTO custom_strategies (id, name, version, spec_json, active, created_at, updated_at, last_error)
         VALUES (?, ?, ?, ?, 0, ?, ?, NULL)`
      )
      .run(spec.id, spec.name, spec.schemaVersion, specJson, now, now);

    const inserted = this.getById(spec.id);
    if (!inserted) {
      throw new Error('Failed to persist custom strategy');
    }
    return inserted;
  }

  update(id: string, spec: StrategySpec): StoredCustomStrategy {
    const existing = this.getById(id);
    if (!existing) {
      throw new Error(`Strategy "${id}" not found`);
    }
    const normalizedSpec: StrategySpec = { ...spec, id };
    const now = Date.now();
    const specJson = JSON.stringify(normalizedSpec, null, 2);
    this.db
      .prepare(
        `UPDATE custom_strategies
         SET name = ?, version = ?, spec_json = ?, updated_at = ?, last_error = NULL
         WHERE id = ?`
      )
      .run(normalizedSpec.name, normalizedSpec.schemaVersion, specJson, now, id);

    const updated = this.getById(id);
    if (!updated) {
      throw new Error('Failed to read updated custom strategy');
    }
    return updated;
  }

  setActive(id: string): StoredCustomStrategy {
    const existing = this.getById(id);
    if (!existing) {
      throw new Error(`Strategy "${id}" not found`);
    }
    const now = Date.now();
    const tx = this.db.transaction(() => {
      this.db.prepare('UPDATE custom_strategies SET active = 0').run();
      this.db
        .prepare('UPDATE custom_strategies SET active = 1, updated_at = ?, last_error = NULL WHERE id = ?')
        .run(now, id);
    });
    tx();
    const active = this.getById(id);
    if (!active) {
      throw new Error(`Strategy "${id}" not found after activation`);
    }
    return active;
  }

  deactivate(id?: string): void {
    const now = Date.now();
    if (id) {
      this.db
        .prepare('UPDATE custom_strategies SET active = 0, updated_at = ? WHERE id = ?')
        .run(now, id);
    } else {
      this.db.prepare('UPDATE custom_strategies SET active = 0, updated_at = ? WHERE active = 1').run(now);
    }
  }

  setLastError(id: string, errorMessage: string | null): void {
    this.db
      .prepare('UPDATE custom_strategies SET last_error = ?, updated_at = ? WHERE id = ?')
      .run(errorMessage, Date.now(), id);
  }

  delete(id: string): void {
    const existing = this.getById(id);
    if (!existing) {
      throw new Error(`Strategy "${id}" not found`);
    }
    if (existing.active) {
      throw new Error('Cannot delete the currently active strategy. Deactivate it first.');
    }
    this.db.prepare('DELETE FROM custom_strategies WHERE id = ?').run(id);
  }
}
