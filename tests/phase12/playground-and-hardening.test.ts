/**
 * PegPay Creative Freedom Wave — /playground SSR parity, webhook HMAC simulator parity,
 * QR matrix generator, and Pi /v2/me timeout hardening.
 */
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { createApp } from '../../src/api/app';
import { isSpaRoute, withSpaRouteTitle } from '../../src/api/routes/public-pages';
import { resetDb } from '../../src/db';
import { buildTimestampedSignatureHeader, buildSignatureHeader, verifyTimestampedSignatureHeader, verifySignatureHeader } from '../../src/webhooks/verify';
import { verifyPiAccessTokenViaMe } from '../../src/pirc2/service';
import {
  buildLegacySignatureHeader,
  buildSampleWebhookPayload,
  buildTimestampedSignatureHeader as clientSign,
  verifyPlaygroundSignature,
  constantTimeEqualHex,
  type PlaygroundWebhookEvent,
} from '../../client/src/utils/playgroundWebhook';
import { generateQrMatrix } from '../../client/src/utils/qr';
import { buildCheckoutPreviewUrl, buildEmbedSnippet } from '../../client/src/utils/playgroundLinks';


let app: ReturnType<typeof createApp>;
beforeEach(() => {
  process.env['NODE_ENV'] = 'test';
  resetDb();
  app = createApp();
});

function assertPlaygroundHtml(html: string) {
  expect(html).toContain('<title>PegPay Playground — Checkout QR &amp; Webhook Verifier</title>');
  expect(html).toMatch(/<meta name="description" content="PegPay Playground:[^"]+" \/>/);
  expect(html).toContain('<meta property="og:title" content="PegPay Playground — Checkout QR &amp; Webhook Verifier" />');
  expect(html).toContain('<meta property="og:url" content="https://pi-gateway-app.pages.dev/playground" />');
  expect(html).toContain('<meta name="twitter:title" content="PegPay Playground — Checkout QR &amp; Webhook Verifier" />');
  expect(html).toContain('<meta name="twitter:card" content="summary_large_image" />');
  expect(html).toContain('<link rel="canonical" href="https://pi-gateway-app.pages.dev/playground" />');
  expect(html).toContain('<link rel="manifest" href="/manifest.json" />');
  expect(html).toContain('Skip to content');
}

function workerFetchAll(paths: string[]): Promise<Record<string, { status: number; text: string }>> {
  const workerUrl = path.resolve(__dirname, '../../cloudflare/worker.js');
  const script = `
    import worker from ${JSON.stringify('file://' + workerUrl)};
    const env = { DB: { prepare() { return { bind() { return this; }, async first() { return null; }, async all() { return { results: [] }; }, async run() { return { success: true }; } }; } } };
    const out = {};
    for (const p of ${JSON.stringify(paths)}) {
      const res = await worker.fetch(new Request('https://pi-gateway-app.pages.dev' + p), env, { waitUntil() {}, passThroughOnException() {} });
      out[p] = { status: res.status, text: await res.text() };
    }
    console.log(JSON.stringify(out));
  `;
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  return Promise.resolve(JSON.parse(stdout.trim().split('\n').pop() as string));
}

function expressSpaHtml(p: string): string {
  return withSpaRouteTitle(fs.readFileSync(path.resolve(__dirname, '../../client/dist/index.html'), 'utf8'), p);
}

