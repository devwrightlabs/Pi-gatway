// Regenerates cloudflare/assets.js from the built React client (client/dist).
// Usage: npm run build && node cloudflare/build-assets.mjs
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const dist = path.join(root, 'client', 'dist');
const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.woff2': 'font/woff2' };
const assets = {};
function walk(dir) {
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) { walk(full); continue; }
    const urlPath = '/' + path.relative(dist, full).split(path.sep).join('/');
    const ext = path.extname(name);
    const binary = ['.png', '.ico', '.woff2'].includes(ext);
    assets[urlPath] = { contentType: types[ext] || 'application/octet-stream', body: binary ? fs.readFileSync(full).toString('base64') : fs.readFileSync(full, 'utf8') };
  }
}
walk(dist);
if (assets['/manifest.json']) assets['/manifest.json'].contentType = 'application/manifest+json; charset=utf-8';
const ordered = Object.fromEntries(Object.entries(assets).sort(([a], [b]) => (a === '/index.html') - (b === '/index.html') || a.localeCompare(b)));
fs.writeFileSync(path.join(root, 'cloudflare', 'assets.js'), 'export const ASSETS = ' + JSON.stringify(ordered) + ';\n');
console.log('cloudflare/assets.js written with', Object.keys(ordered).length, 'assets:', Object.keys(ordered).join(', '));

// Bundle the WooCommerce plugin so the Worker can serve /downloads/pegpay-woocommerce.php like Express.
fs.writeFileSync(path.join(root, 'cloudflare', 'woocommerce-plugin.js'), '// Generated from integrations/woocommerce/pipeg-woocommerce-gateway.php by cloudflare/build-assets.mjs\nexport const WOOCOMMERCE_PLUGIN_PHP = ' + JSON.stringify(fs.readFileSync(path.join(root, 'integrations', 'woocommerce', 'pipeg-woocommerce-gateway.php'), 'utf8')) + ';\n');
