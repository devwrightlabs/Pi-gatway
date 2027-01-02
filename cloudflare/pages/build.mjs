// Usage: node cloudflare/pages/build.mjs <maintenance|restore> <output-directory> [--prebuilt]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ASSETS } from '../assets.js';
import { PEGPAY_SW_JS } from '../pegpay-sw-source.js';
import { API_PREFIXES, MAINTENANCE_HTML, UNAVAILABLE_BODY } from './shared.mjs';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const markerFor = (out) => out + '.pegpay-pages-package';

function decodeAsset(asset) {
  const binary = /^(image\/(png|x-icon|vnd\.microsoft\.icon)|font\/woff2?|application\/octet-stream)/.test(asset.contentType);
  return binary ? Buffer.from(asset.body, 'base64') : Buffer.from(asset.body);
}

function listFiles(dir, prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix + '/' + entry.name;
    if (entry.isDirectory()) out.push(...listFiles(path.join(dir, entry.name), rel));
    else if (entry.isFile()) out.push(rel);
    else throw new Error('Unsupported file: ' + rel);
  }
  return out.sort();
}

function verifyCurrentBuild() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pegpay-pages-build-'));
  try {
    execFileSync('npm', ['--prefix', 'client', 'run', 'build', '--', '--outDir', tmp, '--emptyOutDir'], {
      cwd: root, stdio: 'inherit'
    });
    const files = listFiles(tmp);
    const expected = Object.keys(ASSETS).sort();
    if (JSON.stringify(files) !== JSON.stringify(expected)) {
      throw new Error('cloudflare/assets.js file list differs from the current client build. Run npm run build && node cloudflare/build-assets.mjs.');
    }
    for (const file of files) {
      if (!fs.readFileSync(path.join(tmp, file)).equals(decodeAsset(ASSETS[file]))) {
        throw new Error('cloudflare/assets.js is stale for ' + file + '. Run npm run build && node cloudflare/build-assets.mjs.');
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function bundleProxy() {
  const shared = fs.readFileSync(new URL('./shared.mjs', import.meta.url), 'utf8');
  const proxy = fs.readFileSync(new URL('./proxy.mjs', import.meta.url), 'utf8');
  const stripImport = proxy.replace(/^import\s+[\s\S]*?\s+from\s+["']\.\/shared\.mjs["'];\s*/, '');
  if (stripImport === proxy) throw new Error('Could not bundle Pages proxy');
  return (shared + '\n' + stripImport).replace(/^export (const|function) /gm, '$1 ');
}

function maintenanceServiceWorker() {
  // Keep existing offline behavior, but do not cache static maintenance responses.
  return [
    '/* Do not cache static maintenance responses. */',
    '(() => {',
    '  const originalPut = Cache.prototype.put;',
    '  Cache.prototype.put = async function(request, response) {',
    "    if (response.headers.get('X-PegPay-Maintenance') === '1') return;",
    "    const type = response.headers.get('Content-Type') || '';",
    "    if (type.includes('text/html') || type.includes('application/json')) {",
    '      const text = await response.clone().text();',
    "      if (text.includes('<meta name=\"pegpay-maintenance\" content=\"true\">') || text.includes('\"SERVICE_UNAVAILABLE\"')) return;",
    '    }',
    '    return originalPut.call(this, request, response);',
    '  };',
    '})();',
    PEGPAY_SW_JS
  ].join('\n');
}

export function buildPages(mode, output, { prebuilt = false } = {}) {
  if (mode !== 'maintenance' && mode !== 'restore') throw new Error('Mode must be maintenance or restore');
  if (!output) throw new Error('Output directory is required');
  const out = path.resolve(output);
  if (out === root || root.startsWith(out + path.sep) || [path.join(root, 'cloudflare'), path.join(root, 'client'), path.join(root, 'src')].some(p => out === p || out.startsWith(p + path.sep))) {
    throw new Error('Unsafe output directory: ' + out);
  }
  if (fs.existsSync(out)) {
    if (!fs.lstatSync(out).isDirectory() || (fs.readdirSync(out).length && !fs.existsSync(markerFor(out)))) {
      throw new Error('Refusing to overwrite existing directory: ' + out);
    }
  }
  if (!ASSETS['/index.html'] || !ASSETS['/pi-app-validation.txt']) throw new Error('Current client assets are missing');
  const index = ASSETS['/index.html'].body;
  if (/\$|USD|π|Dollar-Pegged/.test(index) || /LyTei6wB/.test(index + Object.keys(ASSETS).join('\n'))) {
    throw new Error('Current client index or asset list contains stale or non-Pi content');
  }

  if (mode === 'restore' && !prebuilt) verifyCurrentBuild();

  const rootStaticFiles = Object.entries(ASSETS).filter(([name, asset]) =>
    !name.startsWith('/assets/') &&
    (asset.contentType.startsWith('image/') || name === '/manifest.json' || name === '/manifest.webmanifest')
  );
  const files = new Map();
  const put = (name, content) => files.set(name.replace(/^\//, ''), content);

  if (mode === 'maintenance') {
    put('index.html', MAINTENANCE_HTML);
    put('pi-app-validation.txt', decodeAsset(ASSETS['/pi-app-validation.txt']));
    put('assets/404.html', MAINTENANCE_HTML);
    put('pegpay-sw.js', maintenanceServiceWorker());
  } else {
    for (const [name, asset] of Object.entries(ASSETS)) {
      const normalized = path.posix.normalize(name);
      if (!name.startsWith('/') || normalized !== name || name.includes('..')) throw new Error('Invalid asset path: ' + name);
      put(name, decodeAsset(asset));
    }
    // Missing or superseded assets must return 404 instead of the HTML application shell.
    put('assets/404.html', '<!doctype html><title>Not found</title><p>Not found</p>');
    put('_worker.js', bundleProxy());
    const hasBuiltAssets = Object.keys(ASSETS).some((name) => name.startsWith('/assets/'));
    const exclude = [
      ...(hasBuiltAssets ? ['/assets/*'] : []),
      ...rootStaticFiles.map(([name]) => name)
    ];
    const routes = { version: 1, include: ['/*'], exclude };
    if (routes.include.length + routes.exclude.length > 100) {
      throw new Error('Pages _routes.json exceeds the limit of 100 combined include and exclude rules');
    }
    put('_routes.json', JSON.stringify(routes, null, 2) + '\n');
  }

  put('maintenance-error.json', UNAVAILABLE_BODY + '\n');
  const redirects = [];
  for (const prefix of API_PREFIXES) redirects.push(prefix + ' /maintenance-error.json 200');
  for (const prefix of API_PREFIXES) {
    if (!prefix.endsWith('.json') && !prefix.endsWith('.yaml')) redirects.push(prefix + '/* /maintenance-error.json 200');
  }
  redirects.push('/* /index.html 200');
  if (mode === 'maintenance') {
    // Nested assets/404.html returns 404 for removed scripts instead of the HTML shell.
    redirects.pop();
  }
  put('_redirects', redirects.join('\n') + '\n');

  const lines = [
    '/*',
    '  Cache-Control: no-store',
    '  X-Content-Type-Options: nosniff',
    "  Content-Security-Policy: frame-ancestors 'self' https://*.pinet.com https://*.minepi.com https://*.piappengine.com https://*.staging.piappengine.com"
  ];
  if (mode === 'maintenance') {
    lines.push('  X-PegPay-Maintenance: 1', '  X-Robots-Tag: noindex', '  Retry-After: 60');
  } else {
    lines.push(
      '',
      '/assets/*',
      '  ! Cache-Control',
      '  Cache-Control: public, max-age=31536000, immutable'
    );
    for (const [name, asset] of rootStaticFiles) {
      lines.push('', name, '  Content-Type: ' + asset.contentType);
    }
  }
  put('_headers', lines.join('\n') + '\n');


  if (fs.existsSync(out)) fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  for (const [name, content] of files) {
    const dest = path.join(out, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  }
  fs.writeFileSync(markerFor(out), mode + '\n');
  return { out, files: [...files.keys()].sort() };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [mode, output, flag, ...extra] = process.argv.slice(2);
  if (extra.length || (flag && flag !== '--prebuilt')) {
    console.error('Usage: node cloudflare/pages/build.mjs <maintenance|restore> <output-directory> [--prebuilt]');
    process.exit(1);
  }
  try {
    const result = buildPages(mode, output, { prebuilt: flag === '--prebuilt' });
    console.log(mode + ' Pages package written to ' + result.out);
    console.log(result.files.join('\n'));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