describe('/playground SSR metadata (Express + Worker parity)', () => {
  it('Express serves /playground with HTTP 200 and unique SEO metadata', async () => {
    await request(app).get('/playground').expect(200);
    expect(isSpaRoute('/playground')).toBe(true);
    assertPlaygroundHtml(expressSpaHtml('/playground'));
  });

  it('Express lists /playground in /sitemap.xml and links it from /docs and the footer', async () => {
    const sm = await request(app).get('/sitemap.xml').expect(200);
    expect(sm.text).toContain('<loc>https://pi-gateway-app.pages.dev/playground</loc>');
    const docs = await request(app).get('/docs').expect(200);
    expect(docs.text).toContain('href="/playground"');
    const pricing = await request(app).get('/pricing').expect(200);
    expect(pricing.text).toMatch(/href="\/playground"[^>]*>Playground</);
  });

  it('Express GET /v1/rate mirrors the public live price feed', async () => {
    const a = await request(app).get('/v1/rate').expect(200);
    const b = await request(app).get('/v1/dashboard/price').expect(200);
    expect(Object.keys(a.body).sort()).toEqual(Object.keys(b.body).sort());
  });

  it('Worker serves /playground with HTTP 200, unique SEO metadata, and sitemap inclusion', async () => {
    const all = await workerFetchAll(['/playground', '/sitemap.xml', '/docs', '/v1/rate']);
    const page = all['/playground']!;
    expect(page.status).toBe(200);
    assertPlaygroundHtml(page.text);
    const sm = all['/sitemap.xml']!;
    expect(sm.status).toBe(200);
    expect(sm.text).toContain('<loc>https://pi-gateway-app.pages.dev/playground</loc>');
    const docs = all['/docs']!;
    expect(docs.text).toContain('href="/playground"');
    const rate = all['/v1/rate']!;
    expect(rate.status).toBe(200);
    expect(JSON.parse(rate.text)).toHaveProperty('piUsdRate');
  });

  it('SPA registers /playground route, title, and footer link without touching the home hero', () => {
    const appTsx = fs.readFileSync(path.resolve(__dirname, '../../client/src/App.tsx'), 'utf8');
    expect(appTsx).toContain("path === '/playground'");
    expect(appTsx).toContain('PegPay Playground — Checkout QR & Webhook Verifier');
    const site = fs.readFileSync(path.resolve(__dirname, '../../client/src/components/SitePages.tsx'), 'utf8');
    expect(site).toContain("['/playground', 'Playground']");
    const pos = fs.readFileSync(path.resolve(__dirname, '../../client/src/components/PosTab.tsx'), 'utf8');
    expect(pos).toContain('href="/playground"');
    const pg = fs.readFileSync(path.resolve(__dirname, '../../client/src/components/PlaygroundPage.tsx'), 'utf8');
    expect(pg).toContain('aria-current="page"');
    expect(pg).toContain('id="main"');
    expect(pg).toContain('Runs 100% locally in your browser — your test secret never leaves this page.');
    expect(pg).not.toContain('π');
    expect(pg).not.toMatch(/64748B/i);
  });
});

const EVENTS: PlaygroundWebhookEvent[] = ['payment.approved', 'payment.completed', 'payment.cancelled', 'charge.completed', 'charge.failed', 'charge.refunded'];

describe('Playground webhook HMAC parity with PegPay server verifier', () => {
  const secret = 'whsec_test_pegpay_demo_secret';

  it.each(EVENTS)('signs %s exactly like the server and verifies it', async (event) => {
    const body = JSON.stringify(buildSampleWebhookPayload(event, { timestampMs: 1766700000000 }), null, 2);
    expect(JSON.parse(body).event).toBe(event);
    const t = 1766700000;
    const header = await clientSign(body, secret, t);
    expect(header).toBe(buildTimestampedSignatureHeader(body, secret, t));
    expect(header).toMatch(/^t=1766700000,v1=[a-f0-9]{64}$/);
    expect(verifyTimestampedSignatureHeader(body, header, secret, 300_000, t * 1000).valid).toBe(true);
    const res = await verifyPlaygroundSignature(body, header, secret, t * 1000);
    expect(res.valid).toBe(true);
    const withName = await verifyPlaygroundSignature(body, 'X-PegPay-Signature: ' + header, secret, t * 1000);
    expect(withName.valid).toBe(true);
  });

  it('rejects a tampered body', async () => {
    const body = JSON.stringify(buildSampleWebhookPayload('payment.completed'), null, 2);
    const header = await clientSign(body, secret);
    const tampered = body.replace('"usdAmount": 8.5', '"usdAmount": 0.5');
    expect(tampered).not.toBe(body);
    const res = await verifyPlaygroundSignature(tampered, header, secret);
    expect(res.valid).toBe(false);
    expect(res.signatureValid).toBe(false);
    expect(verifyTimestampedSignatureHeader(tampered, header, secret).signatureValid).toBe(false);
  });

  it('rejects the wrong secret', async () => {
    const body = JSON.stringify(buildSampleWebhookPayload('payment.approved'));
    const header = await clientSign(body, secret);
    const res = await verifyPlaygroundSignature(body, header, 'whsec_wrong_secret');
    expect(res.valid).toBe(false);
    expect(res.reason).toBe('HMAC-SHA256 signature mismatch');
  });

  it('rejects stale timestamps outside the ±5 minute replay window', async () => {
    const body = JSON.stringify(buildSampleWebhookPayload('payment.cancelled'));
    const t = Math.floor(Date.now() / 1000) - 600;
    const header = await clientSign(body, secret, t);
    const res = await verifyPlaygroundSignature(body, header, secret);
    expect(res.signatureValid).toBe(true);
    expect(res.valid).toBe(false);
    expect(res.reason).toMatch(/replay window/);
  });

  it('supports the legacy sha256= header and rejects malformed headers', async () => {
    const body = '{"event":"charge.completed"}';
    const legacy = await buildLegacySignatureHeader(body, secret);
    expect(legacy).toBe(buildSignatureHeader(body, secret));
    expect(verifySignatureHeader(body, legacy, secret)).toBe(true);
    expect((await verifyPlaygroundSignature(body, legacy, secret)).valid).toBe(true);
    const bad = await verifyPlaygroundSignature(body, 't=abc,v1=zz', secret);
    expect(bad.valid).toBe(false);
    expect(bad.format).toBe('malformed');
  });

  it('constant-time compare matches only identical hex digests', () => {
    const a = crypto.createHmac('sha256', secret).update('x').digest('hex');
    expect(constantTimeEqualHex(a, a.toUpperCase())).toBe(true);
    expect(constantTimeEqualHex(a, a.slice(0, -1) + (a.endsWith('0') ? '1' : '0'))).toBe(false);
    expect(constantTimeEqualHex(a, a.slice(0, 10))).toBe(false);
  });
});

