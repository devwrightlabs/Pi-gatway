/**
 * Pure TypeScript QR Code (Version 1-16, Byte mode, ECC Level L) matrix generator.
 * Zero external API or library dependencies — renders crisp inline SVG QR codes.
 */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree: number): number[] {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], GF_EXP[i]);
    }
    poly = next;
  }
  return poly;
}

function rsComputeRemainder(data: number[], ecCount: number): number[] {
  const gen = rsGeneratorPoly(ecCount);
  const res = new Array(ecCount).fill(0);
  for (const byte of data) {
    const factor = byte ^ res[0];
    res.shift();
    res.push(0);
    if (factor !== 0) {
      for (let i = 0; i < ecCount; i++) {
        res[i] ^= gfMul(gen[i + 1], factor);
      }
    }
  }
  return res;
}

interface VersionSpec {
  version: number;
  size: number;
  totalCodewords: number;
  ecPerBlock: number;
  blocks: number;
  align: number[];
}

// ECC Level L specs for Versions 1-16. Versions 7+ carry 18-bit version info.
// Signed PegPay paid-receipt codes are ~350 chars, which needs Version 12+.
const SPECS: VersionSpec[] = [
  { version: 1, size: 21, totalCodewords: 26, ecPerBlock: 7, blocks: 1, align: [] },
  { version: 2, size: 25, totalCodewords: 44, ecPerBlock: 10, blocks: 1, align: [6, 18] },
  { version: 3, size: 29, totalCodewords: 70, ecPerBlock: 15, blocks: 1, align: [6, 22] },
  { version: 4, size: 33, totalCodewords: 100, ecPerBlock: 20, blocks: 1, align: [6, 26] },
  { version: 5, size: 37, totalCodewords: 134, ecPerBlock: 26, blocks: 1, align: [6, 30] },
  { version: 6, size: 41, totalCodewords: 172, ecPerBlock: 18, blocks: 2, align: [6, 34] },
  { version: 7, size: 45, totalCodewords: 196, ecPerBlock: 20, blocks: 2, align: [6, 22, 38] },
  { version: 8, size: 49, totalCodewords: 242, ecPerBlock: 24, blocks: 2, align: [6, 24, 42] },
  { version: 9, size: 53, totalCodewords: 292, ecPerBlock: 30, blocks: 2, align: [6, 26, 46] },
  { version: 10, size: 57, totalCodewords: 346, ecPerBlock: 18, blocks: 4, align: [6, 28, 50] },
  { version: 11, size: 61, totalCodewords: 404, ecPerBlock: 20, blocks: 4, align: [6, 30, 54] },
  { version: 12, size: 65, totalCodewords: 466, ecPerBlock: 24, blocks: 4, align: [6, 32, 58] },
  { version: 13, size: 69, totalCodewords: 532, ecPerBlock: 26, blocks: 4, align: [6, 34, 62] },
  { version: 14, size: 73, totalCodewords: 581, ecPerBlock: 30, blocks: 4, align: [6, 26, 46, 66] },
  { version: 15, size: 77, totalCodewords: 655, ecPerBlock: 22, blocks: 6, align: [6, 26, 48, 70] },
  { version: 16, size: 81, totalCodewords: 733, ecPerBlock: 24, blocks: 6, align: [6, 26, 50, 74] },
];

function versionBits(version: number): number {
  let d = version << 12;
  const g = 0x1f25;
  const bits = (n: number) => { let b = 0; while (n) { b++; n >>>= 1; } return b; };
  while (bits(d) - bits(g) >= 0) d ^= g << (bits(d) - bits(g));
  return (version << 12) | d;
}

