// Quote fields usdAmount and piUsdRate deprecated on 2027-01-02 00:00 UTC.
// Keep in sync with QUOTE_DEPRECATION_UNIX_SECONDS in cloudflare/worker.js.
export const QUOTE_DEPRECATION_UNIX_SECONDS = 1798848000;

export const QUOTE_DEPRECATION_HEADERS = {
  Deprecation: '@' + String(QUOTE_DEPRECATION_UNIX_SECONDS),
  Link: '<https://pi-gateway-app.pages.dev/docs#quotes>; rel="deprecation"',
  Warning: '299 - "usdAmount and piUsdRate are deprecated; piAmount is the source of truth."',
};

export const CORS_EXPOSED_HEADERS = 'X-Payment-Required, X-Payment-Settled, WWW-Authenticate, Deprecation, Link, Warning';

export function mergeExposedHeaders(existing: unknown, additional: string): string {
  const result: string[] = [];
  const seen = new Set<string>();
  const current = Array.isArray(existing) ? existing.join(',') : typeof existing === 'string' ? existing : '';
  for (const header of (current + ',' + additional).split(',')) {
    const name = header.trim();
    if (name && !seen.has(name.toLowerCase())) {
      seen.add(name.toLowerCase());
      result.push(name);
    }
  }
  return result.join(', ');
}
