import { computePiAmount, isWithinTolerance } from '../../src/pegging/compute';

describe('computePiAmount', () => {
  test('basic computation — ceil to 6dp', () => {
    // At rate=1.50, buffer=0.04: raw = (10/1.5)*(1.04) = 6.9333...
    // ceil6 = 6.933334
    const r = computePiAmount(10, 1.5, 0.04, 'test');
    expect(r.piAmount).toBe(6.933334);
    expect(r.piUsdRate).toBe(1.5);
    expect(r.buffer).toBe(0.04);
    expect(r.usdAmount).toBe(10);
    expect(r.source).toBe('test');
    expect(typeof r.computedAt).toBe('number');
  });

  test('zero buffer', () => {
    // (10/1.5)*(1+0) = 6.666... → ceil6 = 6.666667
    const r = computePiAmount(10, 1.5, 0, 'test');
    expect(r.piAmount).toBe(6.666667);
  });

  test('exact division — no rounding needed', () => {
    // 6/2=3, *1.04=3.12, already exact
    const r = computePiAmount(6, 2, 0.04, 'test');
    expect(r.piAmount).toBe(3.12);
  });

  test('large USD amount', () => {
    const r = computePiAmount(1000, 1.5, 0.04, 'test');
    expect(r.piAmount).toBeGreaterThan(1000 / 1.5);
    // Should be >= USD/rate (the buffer adds headroom)
    expect(r.piAmount * 1.5).toBeGreaterThan(1000);
  });

  test('small USD amount precision', () => {
    const r = computePiAmount(0.01, 1.5, 0.04, 'test');
    expect(r.piAmount).toBeGreaterThan(0);
    // Verify ceiling: piAmount * rate >= usdAmount (merchant protected)
    expect(r.piAmount * 1.5).toBeGreaterThanOrEqual(0.01);
  });

  test('piAmount always rounds UP (merchant-protective)', () => {
    for (const rate of [0.73, 1.23, 2.01, 3.14159]) {
      const r = computePiAmount(10, rate, 0.04, 'test');
      // pi * rate must be >= usdAmount (after buffer)
      expect(r.piAmount * rate).toBeGreaterThanOrEqual(10);
    }
  });

  test('rejects zero usdAmount', () => {
    expect(() => computePiAmount(0, 1.5, 0.04, 'test')).toThrow(RangeError);
  });

  test('rejects negative usdAmount', () => {
    expect(() => computePiAmount(-5, 1.5, 0.04, 'test')).toThrow(RangeError);
  });

  test('rejects NaN usdAmount', () => {
    expect(() => computePiAmount(NaN, 1.5, 0.04, 'test')).toThrow(RangeError);
  });

  test('rejects Infinity usdAmount', () => {
    expect(() => computePiAmount(Infinity, 1.5, 0.04, 'test')).toThrow(RangeError);
  });

  test('rejects zero piUsdRate', () => {
    expect(() => computePiAmount(10, 0, 0.04, 'test')).toThrow(RangeError);
  });

  test('rejects negative piUsdRate', () => {
    expect(() => computePiAmount(10, -1, 0.04, 'test')).toThrow(RangeError);
  });

  test('rejects buffer > 1', () => {
    expect(() => computePiAmount(10, 1.5, 1.5, 'test')).toThrow(RangeError);
  });

  test('rejects negative buffer', () => {
    expect(() => computePiAmount(10, 1.5, -0.01, 'test')).toThrow(RangeError);
  });

  test('buffer = 1 (100%) accepted', () => {
    const r = computePiAmount(10, 1.5, 1.0, 'test');
    expect(r.piAmount).toBeGreaterThan(0);
  });
});

describe('isWithinTolerance', () => {
  test('exact match → within tolerance', () => {
    expect(isWithinTolerance(10, 10, 0.01)).toBe(true);
  });

  test('slight over → within tolerance', () => {
    expect(isWithinTolerance(10, 10.5, 0.01)).toBe(true);
  });

  test('exactly at tolerance boundary', () => {
    // 1% below: 10 * 0.99 = 9.9
    expect(isWithinTolerance(10, 9.9, 0.01)).toBe(true);
  });

  test('just outside tolerance → rejected', () => {
    // 1.1% below: 10 * 0.989 = 9.89
    expect(isWithinTolerance(10, 9.89, 0.01)).toBe(false);
  });

  test('zero paid → rejected', () => {
    expect(isWithinTolerance(10, 0, 0.01)).toBe(false);
  });

  test('zero quoted → false (invalid quote)', () => {
    expect(isWithinTolerance(0, 10, 0.01)).toBe(false);
  });

  test('negative paid → rejected', () => {
    expect(isWithinTolerance(10, -1, 0.01)).toBe(false);
  });
});
