const ALLOWED_WEBHOOK_HOSTS = new Set([
  'discord.com',
  'discordapp.com',
  'api.telegram.org',
]);

export function validateWebhookUrl(rawUrl: string): { valid: boolean; reason?: string } {
  if (!rawUrl.trim()) {
    return { valid: true };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { valid: false, reason: 'Invalid URL format' };
  }

  if (parsed.protocol !== 'https:') {
    return { valid: false, reason: 'Webhook URL must use HTTPS' };
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_WEBHOOK_HOSTS.has(host)) {
    return {
      valid: false,
      reason: 'Webhook host must be discord.com, discordapp.com, or api.telegram.org',
    };
  }

  return { valid: true };
}

export interface ResolvedTelegramChannel {
  botToken: string;
  chatId: string;
  enabled: boolean;
}

export type AlertCategory =
  | 'TRADE_OPEN'
  | 'SL_TP_HIT'
  | 'ERROR'
  | 'KILL_SWITCH'
  | 'RISK'
  | 'DAILY_DIGEST'
  | 'AI_BRIEFING';

export interface AlertNotificationHookPayload {
  category: AlertCategory;
  title: string;
  details: string;
}

export class AlertService {
  private readonly resolveTelegram: () => ResolvedTelegramChannel;
  private onNotification?: (payload: AlertNotificationHookPayload) => void;

  constructor(
    private readonly getDiscordWebhookUrl: () => string,
    telegramBotTokenOrResolver: string | (() => ResolvedTelegramChannel),
    telegramChatId: string,
    private readonly log: (
      level: 'INFO' | 'WARN' | 'ERROR',
      component: string,
      message: string
    ) => void,
    onNotification?: (payload: AlertNotificationHookPayload) => void
  ) {
    if (typeof telegramBotTokenOrResolver === 'function') {
      this.resolveTelegram = telegramBotTokenOrResolver;
    } else {
      const staticToken = telegramBotTokenOrResolver;
      const staticChat = telegramChatId;
      this.resolveTelegram = () => ({
        botToken: staticToken,
        chatId: staticChat,
        enabled: Boolean(staticToken.trim() && staticChat.trim()),
      });
    }
    this.onNotification = onNotification;
  }

  public setNotificationHook(hook: (payload: AlertNotificationHookPayload) => void): void {
    this.onNotification = hook;
  }

  private async dispatchToChannels(
    formatted: string,
    overrideDiscordUrl?: string
  ): Promise<Array<{ channel: 'DISCORD' | 'TELEGRAM'; sent: boolean; message: string }>> {
    const discordUrl = (
      overrideDiscordUrl !== undefined ? overrideDiscordUrl : this.getDiscordWebhookUrl()
    ).trim();
    const tg = this.resolveTelegram();
    const hasTelegram = Boolean(tg.enabled && tg.botToken.trim() && tg.chatId.trim());
    const channels: Array<{ channel: 'DISCORD' | 'TELEGRAM'; sent: boolean; message: string }> = [];

    if (discordUrl) {
      const check = validateWebhookUrl(discordUrl);
      if (!check.valid) {
        const msg = check.reason ?? 'Invalid Discord webhook URL';
        this.log('WARN', 'AlertService', `Skipped Discord webhook: ${msg}`);
        channels.push({ channel: 'DISCORD', sent: false, message: msg });
      } else {
        try {
          const res = await fetch(discordUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: formatted.slice(0, 1950) }),
            signal: AbortSignal.timeout(5000),
          });
          if (res.ok) {
            channels.push({
              channel: 'DISCORD',
              sent: true,
              message: `Discord webhook delivered (HTTP ${res.status})`,
            });
          } else {
            channels.push({
              channel: 'DISCORD',
              sent: false,
              message: `Discord returned HTTP ${res.status}`,
            });
          }
        } catch (err) {
          const msg = `Discord request failed: ${err instanceof Error ? err.message : 'network error'}`;
          this.log('WARN', 'AlertService', msg);
          channels.push({ channel: 'DISCORD', sent: false, message: msg });
        }
      }
    }

    if (hasTelegram) {
      const telegramUrl = `https://api.telegram.org/bot${encodeURIComponent(
        tg.botToken.trim()
      )}/sendMessage`;
      try {
        const res = await fetch(telegramUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: tg.chatId.trim(),
            text: formatted.slice(0, 4000),
          }),
          signal: AbortSignal.timeout(5000),
        });
        if (res.ok) {
          channels.push({
            channel: 'TELEGRAM',
            sent: true,
            message: 'Telegram message delivered',
          });
        } else {
          channels.push({
            channel: 'TELEGRAM',
            sent: false,
            message: `Telegram returned HTTP ${res.status}`,
          });
        }
      } catch (err) {
        const msg = `Telegram request failed: ${err instanceof Error ? err.message : 'network error'}`;
        this.log('WARN', 'AlertService', msg);
        channels.push({ channel: 'TELEGRAM', sent: false, message: msg });
      }
    }

    return channels;
  }

  public async sendAlert(
    category: AlertCategory,
    title: string,
    details: string,
    options?: { recordLocalNotification?: boolean }
  ): Promise<void> {
    if (options?.recordLocalNotification !== false) {
      try {
        this.onNotification?.({ category, title, details });
      } catch {
        // Never block outbound alert delivery on local notification hook
      }
    }
    const formatted = `[${category}] ${title}\n${details}`;
    await this.dispatchToChannels(formatted);
  }

  public async sendBriefing(
    title: string,
    details: string,
    options?: { recordLocalNotification?: boolean }
  ): Promise<{
    ok: boolean;
    sent: boolean;
    message: string;
    channels: Array<{ channel: 'DISCORD' | 'TELEGRAM'; sent: boolean; message: string }>;
  }> {
    if (options?.recordLocalNotification !== false) {
      try {
        this.onNotification?.({ category: 'AI_BRIEFING', title, details });
      } catch {
        // Non-fatal
      }
    }
    const formatted = `[AI_BRIEFING] ${title}\n${details}`;
    const channels = await this.dispatchToChannels(formatted);
    if (channels.length === 0) {
      return {
        ok: false,
        sent: false,
        message: 'No Discord webhook URL or enabled Telegram bot credentials configured.',
        channels: [],
      };
    }
    const anySent = channels.some((c) => c.sent);
    const summary = channels.map((c) => `${c.channel}: ${c.message}`).join(' · ');
    this.log(anySent ? 'INFO' : 'WARN', 'AlertService', `AI Briefing dispatch: ${summary}`);
    return { ok: anySent, sent: anySent, message: summary, channels };
  }

  public async sendTestAlert(
    accountName: string,
    overrideDiscordUrl?: string
  ): Promise<{
    ok: boolean;
    message: string;
    channels: Array<{ channel: 'DISCORD' | 'TELEGRAM'; sent: boolean; message: string }>;
  }> {
    const payloadText = `[TEST] ApexSleeve Alert Check (${accountName})\nWebhook notification channel verified at ${new Date().toISOString()}.`;
    const channels = await this.dispatchToChannels(payloadText, overrideDiscordUrl);

    if (channels.length === 0) {
      return {
        ok: false,
        message: 'No Discord webhook URL or enabled Telegram bot credentials configured.',
        channels: [],
      };
    }

    const anySent = channels.some((c) => c.sent);
    const summary = channels.map((c) => `${c.channel}: ${c.message}`).join(' · ');
    this.log(anySent ? 'INFO' : 'WARN', 'AlertService', `Test alert (${accountName}): ${summary}`);

    return {
      ok: anySent,
      message: summary,
      channels,
    };
  }
}
