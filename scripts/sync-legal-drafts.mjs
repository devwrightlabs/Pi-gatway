#!/usr/bin/env node
// Regenerates the embedded PegPay legal drafts from docs/legal/*.md (verbatim).
//   node scripts/sync-legal-drafts.mjs          -> write src/api/routes/legal-drafts.ts + cloudflare/legal-drafts.js
//   node scripts/sync-legal-drafts.mjs --check  -> exit 1 if either generated file is stale
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const terms = fs.readFileSync(path.join(root, 'docs/legal/terms-of-service.md'), 'utf8');
const privacy = fs.readFileSync(path.join(root, 'docs/legal/privacy-policy.md'), 'utf8');
const tmpl = fs.readFileSync(path.join(root, 'scripts/legal-drafts.template.js'), 'utf8');
const body = tmpl.replace('__TERMS__', () => JSON.stringify(terms)).replace('__PRIVACY__', () => JSON.stringify(privacy)).replace(/^\n/, '');
const ts = '// @ts-nocheck\n' + body;
const js = body;
const targets = [
  ['src/api/routes/legal-drafts.ts', ts],
  ['cloudflare/legal-drafts.js', js],
];
const check = process.argv.includes('--check');
let stale = false;
for (const [rel, content] of targets) {
  const p = path.join(root, rel);
  const cur = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
  if (cur === content) continue;
  if (check) { console.error('stale: ' + rel); stale = true; }
  else { fs.writeFileSync(p, content); console.log('wrote ' + rel); }
}
if (stale) process.exit(1);
if (check) console.log('legal drafts in sync');
