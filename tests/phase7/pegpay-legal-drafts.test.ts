import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import request from 'supertest';
import { createApp } from '../../src/api/app';
import { setupTestDb, teardownTestDb } from '../helpers/setup';
import { createMockPiClient, createMockPriceProvider } from '../helpers/factories';
import { setPiClient } from '../../src/payment/pi-client';
import { setPriceService } from '../../src/price/service';

/**
 * DRAFT PegPay legal pages (DevWright Legal, Dec 21, 2026) on BOTH the Express app and the
 * Cloudflare Worker: GET + HEAD must return 200 text/html (HEAD with empty body), the full
 * Pi prohibited-content clauses and PegPay branding must render, every
 * [BRENDEN TO CONFIRM] / [ATTORNEY REVIEW REQUIRED] marker must survive verbatim, and the
 * embedded copies must match docs/legal/*.md exactly.
 */
const repo = path.resolve(__dirname, '../..');
const TERMS_MD = fs.readFileSync(path.join(repo, 'docs/legal/terms-of-service.md'), 'utf8');
const PRIVACY_MD = fs.readFileSync(path.join(repo, 'docs/legal/privacy-policy.md'), 'utf8');

const decode = (s: string) =>
  s.replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

const markers = (md: string, kind: string) => md.match(new RegExp('\\[' + kind + '(?::[^\\]]*)?\\]', 'g')) || [];

const PROHIBITED_CLAUSES = [
  'Prohibited Content, Apps, Goods & Conduct',
  'PegPay enforces all Pi Network rules and Ecosystem guidelines',
  'Illegal goods or services',
  'Drugs and controlled substances',
  'Guns, firearms, firearm parts, ammunition, explosives, and other weapons.',
  'Malicious apps or software',
  'Stolen, counterfeit, or pirated goods',
  'Child sexual abuse material or any sexual exploitation of minors (CSAE).',
  'zero tolerance',
  'Human trafficking, sexual services, or exploitation.',
  'Gambling, betting, or lottery services involving Pi',
  'Fraudulent investment schemes, Ponzi schemes, fake giveaways',
  'Money laundering, terrorist financing, or sanctions evasion.',
  'Unauthorized sale or transfer of Pi, Pi accounts, or KYC-verified accounts.',
  'Sale of personal data or identity documents.',
  'Asking anyone for Pi login credentials, wallet passphrases, seed phrases, or private keys.',
  'Impersonating Pi Network, the Pi Core Team, or PegPay',
  "Pi's Pi-only transaction rule",
  'Enforcement.',
  'Not affiliated with Pi Network.',
];

type Hit = { status: number; ct: string; body: string; robots: string };

// Jest (CJS) cannot import the ESM Worker directly, so run it in a native Node ESM child process.
function workerHits(reqs: Array<[string, string]>): Hit[] {
  const workerPath = path.join(repo, 'cloudflare/worker.js');
  const script = [
    "const worker = (await import(" + JSON.stringify(workerPath) + ")).default;",
    "const out = [];",
    "for (const [method, p] of " + JSON.stringify(reqs) + ") {",
    "  const res = await worker.fetch(new Request('https://pegpay-app.pages.dev' + p, { method }), { DB: {} });",
    "  out.push({ status: res.status, ct: res.headers.get('content-type') || '', body: await res.text(), robots: res.headers.get('x-robots-tag') || '' });",
    "}",
    "process.stdout.write('RESULT' + JSON.stringify(out));",
  ].join("\n");
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', cwd: repo, stdio: ['ignore', 'pipe', 'ignore'] });
  return JSON.parse(stdout.slice(stdout.indexOf('RESULT') + 6));
}

const workerCache = new Map<string, Hit>();
async function workerHit(method: string, p: string): Promise<Hit> {
  const key = method + ' ' + p;
  if (!workerCache.has(key)) workerCache.set(key, workerHits([[method, p]])[0]);
  return workerCache.get(key)!;
}

