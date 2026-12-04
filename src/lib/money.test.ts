import { describe, it, expect } from 'vitest';
import {
  formatINR,
  formatINRCompact,
  parseINR,
  evaluateAmountExpression,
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

describe('evaluateAmountExpression', () => {
  it('evaluates plain INR inputs with isExpression=false', () => {
    expect(evaluateAmountExpression('450')).toEqual({ paise: 45000, isExpression: false });
    expect(evaluateAmountExpression('₹1,250.50')).toEqual({ paise: 125050, isExpression: false });
    expect(evaluateAmountExpression('1,00,000')).toEqual({
      paise: 10000000,
      isExpression: false,
    });
    expect(evaluateAmountExpression('0')).toEqual({ paise: 0, isExpression: false });
    expect(evaluateAmountExpression('1000000000')).toEqual({
      paise: 100_000_000_000,
      isExpression: false,
    });
  });

  it('evaluates arithmetic expressions deterministically with Decimal precision', () => {
    expect(evaluateAmountExpression('450+120+80')).toEqual({ paise: 65000, isExpression: true });
    expect(evaluateAmountExpression('1200/3')).toEqual({ paise: 40000, isExpression: true });
    expect(evaluateAmountExpression('(500+300)*2')).toEqual({ paise: 160000, isExpression: true });
    expect(evaluateAmountExpression('100 + 20 * 3')).toEqual({ paise: 16000, isExpression: true });
    expect(evaluateAmountExpression('₹1,250.50 + ₹249.50')).toEqual({
      paise: 150000,
      isExpression: true,
    });
    expect(evaluateAmountExpression('0.1 + 0.2')).toEqual({ paise: 30, isExpression: true });
    expect(evaluateAmountExpression('100/3')).toEqual({ paise: 3333, isExpression: true });
    expect(evaluateAmountExpression('200/3')).toEqual({ paise: 6667, isExpression: true });
    expect(evaluateAmountExpression('100 - 100')).toEqual({ paise: 0, isExpression: true });
  });

  it('supports % semantics accurately', () => {
    // A + B% -> A*(1+B/100)
    expect(evaluateAmountExpression('100 + 18%')).toEqual({ paise: 11800, isExpression: true });
    // A - B% -> A*(1-B/100)
    expect(evaluateAmountExpression('100 - 20%')).toEqual({ paise: 8000, isExpression: true });
    // A * B% -> A*B/100
    expect(evaluateAmountExpression('200 * 15%')).toEqual({ paise: 3000, isExpression: true });
    // standalone B% -> B/100
    expect(evaluateAmountExpression('50%')).toEqual({ paise: 50, isExpression: true });
    // compound & grouped percentages
    expect(evaluateAmountExpression('(500+300) + 18%')).toEqual({
      paise: 94400,
      isExpression: true,
    });
    expect(evaluateAmountExpression('100 + (10 + 8)%')).toEqual({
      paise: 11800,
      isExpression: true,
    });
    expect(evaluateAmountExpression('100 + 10% + 10%')).toEqual({
      paise: 12100,
      isExpression: true,
    });
    // multiplication binds tighter than addition
    expect(evaluateAmountExpression('100 + 10% * 2')).toEqual({
      paise: 10020,
      isExpression: true,
    });
    expect(evaluateAmountExpression('100 + 2 * 10%')).toEqual({
      paise: 10020,
      isExpression: true,
    });
    // parenthesized percentages & leading/trailing dots
    expect(evaluateAmountExpression('100 + (18%)')).toEqual({
      paise: 11800,
      isExpression: true,
    });
    expect(evaluateAmountExpression('100 - (18%)')).toEqual({
      paise: 8200,
      isExpression: true,
    });
    expect(evaluateAmountExpression('100 + (10% + 8%)')).toEqual({
      paise: 11800,
      isExpression: true,
    });
    expect(evaluateAmountExpression('(18%) * 2')).toEqual({
      paise: 36,
      isExpression: true,
    });
    expect(evaluateAmountExpression('(18%)')).toEqual({
      paise: 18,
      isExpression: true,
    });
    expect(evaluateAmountExpression('100 + (200 + 18%)')).toEqual({
      paise: 33600,
      isExpression: true,
    });
    expect(evaluateAmountExpression('.50')).toEqual({
      paise: 50,
      isExpression: false,
    });
    expect(evaluateAmountExpression('100. + 50')).toEqual({
      paise: 15000,
      isExpression: true,
    });
    expect(evaluateAmountExpression('100. + .50')).toEqual({
      paise: 10050,
      isExpression: true,
    });
  });

  it('enforces length, token count, paren depth, and result bounds', () => {
    // > 120 chars
    const tooLong = '1+'.repeat(61) + '1';
    expect(tooLong.length).toBeGreaterThan(120);
    expect(evaluateAmountExpression(tooLong).paise).toBeNull();
    expect(evaluateAmountExpression(tooLong).error).toBeDefined();

    // > 64 tokens (65 tokens, <= 120 chars)
    const tooManyTokens = '1+'.repeat(32) + '1';
    expect(tooManyTokens.length).toBeLessThanOrEqual(120);
    expect(evaluateAmountExpression(tooManyTokens).paise).toBeNull();
    expect(evaluateAmountExpression(tooManyTokens).error).toBeDefined();

    // Exact 12 paren depth succeeds; 13 fails
    const depth12 = '('.repeat(12) + '1' + ')'.repeat(12);
    expect(evaluateAmountExpression(depth12)).toEqual({ paise: 100, isExpression: true });
    const depth13 = '('.repeat(13) + '1' + ')'.repeat(13);
    expect(evaluateAmountExpression(depth13).paise).toBeNull();
    expect(evaluateAmountExpression(depth13).error).toBeDefined();

    // Result > 100_000_000_000 paise
    expect(evaluateAmountExpression('1000000000.01').paise).toBeNull();
    expect(evaluateAmountExpression('1000000000 * 2').paise).toBeNull();

    // Negative result
    expect(evaluateAmountExpression('100 - 200').paise).toBeNull();
    expect(evaluateAmountExpression('-50').paise).toBeNull();
    expect(evaluateAmountExpression('100 - 150%').paise).toBeNull();
  });

  it('rejects division by zero and invalid syntax cleanly', () => {
    for (const bad of [
      '',
      '   ',
      'abc',
      '10.123',
      '100/0',
      '100/(5-5)',
      '100/0%',
      '100+',
      '*50',
      '()',
      '(100+50',
      '100+50)',
      '50%%',
      '100₹+50',
      '2(3+4)',
      '1e5',
      'alert(1)',
    ]) {
      const res = evaluateAmountExpression(bad);
      expect(res.paise).toBeNull();
      expect(res.error).toBeTruthy();
    }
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
