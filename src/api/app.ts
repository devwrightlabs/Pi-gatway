import express from 'express';
import { requestIdMiddleware } from './middleware/request-id';
import { healthRouter } from './routes/health';
import { quotesRouter } from './routes/quotes';
import { chargesRouter } from './routes/charges';
import { catalogRouter } from './routes/catalog';
import { webhooksRouter } from './routes/webhooks';
import { adminRouter } from './routes/admin';
import { errorHandler } from './errors';

export function createApp() {
  const app = express();

  // Body parsing: strict 64KB limit to reject oversized / hostile payloads
  app.use(express.json({ limit: '64kb' }));
  app.use(express.urlencoded({ extended: false, limit: '64kb' }));

  // Security headers
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  // Request ID
  app.use(requestIdMiddleware);

  // Routes
  app.use(healthRouter);
  app.use(quotesRouter);
  app.use(chargesRouter);
  app.use(catalogRouter);
  app.use(webhooksRouter);
  app.use(adminRouter);

  // 404 handler
  app.use((_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Endpoint not found' } });
  });

  // Centralized error handler (must be last, 4-arg signature)
  app.use(errorHandler);

  return app;
}
