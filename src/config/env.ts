import 'dotenv/config';
import { z } from 'zod';
import { TradingModeSchema } from '../../shared/schemas/trading';

const RawEnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    TRADING_MODE: TradingModeSchema.default('PAPER'),
    SQLITE_PATH: z.string().min(1).default('./data/trading_bot.db'),
    APP_AUTH_SECRET: z.string().default(''),
    BYBIT_API_KEY: z.string().default(''),
    BYBIT_API_SECRET: z.string().default(''),
    BYBIT_RECV_WINDOW: z.coerce.number().int().min(1000).max(60000).default(5000),
    DISCORD_WEBHOOK_URL: z.string().default(''),
    TELEGRAM_BOT_TOKEN: z.string().default(''),
    TELEGRAM_CHAT_ID: z.string().default(''),
    INITIAL_PAPER_EQUITY: z.coerce.number().positive().default(25000),
    BACKTEST_RESULTS_DIR: z.string().default(''),
    BACKTEST_SYNC_URL: z.string().default(''),
    APP_URL: z.string().default('http://localhost:3000'),
  })
  .superRefine((data, ctx) => {
    if (data.TRADING_MODE !== 'PAPER') {
      if (!data.BYBIT_API_KEY.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['BYBIT_API_KEY'],
          message: `BYBIT_API_KEY is required when TRADING_MODE is ${data.TRADING_MODE}`,
        });
      }
      if (!data.BYBIT_API_SECRET.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['BYBIT_API_SECRET'],
          message: `BYBIT_API_SECRET is required when TRADING_MODE is ${data.TRADING_MODE}`,
        });
      }
    }
  });

export type AppEnv = z.infer<typeof RawEnvSchema>;

export function loadEnv(source: Record<string, string | undefined> = process.env): AppEnv {
  const parsed = RawEnvSchema.safeParse(source);
  if (!parsed.success) {
    const formatted = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'ENV'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Environment validation failed: ${formatted}`);
  }
  return parsed.data;
}

export const env: AppEnv = loadEnv();