export function generateQrMatrix(text: string): boolean[][] {
  const bytes = Array.from(new TextEncoder().encode(text));
  const lenBytes = (v: number) => (v >= 10 ? 3 : 2); // 4 mode bits + 8/16 length bits
  const spec =
    SPECS.find((s) => s.totalCodewords - s.ecPerBlock * s.blocks - lenBytes(s.version) >= bytes.length) ?? SPECS[SPECS.length - 1]!;
  const dataCap = spec.totalCodewords - spec.ecPerBlock * spec.blocks;
  if (bytes.length > dataCap - lenBytes(spec.version)) throw new Error('QR payload too long');
  const payload = bytes;

  // Build bitstream: mode 0100 (Byte), 8-bit length, data, terminator, padding
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(payload.length, spec.version >= 10 ? 16 : 8);
  for (const b of payload) pushBits(b, 8);
  const maxBits = dataCap * 8;
  for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (bits.length < maxBits) {
    pushBits(padBytes[padIdx % 2], 8);
    padIdx++;
  }

  const dataBytes: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    dataBytes.push(b);
  }

  // Split into blocks & compute RS ECC (later blocks may hold one extra data codeword)
  const shortLen = Math.floor(dataBytes.length / spec.blocks);
  const longCount = dataBytes.length % spec.blocks;
  const dataBlocks: number[][] = [];
  const ecBlocks: number[][] = [];
  let cursor = 0;
  for (let b = 0; b < spec.blocks; b++) {
    const len = shortLen + (b >= spec.blocks - longCount ? 1 : 0);
    const slice = dataBytes.slice(cursor, cursor + len);
    cursor += len;
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeRemainder(slice, spec.ecPerBlock));
  }
  const blockLen = shortLen;

  const codewords: number[] = [];
  for (let i = 0; i < blockLen + 1; i++) {
    for (let b = 0; b < spec.blocks; b++) {
      if (i < dataBlocks[b]!.length) codewords.push(dataBlocks[b]![i]!);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (let b = 0; b < spec.blocks; b++) codewords.push(ecBlocks[b][i]);
  }

  const size = spec.size;
  const grid: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false));
  const reserved: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false));

  const setFn = (r: number, c: number, val: boolean) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      grid[r][c] = val;
      reserved[r][c] = true;
    }
  };

  // Finder patterns
  const drawFinder = (r0: number, c0: number) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const inOuter = r >= 0 && r <= 6 && c >= 0 && c <= 6;
        const onBorder = r === 0 || r === 6 || c === 0 || c === 6;
        const inInner = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        setFn(r0 + r, c0 + c, inOuter && (onBorder || inInner));
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }

  // Alignment patterns (skip the three that overlap finder patterns)
  if (spec.align.length >= 2) {
    const coords = spec.align;
    for (const ar of coords) {
      for (const ac of coords) {
        const corner = (ar === 6 && ac === 6) || (ar === 6 && ac === size - 7) || (ar === size - 7 && ac === 6);
        if (corner) continue;
        for (let r = -2; r <= 2; r++) {
          for (let c = -2; c <= 2; c++) {
            const dark = Math.max(Math.abs(r), Math.abs(c)) !== 1;
            setFn(ar + r, ac + c, dark);
          }
        }
      }
    }
  }

  // Version information (versions 7+)
  if (spec.version >= 7) {
    const vb = versionBits(spec.version);
    for (let i = 0; i < 18; i++) {
      const bit = ((vb >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = (i % 3) + size - 11;
      setFn(a, b, bit);
      setFn(b, a, bit);
    }
  }

  // Dark module & reserve format info areas
  setFn(size - 8, 8, true);
  for (let i = 0; i < 9; i++) {
    if (!reserved[8][i]) reserved[8][i] = true;
    if (!reserved[i][8]) reserved[i][8] = true;
  }
  for (let i = 0; i < 8; i++) {
    reserved[8][size - 1 - i] = true;
    reserved[size - 1 - i][8] = true;
  }

  // Place data bits with mask 0 ((r + c) % 2 === 0)
  const cwBits: number[] = [];
  for (const cw of codewords) {
    for (let i = 7; i >= 0; i--) cwBits.push((cw >>> i) & 1);
  }

  let bitIdx = 0;
  let upward = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (const dc of [0, -1]) {
        const c = col + dc;
        if (!reserved[r][c]) {
          const bit = bitIdx < cwBits.length ? cwBits[bitIdx++] === 1 : false;
          grid[r][c] = (r + c) % 2 === 0 ? !bit : bit;
        }
      }
    }
    upward = !upward;
  }

  // Format bits for ECC Level L (01) + Mask 0 (000) -> 0b111011111000100 (0x77c4)
  const fmt = 0x77c4;
  const fmtBit = (i: number) => ((fmt >>> i) & 1) === 1;
  const rCoords = [0, 1, 2, 3, 4, 5, 7, 8, 8, 8, 8, 8, 8, 8, 8];
  const cCoords = [8, 8, 8, 8, 8, 8, 8, 8, 7, 5, 4, 3, 2, 1, 0];
  for (let i = 0; i < 15; i++) {
    const val = fmtBit(i);
    grid[rCoords[i]][cCoords[i]] = val;
    if (i < 8) grid[8][size - 1 - i] = val;
    else grid[size - 15 + i][8] = val;
  }

  return grid;
}
