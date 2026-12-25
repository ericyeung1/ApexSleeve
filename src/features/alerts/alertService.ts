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
    category: 'TRADE_OPEN' | 'SL_TP_HIT' | 'ERROR' | 'KILL_SWITCH' | 'RISK',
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
}
