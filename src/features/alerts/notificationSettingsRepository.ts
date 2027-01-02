import type Database from 'better-sqlite3';
import type {
  NotificationSettings,
  UpdateNotificationSettingsInput,
} from '../../../shared/schemas/trading';
import {
  decryptCredentials,
  encryptCredentials,
  maskApiKey,
} from '../accounts/credentialCrypto';
import { validateWebhookUrl } from './alertService';

interface NotificationSettingsRow {
  id: number;
  telegram_credentials_enc: string | null;
  telegram_bot_token_masked: string;
  telegram_chat_id_masked: string;
  telegram_enabled: number;
  uta_discord_webhook_url: string;
  share_with_uta: number;
  updated_at: number;
}

export interface ResolvedTelegramConfig {
  botToken: string;
  chatId: string;
  enabled: boolean;
  source: 'STORED' | 'ENV' | 'NONE';
}

export class NotificationSettingsRepository {
  constructor(
    private readonly db: Database.Database,
    private readonly encryptionKey: Buffer,
    private readonly envFallback: {
      telegramBotToken: string;
      telegramChatId: string;
      discordWebhookUrl: string;
    }
  ) {}

  private getRow(): NotificationSettingsRow | null {
    const row = this.db
      .prepare('SELECT * FROM notification_settings WHERE id = 1')
      .get() as NotificationSettingsRow | undefined;
    return row ?? null;
  }

  public resolveTelegramConfig(): ResolvedTelegramConfig {
    const row = this.getRow();
    if (row?.telegram_credentials_enc) {
      let dec: { apiKey: string; apiSecret: string } | null = null;
      try {
        dec = decryptCredentials(row.telegram_credentials_enc, this.encryptionKey);
      } catch {
        dec = null;
      }
      if (dec && dec.apiKey && dec.apiSecret) {
        return {
          botToken: dec.apiKey,
          chatId: dec.apiSecret,
          enabled: row.telegram_enabled === 1,
          source: 'STORED',
        };
      }
    }

    const envToken = this.envFallback.telegramBotToken.trim();
    const envChat = this.envFallback.telegramChatId.trim();
    if (envToken && envChat) {
      return {
        botToken: envToken,
        chatId: envChat,
        enabled: row ? row.telegram_enabled === 1 : true,
        source: 'ENV',
      };
    }

    return {
      botToken: '',
      chatId: '',
      enabled: false,
      source: 'NONE',
    };
  }

  public resolveUtaDiscordWebhook(defaultAccountDiscordUrl?: string): string {
    const row = this.getRow();
    const explicitUta = row?.uta_discord_webhook_url?.trim() ?? '';
    if (explicitUta) {
      return explicitUta;
    }
    const shareWithUta = row ? row.share_with_uta === 1 : true;
    if (shareWithUta) {
      const acctUrl = defaultAccountDiscordUrl?.trim() ?? '';
      if (acctUrl) return acctUrl;
    }
    return this.envFallback.discordWebhookUrl.trim();
  }

  public getPublicSettings(defaultAccountDiscordUrl?: string): NotificationSettings {
    const row = this.getRow();
    const resolvedTg = this.resolveTelegramConfig();
    const effectiveDiscord = this.resolveUtaDiscordWebhook(defaultAccountDiscordUrl);

    const botTokenMasked =
      resolvedTg.source === 'STORED'
        ? row?.telegram_bot_token_masked || maskApiKey(resolvedTg.botToken)
        : resolvedTg.source === 'ENV'
          ? maskApiKey(resolvedTg.botToken)
          : '';
    const chatIdMasked =
      resolvedTg.source === 'STORED'
        ? row?.telegram_chat_id_masked || maskApiKey(resolvedTg.chatId)
        : resolvedTg.source === 'ENV'
          ? maskApiKey(resolvedTg.chatId)
          : '';

    return {
      telegramConfigured: resolvedTg.source !== 'NONE',
      telegramSource: resolvedTg.source,
      telegramBotTokenMasked: botTokenMasked,
      telegramChatIdMasked: chatIdMasked,
      telegramEnabled: resolvedTg.source !== 'NONE' && resolvedTg.enabled,
      utaDiscordWebhookUrl: row?.uta_discord_webhook_url ?? '',
      shareWithUta: row ? row.share_with_uta === 1 : true,
      effectiveDiscordConfigured: Boolean(effectiveDiscord),
      updatedAt: row?.updated_at ?? Date.now(),
    };
  }