describe('DRAFT PegPay legal pages — /terms & /privacy (GET + HEAD 200) on Express and Cloudflare Worker', () => {
  let app: ReturnType<typeof createApp>;

  beforeAll(() => {
    setupTestDb();
    setPiClient(createMockPiClient());
    setPriceService(createMockPriceProvider() as any);
    app = createApp();
  });

  afterAll(() => {
    teardownTestDb();
  });

  const expressHit = async (method: 'get' | 'head', p: string): Promise<Hit> => {
    const res = await request(app)[method](p);
    return {
      status: res.status,
      ct: String(res.headers['content-type'] || ''),
      body: typeof res.text === 'string' ? res.text : Buffer.isBuffer(res.body) ? res.body.toString('utf8') : '',
      robots: String(res.headers['x-robots-tag'] || ''),
    };
  };

  for (const p of ['/terms', '/privacy']) {
    it('Express GET ' + p + ' -> 200 text/html; charset=utf-8', async () => {
      const r = await expressHit('get', p);
      expect(r.status).toBe(200);
      expect(r.ct).toBe('text/html; charset=utf-8');
      expect(r.body.length).toBeGreaterThan(2000);
    });

    it('Express HEAD ' + p + ' -> 200 text/html; charset=utf-8 with empty body', async () => {
      const res = await request(app).head(p);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
      const body = typeof res.text === 'string' ? res.text : Buffer.isBuffer(res.body) ? res.body.toString('utf8') : '';
      expect(body).toBe('');
    });

    it('Worker GET ' + p + ' -> 200 text/html; charset=utf-8', async () => {
      const r = await workerHit('GET', p);
      expect(r.status).toBe(200);
      expect(r.ct).toBe('text/html; charset=utf-8');
      expect(r.body.length).toBeGreaterThan(2000);
    });

    it('Worker HEAD ' + p + ' -> 200 text/html; charset=utf-8 with empty body', async () => {
      const r = await workerHit('HEAD', p);
      expect(r.status).toBe(200);
      expect(r.ct).toBe('text/html; charset=utf-8');
      expect(r.body).toBe('');
    });

    it('Worker and Express serve byte-identical ' + p + ' HTML (no drift)', async () => {
      const e = await expressHit('get', p);
      const w = await workerHit('GET', p);
      expect(w.body).toBe(e.body);
    });

    it(p + ' trailing slash also answers GET + HEAD with 200', async () => {
      expect((await expressHit('get', p + '/')).status).toBe(200);
      expect((await request(app).head(p + '/')).status).toBe(200);
      expect((await workerHit('GET', p + '/')).status).toBe(200);
      expect((await workerHit('HEAD', p + '/')).status).toBe(200);
    });
  }

  it('renders PegPay branding, the DRAFT / DO NOT PUBLISH banner, and every prohibited-content clause on /terms', async () => {
    for (const body of [(await expressHit('get', '/terms')).body, (await workerHit('GET', '/terms')).body]) {
      const text = decode(body);
      expect(body).toContain('<title>Terms of Service — PegPay (DevWright Labs)</title>');
      expect(text).toContain('Terms of Service — PegPay');
      expect(text).toContain('DRAFT — FOR BRENDEN SHAWN NECY');
      expect(text).toContain('NOT APPROVED. DO NOT PUBLISH.');
      for (const clause of PROHIBITED_CLAUSES) expect(text).toContain(clause);
      expect(body).toContain('name="viewport"');
      expect(body).not.toContain('overflow-x:scroll');
    }
  });

  it('renders PegPay branding and the draft privacy content on /privacy', async () => {
    for (const body of [(await expressHit('get', '/privacy')).body, (await workerHit('GET', '/privacy')).body]) {
      const text = decode(body);
      expect(body).toContain('<title>Privacy Policy — PegPay (DevWright Labs)</title>');
      expect(text).toContain('Privacy Policy — PegPay');
      expect(text).toContain('NOT APPROVED. DO NOT PUBLISH.');
      expect(text).toContain('Data minimization.');
      expect(text).toContain('Pi Authentication only');
      expect(text).toContain('We do not sell merchant or customer data.');
      expect(text).toContain('PegPay is intended for merchants aged 18 or over.');
    }
  });

  it('keeps every [BRENDEN TO CONFIRM] and [ATTORNEY REVIEW REQUIRED] marker intact (none stripped or filled in)', async () => {
    const cases: Array<[string, string]> = [['/terms', TERMS_MD], ['/privacy', PRIVACY_MD]];
    for (const [p, md] of cases) {
      const tbc = markers(md, 'BRENDEN TO CONFIRM');
      const atr = markers(md, 'ATTORNEY REVIEW REQUIRED');
      expect(tbc.length).toBeGreaterThan(0);
      for (const body of [(await expressHit('get', p)).body, (await workerHit('GET', p)).body]) {
        const text = decode(body);
        for (const m of [...tbc, ...atr]) expect(text).toContain(m);
        expect((text.match(/\[BRENDEN TO CONFIRM/g) || []).length).toBe(tbc.length);
        expect((text.match(/\[ATTORNEY REVIEW REQUIRED/g) || []).length).toBe(atr.length);
        // Pending fields are visibly highlighted as draft.
        expect(body).toContain('<mark class="tbc" data-marker="brenden-to-confirm">[BRENDEN TO CONFIRM: effective date]</mark>');
        // No invented effective date in the footer.
        expect(body).not.toContain('Effective December 18, 2026');
      }
    }
  });

  it('docs/legal/*.md are the verbatim DevWright Legal drafts and the embedded copies are in sync', () => {
    expect(TERMS_MD).toContain('# Terms of Service — PegPay');
    expect(PRIVACY_MD).toContain('# Privacy Policy — PegPay');
    const out = execFileSync(process.execPath, [path.join(repo, 'scripts/sync-legal-drafts.mjs'), '--check'], { encoding: 'utf8', cwd: repo });
    expect(out).toContain('legal drafts in sync');
  });
});
