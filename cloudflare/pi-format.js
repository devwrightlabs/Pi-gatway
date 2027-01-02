// Shared buyer-facing display formatting for server-rendered pages.
// Mirrors client/src/utils/piFormat.ts. Pi amounts are shown exactly: trailing zeros are trimmed, nothing is rounded.

const STROOPS_PER_PI = 10000000;

function trimFraction(whole, fraction) {
  const frac = String(fraction || '').replace(/0+$/, '');
  return frac ? whole + '.' + frac : whole;
}

function formatExactPi(value) {
  if (value === null || value === undefined) return '0';
  if (typeof value === 'string') {
    const raw = value.trim();
    const m = raw.match(/^([+-]?)(\d+)(?:\.(\d+))?$/);
    if (m) {
      const negative = m[1] === '-';
      const whole = m[2].replace(/^0+(?=\d)/, '');
      const text = trimFraction(whole, m[3] || '');
      return negative && /[1-9]/.test(text) ? '-' + text : text;
    }
    const n = Number(raw);
    return Number.isFinite(n) ? formatExactPi(n) : '0';
  }
  if (!Number.isFinite(value)) return '0';
  const stroops = Math.round(Math.abs(value) * STROOPS_PER_PI);
  const whole = Math.floor(stroops / STROOPS_PER_PI);
  const frac = String(stroops % STROOPS_PER_PI).padStart(7, '0');
  const text = trimFraction(String(whole), frac);
  return value < 0 && stroops !== 0 ? '-' + text : text;
}

const SOURCE_NAMES = { gateio: 'Gate.io', okx: 'OKX', bitget: 'Bitget' };

function formatRateSource(source) {
  if (!source) return '';
  const m = String(source).match(/^median\((.+)\)$/);
  return (m ? m[1].split(',') : [source])
    .map((s) => {
      const k = String(s).trim().toLowerCase();
      return SOURCE_NAMES[k] || String(s).trim();
    })
    .filter(Boolean)
    .join(' · ');
}

function merchantSentenceEnd(name) {
  return String(name ?? '').trim().endsWith('.') ? '' : '.';
}

// Browser copy of formatRateSource, emitted into the sandbox preview inline script.
const BROWSER_FORMAT_SOURCE = [
  '  function formatSource(source) {',
  "    if (!source) return '';",
  '    var m = String(source).match(/^median\\((.+)\\)$/);',
  '    var names = (m ? m[1].split(",") : [source]).map(function (s) {',
  '      var k = String(s).trim().toLowerCase();',
  "      var labels = { gateio: 'Gate.io', okx: 'OKX', bitget: 'Bitget' };",
  '      return labels[k] || String(s).trim();',
  '    }).filter(Boolean);',
  "    return names.join(' \\u00b7 ');",
  '  }',
].join('\n');

module.exports = { formatExactPi, formatRateSource, merchantSentenceEnd, BROWSER_FORMAT_SOURCE };