  public updateSettings(
    input: UpdateNotificationSettingsInput,
    defaultAccountDiscordUrl?: string
  ): NotificationSettings {
    const existing = this.getRow();
    const now = Date.now();

    let nextEnc = existing?.telegram_credentials_enc ?? null;
    let nextTokenMasked = existing?.telegram_bot_token_masked ?? '';
    let nextChatMasked = existing?.telegram_chat_id_masked ?? '';
    let nextTgEnabled = existing ? existing.telegram_enabled === 1 : Boolean(this.envFallback.telegramBotToken && this.envFallback.telegramChatId);
    let nextUtaWebhook = existing?.uta_discord_webhook_url ?? '';
    let nextShareWithUta = existing ? existing.share_with_uta === 1 : true;

    if (input.utaDiscordWebhookUrl !== undefined) {
      const trimmed = input.utaDiscordWebhookUrl.trim();
      if (trimmed) {
        const valid = validateWebhookUrl(trimmed);
        if (!valid.valid) {
          throw new Error(valid.reason ?? 'Invalid UTA Discord webhook URL');
        }
      }
      nextUtaWebhook = trimmed;
    }

    if (input.shareWithUta !== undefined) {
      nextShareWithUta = input.shareWithUta;
    }

    if (input.clearTelegramCredentials) {
      nextEnc = null;
      nextTokenMasked = '';
      nextChatMasked = '';
      nextTgEnabled = Boolean(this.envFallback.telegramBotToken && this.envFallback.telegramChatId)
        ? Boolean(input.telegramEnabled ?? false)
        : false;
    } else if (input.telegramBotToken !== undefined || input.telegramChatId !== undefined) {
      const newToken = input.telegramBotToken?.trim() ?? '';
      const newChat = input.telegramChatId?.trim() ?? '';
      if ((newToken && !newChat) || (!newToken && newChat)) {
        // Allow updating one field if existing stored credentials already hold the other
        let currentDec: { apiKey: string; apiSecret: string } | null = null;
        if (nextEnc) {
          try {
            currentDec = decryptCredentials(nextEnc, this.encryptionKey);
          } catch {
            currentDec = null;
          }
        }
        const mergedToken = newToken || currentDec?.apiKey || '';
        const mergedChat = newChat || currentDec?.apiSecret || '';
        if (!mergedToken || !mergedChat) {
          throw new Error('Both Telegram Bot Token and Chat ID are required');
        }
        nextEnc = encryptCredentials(
          { apiKey: mergedToken, apiSecret: mergedChat },
          this.encryptionKey
        );
        nextTokenMasked = maskApiKey(mergedToken);
        nextChatMasked = maskApiKey(mergedChat);
        if (input.telegramEnabled === undefined) {
          nextTgEnabled = true;
        }
      } else if (newToken && newChat) {
        nextEnc = encryptCredentials(
          { apiKey: newToken, apiSecret: newChat },
          this.encryptionKey
        );
        nextTokenMasked = maskApiKey(newToken);
        nextChatMasked = maskApiKey(newChat);
        if (input.telegramEnabled === undefined) {
          nextTgEnabled = true;
        }
      }
    }

    if (input.telegramEnabled !== undefined) {
      nextTgEnabled = input.telegramEnabled;
    }

    this.db
      .prepare(
        `
        INSERT INTO notification_settings (
          id, telegram_credentials_enc, telegram_bot_token_masked, telegram_chat_id_masked,
          telegram_enabled, uta_discord_webhook_url, share_with_uta, updated_at
        ) VALUES (1, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          telegram_credentials_enc = excluded.telegram_credentials_enc,
          telegram_bot_token_masked = excluded.telegram_bot_token_masked,
          telegram_chat_id_masked = excluded.telegram_chat_id_masked,
          telegram_enabled = excluded.telegram_enabled,
          uta_discord_webhook_url = excluded.uta_discord_webhook_url,
          share_with_uta = excluded.share_with_uta,
          updated_at = excluded.updated_at
      `
      )
      .run(
        nextEnc,
        nextTokenMasked,
        nextChatMasked,
        nextTgEnabled ? 1 : 0,
        nextUtaWebhook,
        nextShareWithUta ? 1 : 0,
        now
      );

    return this.getPublicSettings(defaultAccountDiscordUrl);
  }
}
