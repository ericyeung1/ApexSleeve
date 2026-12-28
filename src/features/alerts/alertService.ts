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

export class AlertService {
  constructor(
    private readonly getDiscordWebhookUrl: () => string,
    private readonly telegramBotToken: string,
    private readonly telegramChatId: string,
    private readonly log: (
      level: 'INFO' | 'WARN' | 'ERROR',
      component: string,
      message: string
    ) => void
  ) {}

  public async sendAlert(
    category: 'TRADE_OPEN' | 'SL_TP_HIT' | 'ERROR' | 'KILL_SWITCH' | 'RISK' | 'DAILY_DIGEST',
    title: string,
    details: string
  ): Promise<void> {
    const discordUrl = this.getDiscordWebhookUrl().trim();
    const formatted = `[${category}] ${title}\n${details}`;

    if (discordUrl) {
      const check = validateWebhookUrl(discordUrl);
      if (!check.valid) {
        this.log('WARN', 'AlertService', `Skipped Discord webhook: ${check.reason ?? 'invalid'}`);
      } else {
        try {
          await fetch(discordUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: formatted }),
            signal: AbortSignal.timeout(5000),
          });
        } catch (err) {
          this.log(
            'WARN',
            'AlertService',
            `Discord webhook failed: ${err instanceof Error ? err.message : 'unknown error'}`
          );
        }
      }
    }

    if (this.telegramBotToken.trim() && this.telegramChatId.trim()) {
      const telegramUrl = `https://api.telegram.org/bot${encodeURIComponent(
        this.telegramBotToken
      )}/sendMessage`;
      try {
        await fetch(telegramUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: this.telegramChatId,
            text: formatted,
          }),
          signal: AbortSignal.timeout(5000),
        });
      } catch (err) {
        this.log(
          'WARN',
          'AlertService',
          `Telegram alert failed: ${err instanceof Error ? err.message : 'unknown error'}`
        );
      }
    }
  }

  public async sendTestAlert(
    accountName: string,
    overrideDiscordUrl?: string
  ): Promise<{
    ok: boolean;
    message: string;
    channels: Array<{ channel: 'DISCORD' | 'TELEGRAM'; sent: boolean; message: string }>;
  }> {
    const discordUrl = (overrideDiscordUrl !== undefined ? overrideDiscordUrl : this.getDiscordWebhookUrl()).trim();
    const hasTelegram = Boolean(this.telegramBotToken.trim() && this.telegramChatId.trim());
    const channels: Array<{ channel: 'DISCORD' | 'TELEGRAM'; sent: boolean; message: string }> = [];
    const payloadText = `[TEST] ApexSleeve Alert Check (${accountName})\nWebhook notification channel verified at ${new Date().toISOString()}.`;

    if (discordUrl) {
      const check = validateWebhookUrl(discordUrl);
      if (!check.valid) {
        channels.push({
          channel: 'DISCORD',
          sent: false,
          message: check.reason ?? 'Invalid Discord webhook URL',
        });
      } else {
        try {
          const res = await fetch(discordUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: payloadText }),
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
          channels.push({
            channel: 'DISCORD',
            sent: false,
            message: `Discord request failed: ${err instanceof Error ? err.message : 'network error'}`,
          });
        }
      }
    }

    if (hasTelegram) {
      const telegramUrl = `https://api.telegram.org/bot${encodeURIComponent(
        this.telegramBotToken
      )}/sendMessage`;
      try {
        const res = await fetch(telegramUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: this.telegramChatId,
            text: payloadText,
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
        channels.push({
          channel: 'TELEGRAM',
          sent: false,
          message: `Telegram request failed: ${err instanceof Error ? err.message : 'network error'}`,
        });
      }
    }

    if (channels.length === 0) {
      return {
        ok: false,
        message: 'No Discord webhook URL or Telegram bot credentials configured.',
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
