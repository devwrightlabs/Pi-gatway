import { createApp } from './api/app';
import { getConfig } from './config';
import { getDb } from './db';
import { drainWebhookQueue } from './webhooks/delivery';
import { expireStaleQuotes } from './pegging/quotes';
import { logger } from './logger';

async function main() {
  const cfg = getConfig();

  // Initialize DB (applies schema)
  const db = getDb();
  logger.info({ dbPath: cfg.DATABASE_PATH }, 'Database initialized');

  const app = createApp();

  // Background job: expire stale quotes every 30s
  setInterval(() => {
    const n = expireStaleQuotes();
    if (n > 0) logger.info({ expired: n }, 'expired stale quotes');
  }, 30_000);

  // Background job: drain webhook retry queue every 60s
  setInterval(() => {
    drainWebhookQueue().catch((e) => logger.error({ err: e }, 'webhook drain error'));
  }, 60_000);

  const server = app.listen(cfg.PORT, '0.0.0.0', () => {
    logger.info(
      { port: cfg.PORT, env: cfg.NODE_ENV, testnet: cfg.PI_TESTNET },
      'PegPay server started',
    );
  });

  // Graceful shutdown
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      logger.info({ signal }, 'Shutting down');
      server.close(() => {
        db.close();
        process.exit(0);
      });
    });
  }
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
