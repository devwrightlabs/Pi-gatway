import express from 'express';
import path from 'path';
import { requestIdMiddleware } from './middleware/request-id';
import { healthRouter } from './routes/health';
import { quotesRouter } from './routes/quotes';
import { chargesRouter } from './routes/charges';
import { catalogRouter } from './routes/catalog';
import { webhooksRouter } from './routes/webhooks';
import { adminRouter } from './routes/admin';
import { dashboardRouter } from './routes/dashboard';
import { seedRouter } from './routes/seed';
import { legalRouter } from './routes/legal';
import { featuresRouter } from './routes/features';
import { v3Router } from './routes/v3';
import { errorHandler } from './errors';

export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' https://sdk.minepi.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self' https://socialchain.app",
  "frame-ancestors 'self' https://*.pinet.com https://*.minepi.com",
].join('; ');

export function createApp() {
  const app = express();

  // Body parsing: strict 64KB limit to reject oversized / hostile payloads
  app.use(express.json({ limit: '64kb' }));
  app.use(express.urlencoded({ extended: false, limit: '64kb' }));

  // Security headers
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // NOTE: No X-Frame-Options — Pi Gateway must be embeddable in the Pi Browser
    // (PiNet). Framing is controlled solely by CSP frame-ancestors below.
    res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  // Request ID
  app.use(requestIdMiddleware);

  // Routes
  app.use(dashboardRouter);
  app.use(seedRouter);
  app.use(healthRouter);
  app.use(quotesRouter);
  app.use(chargesRouter);
  app.use(catalogRouter);
  app.use(webhooksRouter);
  app.use(adminRouter);
  app.use(legalRouter);
  app.use(featuresRouter);
  app.use(v3Router);

  // Serve the React dashboard (client/dist) — skip in test env
  if (process.env['NODE_ENV'] !== 'test') {
    const clientDist = path.resolve(__dirname, '../../client/dist');
    app.use(express.static(clientDist));
    // SPA fallback: return index.html for all non-API, non-asset GET requests
    app.get(/^(?!\/v1\/).*$/, (_req, res) => {
      const index = path.join(clientDist, 'index.html');
      res.sendFile(index, (err) => {
        if (err) {
          res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Endpoint not found' } });
        }
      });
    });
  }

  // 404 handler (API routes only or when client not built)
  app.use((_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Endpoint not found' } });
  });

  // Centralized error handler (must be last, 4-arg signature)
  app.use(errorHandler);

  return app;
}
