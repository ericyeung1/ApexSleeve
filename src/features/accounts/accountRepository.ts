import crypto from 'crypto';
import type Database from 'better-sqlite3';
import type { CredentialSource, TradingMode } from '../../../shared/schemas/trading';

export interface StoredBybitAccountRow {
  id: string;
  name: string;
  label: string;
  bybitUid: string;
  mode: TradingMode;
  credentialSource: CredentialSource;
  envPrefix: string;
  encryptedCredentials: string | null;
  apiKeyMasked: string;
  recvWindow: number;
  initialPaperEquity: number;
  isDefault: boolean;
  createdAt: number;
  updatedAt: number;
}

interface RawAccountRow {
  id: string;
  name: string;
  label: string;
  bybit_uid: string;
  mode: TradingMode;
  credential_source: CredentialSource;
  env_prefix: string;
  credentials_enc: string | null;
  api_key_masked: string;
  recv_window: number;
  initial_paper_equity: number;
  is_default: number;
  created_at: number;
  updated_at: number;
}

function mapAccountRow(row: RawAccountRow): StoredBybitAccountRow {
  return {
    id: row.id,
    name: row.name,
    label: row.label,
    bybitUid: row.bybit_uid,
    mode: row.mode,
    credentialSource: row.credential_source,
    envPrefix: row.env_prefix,
    encryptedCredentials: row.credentials_enc,
    apiKeyMasked: row.api_key_masked,
    recvWindow: row.recv_window,
    initialPaperEquity: row.initial_paper_equity,
    isDefault: row.is_default === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class AccountRepository {
  constructor(private readonly db: Database.Database) {}

  public getOrCreateServerSecretHex(keyName: string): string {
    const existing = this.db
      .prepare('SELECT secret_hex FROM server_secrets WHERE id = ?')
      .get(keyName) as { secret_hex: string } | undefined;
    if (existing?.secret_hex) {
      return existing.secret_hex;
    }
    const generated = crypto.randomBytes(32).toString('hex');
    this.db
      .prepare('INSERT INTO server_secrets (id, secret_hex, created_at) VALUES (?, ?, ?)')
      .run(keyName, generated, Date.now());
    return generated;
  }

  public listAccounts(): StoredBybitAccountRow[] {
    const rows = this.db
      .prepare('SELECT * FROM bybit_accounts ORDER BY is_default DESC, created_at ASC')
      .all() as RawAccountRow[];
    return rows.map(mapAccountRow);
  }

  public getAccountById(id: string): StoredBybitAccountRow | null {
    const row = this.db
      .prepare('SELECT * FROM bybit_accounts WHERE id = ?')
      .get(id) as RawAccountRow | undefined;
    return row ? mapAccountRow(row) : null;
  }

  public getAccountCount(): number {
    const row = this.db
      .prepare('SELECT COUNT(*) as cnt FROM bybit_accounts')
      .get() as { cnt: number };
    return row.cnt;
  }

  public insertAccount(account: StoredBybitAccountRow): void {
    this.db
      .prepare(`
        INSERT INTO bybit_accounts (
          id, name, label, bybit_uid, mode, credential_source, env_prefix,
          credentials_enc, api_key_masked, recv_window, initial_paper_equity,
          is_default, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        account.id,
        account.name,
        account.label,
        account.bybitUid,
        account.mode,
        account.credentialSource,
        account.envPrefix,
        account.encryptedCredentials,
        account.apiKeyMasked,
        account.recvWindow,
        account.initialPaperEquity,
        account.isDefault ? 1 : 0,
        account.createdAt,
        account.updatedAt
      );
  }

  public updateAccount(account: StoredBybitAccountRow): void {
    this.db
      .prepare(`
        UPDATE bybit_accounts SET
          name = ?,
          label = ?,
          bybit_uid = ?,
          mode = ?,
          credential_source = ?,
          env_prefix = ?,
          credentials_enc = ?,
          api_key_masked = ?,
          recv_window = ?,
          initial_paper_equity = ?,
          is_default = ?,
          updated_at = ?
        WHERE id = ?
      `)
      .run(
        account.name,
        account.label,
        account.bybitUid,
        account.mode,
        account.credentialSource,
        account.envPrefix,
        account.encryptedCredentials,
        account.apiKeyMasked,
        account.recvWindow,
        account.initialPaperEquity,
        account.isDefault ? 1 : 0,
        account.updatedAt,
        account.id
      );
  }

  public deleteAccountCascade(accountId: string): void {
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM agent_proposals WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM agent_runs WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM ai_desk_schedules WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM notifications WHERE account_id = ?').run(accountId);
      this.db
        .prepare("DELETE FROM trade_journals WHERE trade_source = 'ACCOUNT' AND account_id = ?")
        .run(accountId);
      this.db.prepare('DELETE FROM account_spot_overlay_state WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM strategy_action_history WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM audit_logs WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM equity_snapshots WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM funding_events WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM fills WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM orders WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM trades WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM positions WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM sleeves WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM account_wallet_snapshots WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM account_bot_config WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM bybit_accounts WHERE id = ?').run(accountId);

      // Ensure at least one remaining account is marked default
      const hasDefault = this.db
        .prepare('SELECT id FROM bybit_accounts WHERE is_default = 1 LIMIT 1')
        .get() as { id: string } | undefined;
      if (!hasDefault) {
        const first = this.db
          .prepare('SELECT id FROM bybit_accounts ORDER BY created_at ASC LIMIT 1')
          .get() as { id: string } | undefined;
        if (first) {
          this.db.prepare('UPDATE bybit_accounts SET is_default = 1 WHERE id = ?').run(first.id);
        }
      }
    });
    tx();
  }
}