describe('QR matrix generator for PegPay checkout URLs', () => {
  const url = buildCheckoutPreviewUrl('https://pi-gateway-app.pages.dev', 'Demo Coffee Co.', 'Iced Latte + Pastry', 8.5);

  it('encodes a shareable checkout preview URL', () => {
    expect(url.startsWith('https://pi-gateway-app.pages.dev/checkout?')).toBe(true);
    expect(url).toContain('usd=8.50');
    expect(new URL(url).searchParams.get('merchant')).toBe('Demo Coffee Co.');
  });

  it('produces a square module grid with valid finder patterns and timing', () => {
    const m = generateQrMatrix(url);
    const n = m.length;
    expect(n).toBeGreaterThanOrEqual(21);
    expect((n - 17) % 4).toBe(0);
    for (const row of m) expect(row.length).toBe(n);
    const finderOk = (r0: number, c0: number) => {
      for (let r = 0; r < 7; r++) for (let c = 0; c < 7; c++) {
        const edge = r === 0 || r === 6 || c === 0 || c === 6;
        const inner = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        if (m[r0 + r]![c0 + c] !== (edge || inner)) return false;
      }
      return true;
    };
    expect(finderOk(0, 0)).toBe(true);
    expect(finderOk(0, n - 7)).toBe(true);
    expect(finderOk(n - 7, 0)).toBe(true);
    for (let i = 8; i < n - 8; i++) {
      expect(m[6]![i]).toBe(i % 2 === 0);
      expect(m[i]![6]).toBe(i % 2 === 0);
    }
    expect(m[n - 8]![8]).toBe(true); // dark module
  });

  it('is deterministic and changes when the checkout URL changes', () => {
    const a = generateQrMatrix(url);
    const b = generateQrMatrix(url);
    expect(a).toEqual(b);
    const c = generateQrMatrix(buildCheckoutPreviewUrl('https://pi-gateway-app.pages.dev', 'Other Shop', 'Tea', 3));
    expect(JSON.stringify(c)).not.toBe(JSON.stringify(a));
  });

  it('embed snippets use the real Drop-in SDK pattern with the item and USD amount', () => {
    for (const f of ['html', 'react', 'vanilla'] as const) {
      const s = buildEmbedSnippet(f, 'Demo Coffee Co.', 'Iced Latte + Pastry', 8.5);
      expect(s).toContain('https://pi-gateway-app.pages.dev/sdk/v1/pegpay.js');
      expect(s).toMatch(/PegPay(\?\.)?\.?init\(\{ publishableKey: 'pk_test_YOUR_PUBLISHABLE_KEY' \}\)/);
      expect(s).toContain('mountButton(');
      expect(s).toContain('usdAmount: 8.50');
      expect(s).toContain('Demo Coffee Co. — Iced Latte + Pastry');
      expect(s).not.toContain('π');
    }
  });
});

describe('verifyPiAccessTokenViaMe timeout hardening', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  it('passes an AbortSignal to GET /v2/me and returns the verified identity', async () => {
    let seen: RequestInit | undefined;
    global.fetch = (async (_url: unknown, init?: RequestInit) => {
      seen = init;
      return new Response(JSON.stringify({ uid: 'uid-1', username: 'alice' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
    const id = await verifyPiAccessTokenViaMe('tok', { PI_API_BASE: 'https://api.example.test' } as never);
    expect(id).toEqual({ uid: 'uid-1', username: 'alice' });
    expect(seen?.signal).toBeInstanceOf(AbortSignal);
  });

  it('fails closed (null) when the upstream Pi Platform request aborts', async () => {
    global.fetch = (async () => {
      throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    }) as typeof fetch;
    await expect(verifyPiAccessTokenViaMe('tok', { PI_API_BASE: 'https://api.example.test' } as never)).resolves.toBeNull();
  });

  it('source uses AbortSignal.timeout(5000) in both Express and Worker verifiers', () => {
    const svc = fs.readFileSync(path.resolve(__dirname, '../../src/pirc2/service.ts'), 'utf8');
    const worker = fs.readFileSync(path.resolve(__dirname, '../../cloudflare/pirc2.js'), 'utf8');
    expect(svc).toContain('AbortSignal.timeout(5000)');
    expect(worker).toContain('signal: typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(5000) : undefined');
  });
});
