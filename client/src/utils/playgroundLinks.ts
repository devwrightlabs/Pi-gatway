/** PegPay Playground — checkout preview link + embed snippet builders (real Drop-in SDK pattern). */

export const PEGPAY_SDK_URL = 'https://pi-gateway-app.pages.dev/sdk/v1/pegpay.js';
export const PLAYGROUND_DEFAULT_MERCHANT = 'Demo Coffee Co.';
export const PLAYGROUND_DEFAULT_ITEM = 'Iced Latte + Pastry';
export const PLAYGROUND_DEFAULT_USD = '8.50';
export const QUOTE_TTL_SECONDS = 90;

export type EmbedFlavor = 'html' | 'react' | 'vanilla';

/** Shareable checkout preview URL on the current origin (falls back to the public PegPay origin). */
export function buildCheckoutPreviewUrl(origin: string, merchant: string, item: string, usd: number): string {
  const base = (origin || 'https://pi-gateway-app.pages.dev').replace(/\/+$/, '');
  const q = new URLSearchParams();
  q.set('merchant', merchant.trim() || PLAYGROUND_DEFAULT_MERCHANT);
  q.set('item', item.trim() || PLAYGROUND_DEFAULT_ITEM);
  q.set('usd', usd.toFixed(2));
  q.set('preview', 'playground');
  return base + '/checkout?' + q.toString();
}

function jsString(value: string): string {
  return JSON.stringify(String(value)).slice(1, -1)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function jsxAttr(value: string): string {
  return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function buildEmbedSnippet(flavor: EmbedFlavor, merchant: string, item: string, usd: number): string {
  const memo = jsString((merchant.trim() || PLAYGROUND_DEFAULT_MERCHANT) + ' — ' + (item.trim() || PLAYGROUND_DEFAULT_ITEM));
  const amount = (isFinite(usd) && usd > 0 ? usd : 8.5).toFixed(2);
  if (flavor === 'react') {
    return [
      "import { useEffect, useRef } from 'react';",
      '',
      "const SDK_URL = '" + PEGPAY_SDK_URL + "';",
      '',
      'declare global {',
      '  interface Window {',
      '    PegPay?: {',
      '      init: (opts: { publishableKey: string }) => void;',
      "      mountButton: (target: string | HTMLElement, opts: { usdAmount: number; memo?: string }) => HTMLButtonElement;",
      '    };',
      '  }',
      '}',
      '',
      'export function PegPayCheckout() {',
      '  const ref = useRef<HTMLDivElement>(null);',
      '  useEffect(() => {',
      '    const mount = () => {',
      "      window.PegPay?.init({ publishableKey: 'pk_test_YOUR_PUBLISHABLE_KEY' });",
      '      if (ref.current) {',
      '        window.PegPay?.mountButton(ref.current, {',
      '          usdAmount: ' + amount + ',',
      '          memo: "' + memo + '",',
      '        });',
      '      }',
      '    };',
      '    let script = Array.from(document.scripts).find((el) => el.src === SDK_URL);',
      '    if (window.PegPay) {',
      '      mount();',
      '      return;',
      '    }',
      '    if (!script) {',
      "      script = document.createElement('script');",
      '      script.src = SDK_URL;',
      '      script.async = true;',
      '      document.head.appendChild(script);',
      '    }',
      "    script.addEventListener('load', mount);",
      "    return () => script?.removeEventListener('load', mount);",
      '  }, []);',
      '  return <div ref={ref} id="pegpay-checkout" aria-label="' + jsxAttr(item.trim() || PLAYGROUND_DEFAULT_ITEM) + '" />;',
      '}',
    ].join('\n');
  }
  if (flavor === 'vanilla') {
    return [
      "(function () {",
      "  var s = document.createElement('script');",
      "  s.src = '" + PEGPAY_SDK_URL + "';",
      '  s.onload = function () {',
      "    PegPay.init({ publishableKey: 'pk_test_YOUR_PUBLISHABLE_KEY' });",
      "    PegPay.mountButton('#pegpay-checkout', { usdAmount: " + amount + ', memo: "' + memo + '" });',
      '  };',
      '  document.head.appendChild(s);',
      '})();',
      '',
      '// Add <div id="pegpay-checkout"></div> where the Pay with Pi button should appear.',
    ].join('\n');
  }
  return [
    '<script src="' + PEGPAY_SDK_URL + '"><' + '/script>',
    '<div id="pegpay-checkout"></div>',
    "<script>PegPay.init({ publishableKey: 'pk_test_YOUR_PUBLISHABLE_KEY' });",
    "  PegPay.mountButton('#pegpay-checkout', { usdAmount: " + amount + ', memo: "' + memo + '" });',
    '<' + '/script>',
  ].join('\n');
}

/** Server-equivalent ceiling to micro-Pi (6 decimals). */
function decimalToScaled(value: number, scale: number): bigint {
  let s = String(value);
  if (/e/i.test(s)) s = Number(value).toFixed(scale + 6);
  const parts = s.split('.');
  const whole = parts[0] ?? '';
  const fraction = parts[1] ?? '';
  const padded = (fraction + '0'.repeat(scale)).slice(0, scale);
  const n = BigInt(whole || '0') * 10n ** BigInt(scale) + BigInt(padded || '0');
  return fraction.length > scale && Number(fraction[scale]) >= 5 ? n + 1n : n;
}

export function ceilMicroPi(usd: number, rate: number, buffer: number): number {
  const scaledRate = Number.isFinite(rate) && rate > 0 ? decimalToScaled(rate, 12) : 0n;
  if (!Number.isFinite(usd) || usd < 0 || scaledRate <= 0n || !Number.isFinite(buffer) || buffer < 0) {
    const cents = Math.round(usd * 100);
    const micro = (cents / 100) * (1 + buffer) / rate * 1_000_000;
    return Math.ceil(Math.round(micro * 1e6) / 1e6) / 1_000_000;
  }
  const cents = decimalToScaled(usd, 2);
  const buf = decimalToScaled(buffer, 6);
  const numerator = cents * (1_000_000n + buf) * 1_000_000_000_000n;
  const denominator = 100n * scaledRate;
  const micro = (numerator + denominator - 1n) / denominator;
  return Number(micro / 1_000_000n) + Number(micro % 1_000_000n) / 1_000_000;
}
