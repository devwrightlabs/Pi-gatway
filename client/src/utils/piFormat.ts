// Shared buyer-facing display formatting.
// Pi amounts are shown exactly as stored: trailing zeros are trimmed, nothing is rounded.

const STROOPS_PER_PI = 10_000_000;

function trimFraction(whole: string, fraction: string): string {
  const frac = fraction.replace(/0+$/, '');
  return frac ? whole + '.' + frac : whole;
}

function fromStroops(stroops: number, negative: boolean): string {
  const whole = Math.floor(stroops / STROOPS_PER_PI);
  const frac = String(stroops % STROOPS_PER_PI).padStart(7, '0');
  const text = trimFraction(String(whole), frac);
  return negative && stroops !== 0 ? '-' + text : text;
}

/**
 * Exact Pi display string.
 * Strings (for example signed receipt amounts) are kept digit-for-digit.
 * Numbers are rendered at Pi's 7-decimal stroop precision, then trailing zeros are trimmed.
 * "100" stays "100"; "20.4000000" becomes "20.4"; "123.456789" stays "123.456789".
 */
export function formatExactPi(value: number | string | null | undefined): string {
  if (value === null || value === undefined) return '0';
  if (typeof value === 'string') {
    const raw = value.trim();
    const m = raw.match(/^([+-]?)(\d+)(?:\.(\d+))?$/);
    if (m) {
      const negative = m[1] === '-';
      const whole = m[2].replace(/^0+(?=\d)/, '');
      const text = trimFraction(whole, m[3] ?? '');
      return negative && /[1-9]/.test(text) ? '-' + text : text;
    }
    const n = Number(raw);
    return Number.isFinite(n) ? formatExactPi(n) : '0';
  }
  if (!Number.isFinite(value)) return '0';
  return fromStroops(Math.round(Math.abs(value) * STROOPS_PER_PI), value < 0);
}

/** Exact difference total - base, computed in integer stroops so itemized rows add up without rounding. */
export function exactPiDifference(total: number, base: number): string {
  const diff = Math.round(total * STROOPS_PER_PI) - Math.round(base * STROOPS_PER_PI);
  return fromStroops(Math.max(0, diff), false);
}

const SOURCE_NAMES: Record<string, string> = {
  gateio: 'Gate.io',
  okx: 'OKX',
  bitget: 'Bitget',
};

/** "median(gateio,okx)" -> "Gate.io · OKX". */
export function formatRateSource(source: string | null | undefined): string {
  if (!source) return '';
  const m = source.match(/^median\((.+)\)$/);
  return (m ? m[1].split(',') : [source])
    .map((s) => {
      const k = s.trim().toLowerCase();
      return SOURCE_NAMES[k] ?? s.trim();
    })
    .filter(Boolean)
    .join(' · ');
}

/** "Live Pi rate" plus the formatted source when one is known. */
export function formatLivePiRateLine(source?: string | null): string {
  const src = formatRateSource(source);
  return 'Live Pi rate' + (src ? ' · ' + src : '');
}

/** Punctuation to place after a merchant name inside a sentence, without doubling a trailing period. */
export function merchantSentenceEnd(name: string | null | undefined): string {
  return String(name ?? '').trim().endsWith('.') ? '' : '.';
}
