import { describe, it, expect } from 'vitest';
import {
  formatINR,
  formatINRCompact,
  parseINR,
  rupeesToPaise,
  paiseToRupees,
  assertPaise,
  assertSignedPaise,
} from './money';

describe('formatINR', () => {
  it('formats zero', () => {
    expect(formatINR(0)).toBe('₹0.00');
  });

  it('formats whole rupees', () => {
    expect(formatINR(10000)).toBe('₹100.00');
  });

  it('formats paise', () => {
    expect(formatINR(10050)).toBe('₹100.50');
  });

  it('formats negative paise', () => {
    expect(formatINR(-10050)).toBe('-₹100.50');
  });

  it('formats 1 paise', () => {
    expect(formatINR(1)).toBe('₹0.01');
  });

  it('throws on non-integer', () => {
    expect(() => formatINR(10.5)).toThrow();
  });

  it('formats large amounts with Indian number grouping', () => {
    const result = formatINR(10000000); // 1 lakh rupees = 1,00,000 in Indian format
    expect(result).toContain('₹');
    expect(result).toContain('1,00,000');
  });

  it('preserves exact paise when formatting the largest safe integer', () => {
    expect(formatINR(Number.MAX_SAFE_INTEGER)).toBe('₹9,00,71,99,25,47,409.91');
  });
});

describe('formatINRCompact', () => {
  it('formats regular amounts normally', () => {
    expect(formatINRCompact(10000)).toBe('₹100.00');
  });

  it('formats thousands with K', () => {
    const result = formatINRCompact(200000); // ₹2000
    expect(result).toBe('₹2.0K');
  });

  it('formats lakhs with L', () => {
    const result = formatINRCompact(10000000); // ₹1,00,000
    expect(result).toBe('₹1.0L');
  });

  it('keeps the sign for negative values', () => {
    expect(formatINRCompact(-200000)).toBe('-₹2.0K');
    expect(formatINRCompact(-10000000)).toBe('-₹1.0L');
  });

  it('promotes boundary values that would round to 100.0K or 100.0L into L and Cr tiers', () => {
    // Sub-1000 rupee values stay formatted as exact rupees
    expect(formatINRCompact(99940)).toBe('₹999.40');
    expect(formatINRCompact(99950)).toBe('₹999.50');
    // 99,940 rupees -> ₹99.9K; 99,950 rupees -> promotes to ₹1.0L (not ₹100.0K)
    expect(formatINRCompact(9_994_000)).toBe('₹99.9K');
    expect(formatINRCompact(9_995_000)).toBe('₹1.0L');
    expect(formatINRCompact(9_999_990)).toBe('₹1.0L');
    expect(formatINRCompact(-9_999_990)).toBe('-₹1.0L');
    // 99,94,000 rupees -> ₹99.9L; 99,95,000 rupees -> promotes to ₹1.0Cr (not ₹100.0L)
    expect(formatINRCompact(999_400_000)).toBe('₹99.9L');
    expect(formatINRCompact(999_500_000)).toBe('₹1.0Cr');
    expect(formatINRCompact(-1_000_000_000)).toBe('-₹1.0Cr');
  });
});

describe('parseINR', () => {
  it('parses integer string', () => {
    expect(parseINR('100')).toBe(10000);
  });

  it('parses decimal string', () => {
    expect(parseINR('100.50')).toBe(10050);
  });

  it('parses with rupee symbol', () => {
    expect(parseINR('₹100.50')).toBe(10050);
  });

  it('parses with commas', () => {
    expect(parseINR('1,00,000')).toBe(10000000);
    expect(parseINR('100,000.25')).toBe(10000025);
  });

  it('rejects malformed comma grouping', () => {
    expect(parseINR('1,0,00')).toBeNull();
    expect(parseINR(',100')).toBeNull();
  });

  it('rejects misplaced or repeated currency symbols', () => {
    expect(parseINR('100₹')).toBeNull();
    expect(parseINR('₹₹100')).toBeNull();
  });

  it('returns null for empty string', () => {
    expect(parseINR('')).toBeNull();
  });

  it('returns null for non-numeric', () => {
    expect(parseINR('abc')).toBeNull();
  });

  it('returns null for negative', () => {
    expect(parseINR('-100')).toBeNull();
  });

  it('parses 1 paise correctly', () => {
    expect(parseINR('0.01')).toBe(1);
  });

  it('handles single decimal', () => {
    expect(parseINR('10.5')).toBe(1050);
  });

  it('supports leading-dot and trailing-dot amounts consistently', () => {
    expect(parseINR('.5')).toBe(50);
    expect(parseINR('.50')).toBe(50);
    expect(parseINR('₹.50')).toBe(50);
    expect(parseINR('100.')).toBe(10000);
    expect(parseINR('1,000.')).toBe(100000);
    expect(parseINR('-.50')).toBeNull();
    expect(parseINR('.')).toBeNull();
  });

  it('returns null for three decimal places', () => {
    expect(parseINR('10.123')).toBeNull();
  });

  it('returns null when paise exceed JavaScript safe integer precision', () => {
    expect(parseINR('90071992547410')).toBeNull();
  });
});

describe('rupeesToPaise', () => {
  it('converts whole rupees', () => {
    expect(rupeesToPaise(100)).toBe(10000);
  });

  it('converts with paise', () => {
    expect(rupeesToPaise(100.5)).toBe(10050);
  });

  it('rounds correctly to avoid floating point', () => {
    // 0.1 + 0.2 = 0.30000000000000004 in JS
    expect(rupeesToPaise(0.1 + 0.2)).toBe(30);
    // 1.005 * 100 in IEEE-754 float is 100.49999999999999 -> Math.round gives 100; Decimal ROUND_HALF_UP gives 101
    expect(rupeesToPaise(1.005)).toBe(101);
    expect(rupeesToPaise(2.675)).toBe(268);
  });

  it('rejects non-finite, negative, and unsafe amounts', () => {
    expect(() => rupeesToPaise(Number.NaN)).toThrow();
    expect(() => rupeesToPaise(-1)).toThrow();
    expect(() => rupeesToPaise(Number.MAX_SAFE_INTEGER)).toThrow();
  });
});

describe('paiseToRupees', () => {
  it('converts paise to rupees', () => {
    expect(paiseToRupees(10050)).toBe(100.5);
  });
});

describe('assertPaise', () => {
  it('passes for valid non-negative integers', () => {
    expect(() => assertPaise(0)).not.toThrow();
    expect(() => assertPaise(100)).not.toThrow();
  });

  it('throws for negative', () => {
    expect(() => assertPaise(-1)).toThrow();
  });

  it('throws for float', () => {
    expect(() => assertPaise(1.5)).toThrow();
  });

  it('throws for string', () => {
    expect(() => assertPaise('100')).toThrow();
  });

  it('throws for integers beyond safe precision', () => {
    expect(() => assertPaise(Number.MAX_SAFE_INTEGER + 1)).toThrow();
  });
});

describe('assertSignedPaise', () => {
  it('passes for negative integers', () => {
    expect(() => assertSignedPaise(-100)).not.toThrow();
  });

  it('throws for float', () => {
    expect(() => assertSignedPaise(1.5)).toThrow();
  });

  it('throws for integers beyond safe precision', () => {
    expect(() => assertSignedPaise(Number.MIN_SAFE_INTEGER - 1)).toThrow();
  });
});
