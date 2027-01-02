import express from 'express';
import path from 'path';
import fs from 'fs';
import { requestIdMiddleware } from './middleware/request-id';
import { healthRouter } from './routes/health';
import { quotesRouter } from './routes/quotes';
import { CORS_EXPOSED_HEADERS, mergeExposedHeaders } from './quote-deprecation';
import { chargesRouter } from './routes/charges';
import { catalogRouter } from './routes/catalog';
import { webhooksRouter } from './routes/webhooks';
import { adminRouter } from './routes/admin';
import { dashboardRouter } from './routes/dashboard';
import { seedRouter } from './routes/seed';
import { legalRouter } from './routes/legal';
import { publicPagesRouter, isSpaRoute, isAssetPath, renderNotFoundHtml, withSpaRouteTitle, isMissingPublicResource, withMissingSpaResource, NOT_FOUND_ROBOTS } from './routes/public-pages';
import { featuresRouter } from './routes/features';
import { v3Router } from './routes/v3';
import { errorHandler } from './errors';
import { offlineReceiptsRouter } from './routes/offline-receipts';
import { supportRouter } from '../support/routes';
import { pirc2Router } from './routes/pirc2';
import { featureFlagsRouter } from '../features/flags/core';
import { PEGPAY_SW_JS } from '../offline/service-worker';

export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' https://sdk.minepi.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "connect-src 'self' https://socialchain.app",
  "frame-ancestors 'self' https://*.pinet.com https://*.minepi.com https://*.piappengine.com https://*.staging.piappengine.com",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

export const PERMISSIONS_POLICY = 'camera=(), microphone=(), geolocation=(), payment=()';

export function createApp() {
  const app = express();

  // Support Hub accepts size-validated screenshots (<= 250KB base64); all other routes keep strict 64KB limit
  app.use('/v1/support', express.json({ limit: '512kb' }));
  app.use('/api/v1/support', express.json({ limit: '512kb' }));
  // Body parsing: strict 64KB limit to reject oversized / hostile payloads
  app.use(express.json({ limit: '64kb' }));
  app.use(express.urlencoded({ extended: false, limit: '64kb' }));

  // Security headers
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // NOTE: No X-Frame-Options — PegPay must be embeddable in the Pi Browser
    // (PiNet). Framing is controlled solely by CSP frame-ancestors below.
    res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', PERMISSIONS_POLICY);
    next();
  });

  // /api/v1/* is an alias of /v1/* (SDK docs and external clients use both).
  app.use((req, _res, next) => {
    if (req.url === '/api/v1' || req.url.startsWith('/api/v1/') || req.url.startsWith('/api/v1?')) {
      req.url = req.url.slice('/api'.length);
    }
    next();
  });

  // CORS preflight — always answer cleanly (never 404/500).
  app.use((req, res, next) => {
    const exposedHeaders = CORS_EXPOSED_HEADERS;
    if (req.method === 'OPTIONS' || req.path === '/v1/quotes' || req.path === '/v1/quotes/') {
      res.setHeader(
        'Access-Control-Expose-Headers',
        mergeExposedHeaders(res.getHeader('Access-Control-Expose-Headers'), exposedHeaders),
      );
    }
    if (req.method === 'OPTIONS') {
      const origin = req.headers.origin;
      res.setHeader('Access-Control-Allow-Origin', origin && (origin.startsWith('https://') || origin.startsWith('http://localhost')) ? origin : '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-API-Key, Idempotency-Key, X-Payment-Proof, X-Support-Admin-Token, X-Admin-Token');
      res.setHeader('Vary', 'Origin');
      res.status(204).end();
      return;
    }
    next();
  });

  // Offline-first POS / receipt service worker (scope '/').
  app.get('/pegpay-sw.js', (_req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Service-Worker-Allowed', '/');
    res.send(PEGPAY_SW_JS);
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
  app.use(publicPagesRouter);
  app.use(featuresRouter);
  app.use(v3Router);
  app.use(offlineReceiptsRouter);
  app.use(supportRouter);
  app.use(pirc2Router);
  // Wave 1A fail-closed feature flags (/api/features, /api/admin/features)
  app.use(featureFlagsRouter);

  // Serve real WooCommerce PHP plugin file directly for download
  app.get('/downloads/pegpay-woocommerce.php', (_req, res) => {
    const pluginPath = path.resolve(__dirname, '../../integrations/woocommerce/pipeg-woocommerce-gateway.php');
    if (!fs.existsSync(pluginPath)) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'WooCommerce plugin file not found' } });
      return;
    }
    res.setHeader('Content-Type', 'application/x-httpd-php; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="pegpay-woocommerce.php"');
    res.send(fs.readFileSync(pluginPath, 'utf-8'));
  });

  // Serve the React dashboard (client/dist). Only known SPA routes get index.html;
  // unknown non-API paths return a real HTTP 404 with the styled "Page not found" view.
  const clientDist = path.resolve(__dirname, '../../client/dist');
  const serveSpa = process.env['NODE_ENV'] !== 'test';
  if (serveSpa) {
    app.use(express.static(clientDist, { index: false }));
  }
  app.get(/^(?!\/v1\/).*$/, (req, res, next) => {
    const p = req.path;
    if (p.startsWith('/v1/') || p.startsWith('/health')) return next();
    const index = path.join(clientDist, 'index.html');
    if (serveSpa && isSpaRoute(p) && fs.existsSync(index)) {
      res.setHeader('Cache-Control', 'no-cache');
      // Missing /pay/:slug or /receipt/:id: still render the friendly SPA recovery page, but as a real HTTP 404.
      if (isMissingPublicResource(p)) {
        res.setHeader('X-Robots-Tag', NOT_FOUND_ROBOTS);
        return res.status(404).type('html').send(withMissingSpaResource(fs.readFileSync(index, 'utf8'), p));
      }
      return res.status(200).type('html').send(withSpaRouteTitle(fs.readFileSync(index, 'utf8'), p));
    }
    if (serveSpa && isAssetPath(p)) {
      return res.status(404).type('text').send('Not found');
    }
    // In test env the SPA shell is not served; known SPA routes still answer 200.
    if (!serveSpa && isSpaRoute(p)) {
      return res.status(200).type('html').send('<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>PegPay</title></head><body><div id="root"></div></body></html>');
    }
    res.setHeader('X-Robots-Tag', NOT_FOUND_ROBOTS);
    return res.status(404).type('html').send(renderNotFoundHtml(p));
  });

  // 404 handler (API routes, non-GET methods)
  app.use((req, res) => {
    if ((req.method === 'GET' || req.method === 'HEAD') && !req.path.startsWith('/v1/') && req.accepts(['html', 'json']) === 'html') {
      res.setHeader('X-Robots-Tag', NOT_FOUND_ROBOTS);
      res.status(404).type('html').send(renderNotFoundHtml(req.path));
      return;
    }
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Endpoint not found' } });
  });

  // Centralized error handler (must be last, 4-arg signature)
  app.use(errorHandler);

  return app;
}
