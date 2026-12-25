import { z } from 'zod';

const csvNumbers = (s: string) => s.split(',').map(Number);

const schema = z.object({
  PORT: z.string().default('3000').transform(Number),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  DATABASE_PATH: z.string().default('./pipeg.db'),

  PI_PRICE_SOURCE: z.enum(['coingecko', 'mock']).default('coingecko'),
  PI_PRICE_COINGECKO_BASE_URL: z.string().default('https://api.coingecko.com/api/v3'),
  PI_PRICE_COINGECKO_API_KEY: z.string().default(''),
  PI_PRICE_MAX_AGE_SECONDS: z.string().default('120').transform(Number),
  PI_PRICE_FETCH_TIMEOUT_MS: z.string().default('5000').transform(Number),
  PI_PRICE_RETRY_ATTEMPTS: z.string().default('3').transform(Number),
  PI_PRICE_RETRY_BASE_DELAY_MS: z.string().default('500').transform(Number),
  PI_PRICE_CIRCUIT_BREAKER_THRESHOLD: z.string().default('5').transform(Number),
  PI_PRICE_CIRCUIT_BREAKER_RESET_MS: z.string().default('60000').transform(Number),

  DEFAULT_BUFFER: z.string().default('0.02').transform(Number),
  QUOTE_TTL_SECONDS: z.string().default('90').transform(Number),

  PAYMENT_AMOUNT_TOLERANCE: z.string().default('0.0001').transform(Number),

  PI_API_KEY: z.string().default(''),
  PI_API_BASE_URL: z.string().default('https://api.minepi.com'),
  PI_TESTNET: z.string().default('true').transform((v) => v === 'true'),

  PEGPAY_VAULT_KEY: z.string().default(''),
  SESSION_SECRET: z.string().default(''),

  OPERATOR_ADMIN_KEY: z.string().default(''),

  WEBHOOK_RETRY_INTERVALS_MS: z
    .string()
    .default('5000,30000,120000,600000,3600000')
    .transform(csvNumbers),
  WEBHOOK_DELIVERY_TIMEOUT_MS: z.string().default('10000').transform(Number),

  RATE_LIMIT_WINDOW_MS: z.string().default('60000').transform(Number),
  RATE_LIMIT_STANDARD_RPM: z.string().default('60').transform(Number),
  RATE_LIMIT_PREMIUM_RPM: z.string().default('300').transform(Number),
});

export type Config = z.infer<typeof schema>;

let _config: Config | null = null;

export function getConfig(): Config {
  if (_config) return _config;
  const result = schema.safeParse(process.env);
  if (!result.success) {
    console.error('[config] Invalid configuration:', JSON.stringify(result.error.format(), null, 2));
    process.exit(1);
  }
  _config = result.data;
  return _config;
}

export function resetConfig(): void {
  _config = null;
}
