import { describe, it, expect } from 'vitest';
import {
  equalSplit,
  unequalSplit,
  percentageSplit,
  sharesSplit,
  itemizedSplit,
  calculateItemizedWithExtras,
  sumPercentagesDecimal,
  adjustmentSplit,
  validateMultiplePayers,
} from './splits';

// Helper: verify allocations sum to total
function assertReconciled(
  result: { allocations: { amountPaise: number }[]; reconciled: boolean },
  total: number
) {
  const sum = result.allocations.reduce((acc, a) => acc + a.amountPaise, 0);
  expect(sum).toBe(total);
  expect(result.reconciled).toBe(true);
}

describe('equalSplit', () => {
  it('splits evenly among 2', () => {
    const result = equalSplit(10000, ['a', 'b']);
    assertReconciled(result, 10000);
    expect(result.allocations[0]?.amountPaise).toBe(5000);
    expect(result.allocations[1]?.amountPaise).toBe(5000);
  });

  it('distributes remainder to first participants', () => {
    // 100 paise / 3 = 33.33... → 34, 33, 33
    const result = equalSplit(100, ['a', 'b', 'c']);
    assertReconciled(result, 100);
    expect(result.allocations[0]?.amountPaise).toBe(34);
    expect(result.allocations[1]?.amountPaise).toBe(33);
    expect(result.allocations[2]?.amountPaise).toBe(33);
  });

  it('handles INR example: ₹100 among 3', () => {
    const result = equalSplit(10000, ['a', 'b', 'c']);
    assertReconciled(result, 10000);
    // 10000 / 3 = 3333 rem 1 → first gets 3334
    expect(result.allocations[0]?.amountPaise).toBe(3334);
    expect(result.allocations[1]?.amountPaise).toBe(3333);
    expect(result.allocations[2]?.amountPaise).toBe(3333);
  });

  it('throws for zero total', () => {
    expect(() => equalSplit(0, ['a', 'b'])).toThrow();
  });

  it('throws for no participants', () => {
    expect(() => equalSplit(100, [])).toThrow();
  });

  it('handles single participant', () => {
    const result = equalSplit(10000, ['a']);
    assertReconciled(result, 10000);
    expect(result.allocations[0]?.amountPaise).toBe(10000);
  });

  it('handles 2 paise among 3 participants', () => {
    const result = equalSplit(2, ['a', 'b', 'c']);
    assertReconciled(result, 2);
    // 2/3 = 0 rem 2 → first two get 1, last gets 0
    expect(result.allocations[0]?.amountPaise).toBe(1);
    expect(result.allocations[1]?.amountPaise).toBe(1);
    expect(result.allocations[2]?.amountPaise).toBe(0);
  });
});

describe('unequalSplit', () => {
  it('accepts valid assignments summing to total', () => {
    const result = unequalSplit(10000, [
      { userId: 'a', amountPaise: 6000 },
      { userId: 'b', amountPaise: 4000 },
    ]);
    assertReconciled(result, 10000);
  });

  it('throws when amounts do not sum to total', () => {
    expect(() =>
      unequalSplit(10000, [
        { userId: 'a', amountPaise: 6000 },
        { userId: 'b', amountPaise: 3000 },
      ])
    ).toThrow();
  });

  it('throws for negative amounts', () => {
    expect(() =>
      unequalSplit(10000, [
        { userId: 'a', amountPaise: 11000 },
        { userId: 'b', amountPaise: -1000 },
      ])
    ).toThrow();
  });

  it('throws for empty assignments', () => {
    expect(() => unequalSplit(10000, [])).toThrow();
  });

  it('throws for duplicate participant IDs', () => {
    expect(() =>
      unequalSplit(10000, [
        { userId: 'a', amountPaise: 6000 },
        { userId: 'a', amountPaise: 4000 },
      ])
    ).toThrow();
  });
});

describe('percentageSplit', () => {
  it('splits 50/50', () => {
    const result = percentageSplit(10000, [
      { userId: 'a', percentage: 50 },
      { userId: 'b', percentage: 50 },
    ]);
    assertReconciled(result, 10000);
    expect(result.allocations[0]?.amountPaise).toBe(5000);
    expect(result.allocations[1]?.amountPaise).toBe(5000);
  });

  it('distributes remainder to largest fractional part', () => {
    // 33.33% of 100 paise = 33.33 → floor to 33 each, remainder 1 goes to largest fraction
    const result = percentageSplit(100, [
      { userId: 'a', percentage: 33.33 },
      { userId: 'b', percentage: 33.33 },
      { userId: 'c', percentage: 33.34 },
    ]);
    assertReconciled(result, 100);
  });

  it('throws when percentages do not sum to 100', () => {
    expect(() =>
      percentageSplit(10000, [
        { userId: 'a', percentage: 50 },
        { userId: 'b', percentage: 40 },
      ])
    ).toThrow();
  });

  it('throws for negative percentage', () => {
    expect(() =>
      percentageSplit(10000, [
        { userId: 'a', percentage: 110 },
        { userId: 'b', percentage: -10 },
      ])
    ).toThrow();
  });

  it('throws for non-finite percentages', () => {
    expect(() =>
      percentageSplit(10000, [
        { userId: 'a', percentage: Number.NaN },
        { userId: 'b', percentage: 100 },
      ])
    ).toThrow();
  });

  it('handles 70/30 split', () => {
    const result = percentageSplit(10000, [
      { userId: 'a', percentage: 70 },
      { userId: 'b', percentage: 30 },
    ]);
    assertReconciled(result, 10000);
    expect(result.allocations[0]?.amountPaise).toBe(7000);
    expect(result.allocations[1]?.amountPaise).toBe(3000);
  });
});

describe('sharesSplit', () => {
  it('splits 2:1:1', () => {
    const result = sharesSplit(10000, [
      { userId: 'a', shares: 2 },
      { userId: 'b', shares: 1 },
      { userId: 'c', shares: 1 },
    ]);
    assertReconciled(result, 10000);
    expect(result.allocations[0]?.amountPaise).toBe(5000);
    expect(result.allocations[1]?.amountPaise).toBe(2500);
    expect(result.allocations[2]?.amountPaise).toBe(2500);
  });

  it('handles remainder distribution', () => {
    // 100 paise, shares 1:1:1 = 33.33 each, remainder 1 to first largest fraction
    const result = sharesSplit(100, [
      { userId: 'a', shares: 1 },
      { userId: 'b', shares: 1 },
      { userId: 'c', shares: 1 },
    ]);
    assertReconciled(result, 100);
  });

  it('throws for zero shares', () => {
    expect(() =>
      sharesSplit(10000, [
        { userId: 'a', shares: 0 },
        { userId: 'b', shares: 1 },
      ])
    ).toThrow();
  });

  it('throws for empty assignments', () => {
    expect(() => sharesSplit(10000, [])).toThrow();
  });

  it('handles non-integer share weights', () => {
    const result = sharesSplit(10000, [
      { userId: 'a', shares: 1.5 },
      { userId: 'b', shares: 0.5 },
    ]);
    assertReconciled(result, 10000);
    expect(result.allocations[0]?.amountPaise).toBe(7500);
    expect(result.allocations[1]?.amountPaise).toBe(2500);
  });
});

describe('itemizedSplit', () => {
  it('splits simple items', () => {
    const result = itemizedSplit(10000, [
      {
        name: 'Pizza',
        totalPaise: 6000,
        participants: [
          { userId: 'a', amountPaise: 3000 },
          { userId: 'b', amountPaise: 3000 },
        ],
      },
      {
        name: 'Drinks',
        totalPaise: 4000,
        participants: [
          { userId: 'a', amountPaise: 2000 },
          { userId: 'b', amountPaise: 2000 },
        ],
      },
    ]);
    assertReconciled(result, 10000);
    const aAlloc = result.allocations.find((x) => x.userId === 'a');
    const bAlloc = result.allocations.find((x) => x.userId === 'b');
    expect(aAlloc?.amountPaise).toBe(5000);
    expect(bAlloc?.amountPaise).toBe(5000);
  });

  it('throws when item participant sum != item total', () => {
    expect(() =>
      itemizedSplit(10000, [
        {
          name: 'Pizza',
          totalPaise: 6000,
          participants: [{ userId: 'a', amountPaise: 5000 }],
        },
        {
          name: 'Drinks',
          totalPaise: 4000,
          participants: [{ userId: 'b', amountPaise: 4000 }],
        },
      ])
    ).toThrow();
  });

  it('throws when items total != expense total', () => {
    expect(() =>
      itemizedSplit(10000, [
        {
          name: 'Pizza',
          totalPaise: 8000,
          participants: [{ userId: 'a', amountPaise: 8000 }],
        },
      ])
    ).toThrow();
  });

  it('aggregates per-user allocations across items', () => {
    const result = itemizedSplit(9000, [
      {
        name: 'Item1',
        totalPaise: 5000,
        participants: [{ userId: 'a', amountPaise: 5000 }],
      },
      {
        name: 'Item2',
        totalPaise: 4000,
        participants: [
          { userId: 'a', amountPaise: 2000 },
          { userId: 'b', amountPaise: 2000 },
        ],
      },
    ]);
    assertReconciled(result, 9000);
    const aAlloc = result.allocations.find((x) => x.userId === 'a');
    const bAlloc = result.allocations.find((x) => x.userId === 'b');
    expect(aAlloc?.amountPaise).toBe(7000);
    expect(bAlloc?.amountPaise).toBe(2000);
  });
});

describe('validateMultiplePayers', () => {
  it('passes for valid payers summing to total', () => {
    expect(() =>
      validateMultiplePayers(10000, [
        { userId: 'a', amountPaise: 6000 },
        { userId: 'b', amountPaise: 4000 },
      ])
    ).not.toThrow();
  });

  it('throws when payer sum != total', () => {
    expect(() =>
      validateMultiplePayers(10000, [
        { userId: 'a', amountPaise: 5000 },
        { userId: 'b', amountPaise: 4000 },
      ])
    ).toThrow();
  });

  it('throws for zero amount payer', () => {
    expect(() =>
      validateMultiplePayers(10000, [
        { userId: 'a', amountPaise: 0 },
        { userId: 'b', amountPaise: 10000 },
      ])
    ).toThrow();
  });

  it('throws for empty payers', () => {
    expect(() => validateMultiplePayers(10000, [])).toThrow();
  });
});

describe('safe paise boundaries', () => {
  it('rejects unsafe totals and assignments', () => {
    expect(() => equalSplit(Number.MAX_SAFE_INTEGER + 1, ['a'])).toThrow();
    expect(() =>
      unequalSplit(Number.MAX_SAFE_INTEGER, [
        { userId: 'a', amountPaise: Number.MAX_SAFE_INTEGER },
        { userId: 'b', amountPaise: 1 },
      ])
    ).toThrow();
  });

  it('rejects item totals whose combined amount overflows safe integer precision', () => {
    expect(() =>
      itemizedSplit(Number.MAX_SAFE_INTEGER, [
        {
          name: 'A',
          totalPaise: Number.MAX_SAFE_INTEGER,
          participants: [{ userId: 'a', amountPaise: Number.MAX_SAFE_INTEGER }],
        },
        {
          name: 'B',
          totalPaise: 1,
          participants: [{ userId: 'b', amountPaise: 1 }],
        },
      ])
    ).toThrow();
  });

  it('reconciles percentage and weighted splits at the largest safe paise total', () => {
    const total = Number.MAX_SAFE_INTEGER;
    const percentages = percentageSplit(total, [
      { userId: 'a', percentage: 50 },
      { userId: 'b', percentage: 50 },
    ]);
    const shares = sharesSplit(total, [
      { userId: 'a', shares: 1 },
      { userId: 'b', shares: 1 },
    ]);

    assertReconciled(percentages, total);
    assertReconciled(shares, total);
    expect(percentages.allocations.map((allocation) => allocation.amountPaise)).toEqual([
      4503599627370496, 4503599627370495,
    ]);
    expect(shares.allocations.map((allocation) => allocation.amountPaise)).toEqual([
      4503599627370496, 4503599627370495,
    ]);
  });

  it('conserves totals across deterministic randomized split inputs', () => {
    let seed = 0x5eed1234;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    for (let sample = 0; sample < 250; sample++) {
      const totalPaise = 1 + Math.floor(random() * 1_000_000_000);
      const participantCount = 1 + Math.floor(random() * 8);
      const ids = Array.from({ length: participantCount }, (_, index) => `u${index}`);
      const weights = ids.map(() => 1 + Math.floor(random() * 100));
      const weightTotal = weights.reduce((sum, weight) => sum + weight, 0);
      const percentages = weights.map((weight, index) => ({
        userId: ids[index]!,
        percentage: (weight / weightTotal) * 100,
      }));

      assertReconciled(equalSplit(totalPaise, ids), totalPaise);
      assertReconciled(
        sharesSplit(
          totalPaise,
          weights.map((shares, index) => ({ userId: ids[index]!, shares }))
        ),
        totalPaise
      );
      assertReconciled(percentageSplit(totalPaise, percentages), totalPaise);
    }
  });
});

describe('calculateItemizedWithExtras', () => {
  const sumMap = (allocations: Map<string, number>) =>
    Array.from(allocations.values()).reduce((sum, v) => sum + v, 0);

  it('computes simple itemized totals without extras', () => {
    const result = calculateItemizedWithExtras({
      participantIds: ['a', 'b'],
      items: [
        {
          name: 'Pizza',
          totalPaise: 6000,
          participants: [
            { userId: 'a', amountPaise: 3000 },
            { userId: 'b', amountPaise: 3000 },
          ],
        },
        {
          name: 'Pasta',
          totalPaise: 4000,
          participants: [{ userId: 'a', amountPaise: 4000 }],
        },
      ],
    });

    expect(result.itemSubtotalPaise).toBe(10000);
    expect(result.discountPaise).toBe(0);
    expect(result.taxPaise).toBe(0);
    expect(result.tipPaise).toBe(0);
    expect(result.grandTotalPaise).toBe(10000);
    expect(result.allocations.get('a')).toBe(7000);
    expect(result.allocations.get('b')).toBe(3000);
    expect(sumMap(result.allocations)).toBe(result.grandTotalPaise);
  });

  it('distributes flat discount, tax, and tip proportionally with zero paise leak', () => {
    const result = calculateItemizedWithExtras({
      participantIds: ['a', 'b', 'c'],
      items: [
        {
          name: 'Mains',
          totalPaise: 10000,
          participants: [
            { userId: 'a', amountPaise: 5000 },
            { userId: 'b', amountPaise: 3000 },
            { userId: 'c', amountPaise: 2000 },
          ],
        },
      ],
      discountPaise: 1000, // 500, 300, 200 -> discounted: 4500, 2700, 1800
      taxPaise: 900, // 450, 270, 180
      tipPaise: 450, // 225, 135, 90
    });

    expect(result.itemSubtotalPaise).toBe(10000);
    expect(result.discountPaise).toBe(1000);
    expect(result.taxPaise).toBe(900);
    expect(result.tipPaise).toBe(450);
    expect(result.grandTotalPaise).toBe(10350);
    expect(result.allocations.get('a')).toBe(4500 + 450 + 225);
    expect(result.allocations.get('b')).toBe(2700 + 270 + 135);
    expect(result.allocations.get('c')).toBe(1800 + 180 + 90);
    expect(sumMap(result.allocations)).toBe(result.grandTotalPaise);
  });

  it('applies percentage tax on discounted subtotal by default and pre-discount when requested', () => {
    const baseInput = {
      participantIds: ['a', 'b'],
      items: [
        {
          name: 'Dinner',
          totalPaise: 10000,
          participants: [
            { userId: 'a', amountPaise: 6000 },
            { userId: 'b', amountPaise: 4000 },
          ],
        },
      ],
      discountPaise: 2000, // discounted = 8000
      taxPercent: 18,
      tipPercent: 10, // always on discounted subtotal = 800
    };

    const postDiscountTax = calculateItemizedWithExtras(baseInput);
    expect(postDiscountTax.taxPaise).toBe(1440); // 18% of 8000
    expect(postDiscountTax.tipPaise).toBe(800); // 10% of 8000
    expect(postDiscountTax.grandTotalPaise).toBe(8000 + 1440 + 800);
    expect(sumMap(postDiscountTax.allocations)).toBe(postDiscountTax.grandTotalPaise);

    const preDiscountTax = calculateItemizedWithExtras({
      ...baseInput,
      applyTaxBeforeDiscount: true,
    });
    expect(preDiscountTax.taxPaise).toBe(1800); // 18% of 10000
    expect(preDiscountTax.tipPaise).toBe(800); // 10% of 8000
    expect(preDiscountTax.grandTotalPaise).toBe(8000 + 1800 + 800);
    expect(sumMap(preDiscountTax.allocations)).toBe(preDiscountTax.grandTotalPaise);
  });

  it('gives zero share of extras to participants with zero item subtotal', () => {
    const result = calculateItemizedWithExtras({
      participantIds: ['a', 'b', 'c'],
      items: [
        {
          name: 'Coffee',
          totalPaise: 1001,
          participants: [
            { userId: 'a', amountPaise: 500 },
            { userId: 'b', amountPaise: 501 },
          ],
        },
      ],
      discountPaise: 101,
      taxPercent: 5,
      tipPercent: 10,
    });

    expect(result.allocations.get('c')).toBe(0);
    expect(sumMap(result.allocations)).toBe(result.grandTotalPaise);
  });

  it('keeps every share non-negative even under near-total discount', () => {
    const result = calculateItemizedWithExtras({
      participantIds: ['a', 'b', 'c'],
      items: [
        {
          name: 'Snacks',
          totalPaise: 100,
          participants: [
            { userId: 'a', amountPaise: 1 },
            { userId: 'b', amountPaise: 49 },
            { userId: 'c', amountPaise: 50 },
          ],
        },
      ],
      discountPaise: 99,
    });

    expect(result.grandTotalPaise).toBe(1);
    for (const share of result.allocations.values()) {
      expect(share).toBeGreaterThanOrEqual(0);
    }
    expect(sumMap(result.allocations)).toBe(1);
  });

  it('supports 100% discount when flat tax or tip makes grandTotalPaise positive', () => {
    const result = calculateItemizedWithExtras({
      participantIds: ['a', 'b', 'c'],
      items: [
        {
          name: 'Dinner',
          totalPaise: 10000,
          participants: [
            { userId: 'a', amountPaise: 6000 },
            { userId: 'b', amountPaise: 4000 },
          ],
        },
      ],
      discountPaise: 10000,
      taxPaise: 500,
      tipPaise: 250,
    });

    expect(result.grandTotalPaise).toBe(750);
    expect(result.allocations.get('a')).toBe(450); // 60% of 750
    expect(result.allocations.get('b')).toBe(300); // 40% of 750
    expect(result.allocations.get('c')).toBe(0);
    expect(sumMap(result.allocations)).toBe(750);
  });

  it('supports 100% discount with pre-discount percentage tax', () => {
    const result = calculateItemizedWithExtras({
      participantIds: ['a', 'b'],
      items: [
        {
          name: 'Lunch',
          totalPaise: 10000,
          participants: [
            { userId: 'a', amountPaise: 7000 },
            { userId: 'b', amountPaise: 3000 },
          ],
        },
      ],
      discountPaise: 10000,
      taxPercent: 18,
      applyTaxBeforeDiscount: true,
    });

    expect(result.taxPaise).toBe(1800);
    expect(result.grandTotalPaise).toBe(1800);
    expect(result.allocations.get('a')).toBe(1260);
    expect(result.allocations.get('b')).toBe(540);
    expect(sumMap(result.allocations)).toBe(1800);
  });

  it('rejects invalid discount, conflicting tax/tip inputs, and unknown participants', () => {
    const validItem = {
      name: 'Tea',
      totalPaise: 1000,
      participants: [{ userId: 'a', amountPaise: 1000 }],
    };

    expect(() =>
      calculateItemizedWithExtras({
        participantIds: ['a'],
        items: [validItem],
        discountPaise: 1000,
      })
    ).toThrow();

    expect(() =>
      calculateItemizedWithExtras({
        participantIds: ['a'],
        items: [validItem],
        discountPaise: -1,
      })
    ).toThrow();

    expect(() =>
      calculateItemizedWithExtras({
        participantIds: ['a'],
        items: [validItem],
        taxPercent: 5,
        taxPaise: 50,
      })
    ).toThrow();

    expect(() =>
      calculateItemizedWithExtras({
        participantIds: ['a'],
        items: [validItem],
        tipPercent: 10,
        tipPaise: 100,
      })
    ).toThrow();

    expect(() =>
      calculateItemizedWithExtras({
        participantIds: ['b'],
        items: [validItem],
      })
    ).toThrow();
  });

  it('conserves grandTotalPaise with 0 paise leak across 200 randomized itemized bills', () => {
    let seed = 0x1a2b3c4d;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    for (let sample = 0; sample < 200; sample++) {
      const count = 2 + Math.floor(random() * 6);
      const participantIds = Array.from({ length: count }, (_, idx) => `u${idx}`);
      const itemCount = 1 + Math.floor(random() * 4);
      const items = Array.from({ length: itemCount }, (_, itemIdx) => {
        const totalPaise = 10 + Math.floor(random() * 50000);
        const split = equalSplit(totalPaise, participantIds.slice(0, 1 + (itemIdx % count)));
        return {
          name: `Item-${itemIdx}`,
          totalPaise,
          participants: split.allocations,
        };
      });
      const subtotal = items.reduce((s, i) => s + i.totalPaise, 0);
      const discountPaise = Math.floor(random() * subtotal);
      const usePercentTax = random() > 0.5;
      const usePercentTip = random() > 0.5;

      const res = calculateItemizedWithExtras({
        items,
        participantIds,
        discountPaise,
        ...(usePercentTax
          ? { taxPercent: Math.floor(random() * 2800) / 100 }
          : { taxPaise: Math.floor(random() * 5000) }),
        ...(usePercentTip
          ? { tipPercent: Math.floor(random() * 2500) / 100 }
          : { tipPaise: Math.floor(random() * 5000) }),
        applyTaxBeforeDiscount: random() > 0.5,
      });

      expect(res.allocations.size).toBe(participantIds.length);
      for (const share of res.allocations.values()) {
        expect(Number.isSafeInteger(share)).toBe(true);
        expect(share).toBeGreaterThanOrEqual(0);
      }
      expect(sumMap(res.allocations)).toBe(res.grandTotalPaise);
    }
  });
});

describe('sumPercentagesDecimal', () => {
  it('sums decimal percentages without IEEE-754 float drift', () => {
    expect(sumPercentagesDecimal([33.333, 33.333, 33.334])).toBe(100);
    expect(sumPercentagesDecimal([14.1, 14.2, 71.7])).toBe(100);
    expect(sumPercentagesDecimal([0.1, 0.2])).toBe(0.3);
    expect(sumPercentagesDecimal([50, Number.NaN, Number.POSITIVE_INFINITY, 50])).toBe(100);
    expect(sumPercentagesDecimal([])).toBe(0);
  });
});

describe('adjustmentSplit', () => {
  it('handles positive extras (+20000) accurately', () => {
    // total = 50000, a has +20000 extra -> basePool = 30000 -> 15000 each -> a: 35000, b: 15000
    const result = adjustmentSplit(50000, [
      { userId: 'a', adjustmentPaise: 20000 },
      { userId: 'b', adjustmentPaise: 0 },
    ]);
    assertReconciled(result, 50000);
    expect(result.allocations).toEqual([
      { userId: 'a', amountPaise: 35000 },
      { userId: 'b', amountPaise: 15000 },
    ]);
  });

  it('handles negative credits (-5000) accurately', () => {
    // total = 25000, a has -5000 credit -> basePool = 30000 -> 15000 each -> a: 10000, b: 15000
    const result = adjustmentSplit(25000, [
      { userId: 'a', adjustmentPaise: -5000 },
      { userId: 'b', adjustmentPaise: 0 },
    ]);
    assertReconciled(result, 25000);
    expect(result.allocations).toEqual([
      { userId: 'a', amountPaise: 10000 },
      { userId: 'b', amountPaise: 15000 },
    ]);
  });

  it('handles mixed positive extras and negative credits', () => {
    // total = 50000, a: +20000, b: -5000, c: 0 -> sumAdj = 15000 -> basePool = 35000
    // 35000 / 3 = 11666 rem 2 -> base shares: 11667, 11667, 11666
    const result = adjustmentSplit(50000, [
      { userId: 'a', adjustmentPaise: 20000 },
      { userId: 'b', adjustmentPaise: -5000 },
      { userId: 'c', adjustmentPaise: 0 },
    ]);
    assertReconciled(result, 50000);
    expect(result.allocations).toEqual([
      { userId: 'a', amountPaise: 31667 },
      { userId: 'b', amountPaise: 6667 },
      { userId: 'c', amountPaise: 11666 },
    ]);
  });

  it('distributes remainder across 3 participants with adjustments (1000 paise)', () => {
    // total = 1000, adjustments: +200, -50, 0 -> sumAdj = 150 -> basePool = 850
    // 850 / 3 = 283 rem 1 -> base shares: 284, 283, 283
    const result = adjustmentSplit(1000, [
      { userId: 'a', adjustmentPaise: 200 },
      { userId: 'b', adjustmentPaise: -50 },
      { userId: 'c', adjustmentPaise: 0 },
    ]);
    assertReconciled(result, 1000);
    expect(result.allocations).toEqual([
      { userId: 'a', amountPaise: 484 },
      { userId: 'b', amountPaise: 233 },
      { userId: 'c', amountPaise: 283 },
    ]);

    // Also test 1000 across 3 with zero adjustments (matches equalSplit)
    const zeroAdj = adjustmentSplit(1000, [
      { userId: 'a', adjustmentPaise: 0 },
      { userId: 'b', adjustmentPaise: 0 },
      { userId: 'c', adjustmentPaise: 0 },
    ]);
    assertReconciled(zeroAdj, 1000);
    expect(zeroAdj.allocations).toEqual([
      { userId: 'a', amountPaise: 334 },
      { userId: 'b', amountPaise: 333 },
      { userId: 'c', amountPaise: 333 },
    ]);
  });

  it('allows basePool === 0 when adjustments equal totalPaise and individual shares === 0', () => {
    const exactPoolZero = adjustmentSplit(10000, [
      { userId: 'a', adjustmentPaise: 6000 },
      { userId: 'b', adjustmentPaise: 4000 },
    ]);
    assertReconciled(exactPoolZero, 10000);
    expect(exactPoolZero.allocations).toEqual([
      { userId: 'a', amountPaise: 6000 },
      { userId: 'b', amountPaise: 4000 },
    ]);

    const shareZero = adjustmentSplit(1000, [
      { userId: 'a', adjustmentPaise: 900 },
      { userId: 'b', adjustmentPaise: -100 },
    ]);
    assertReconciled(shareZero, 1000);
    expect(shareZero.allocations).toEqual([
      { userId: 'a', amountPaise: 1000 },
      { userId: 'b', amountPaise: 0 },
    ]);
  });

  it('throws when adjustments exceed total expense', () => {
    expect(() =>
      adjustmentSplit(10000, [
        { userId: 'a', adjustmentPaise: 7000 },
        { userId: 'b', adjustmentPaise: 4000 },
      ])
    ).toThrow(/Adjustments exceed total expense/);
  });

  it('throws when a negative adjustment exceeds participant base share', () => {
    // basePool = 1000 - (900 - 150) = 250 -> base = 125 -> b = 125 - 150 = -25 < 0
    expect(() =>
      adjustmentSplit(1000, [
        { userId: 'a', adjustmentPaise: 900 },
        { userId: 'b', adjustmentPaise: -150 },
      ])
    ).toThrow(/negative adjustment/i);
  });

  it('throws for duplicate, empty, or whitespace userId and empty participants', () => {
    expect(() => adjustmentSplit(1000, [])).toThrow();
    expect(() =>
      adjustmentSplit(1000, [
        { userId: 'a', adjustmentPaise: 100 },
        { userId: 'a', adjustmentPaise: 200 },
      ])
    ).toThrow();
    expect(() => adjustmentSplit(1000, [{ userId: '  ', adjustmentPaise: 0 }])).toThrow();
  });

  it('throws for non-integer, non-positive totalPaise, and non-integer adjustments', () => {
    expect(() => adjustmentSplit(0, [{ userId: 'a', adjustmentPaise: 0 }])).toThrow();
    expect(() => adjustmentSplit(-100, [{ userId: 'a', adjustmentPaise: 0 }])).toThrow();
    expect(() => adjustmentSplit(100.5, [{ userId: 'a', adjustmentPaise: 0 }])).toThrow();
    expect(() =>
      adjustmentSplit(Number.MAX_SAFE_INTEGER + 1, [{ userId: 'a', adjustmentPaise: 0 }])
    ).toThrow();

    expect(() =>
      adjustmentSplit(1000, [
        { userId: 'a', adjustmentPaise: 12.5 },
        { userId: 'b', adjustmentPaise: 0 },
      ])
    ).toThrow();
    expect(() =>
      adjustmentSplit(1000, [
        { userId: 'a', adjustmentPaise: Number.NaN },
        { userId: 'b', adjustmentPaise: 0 },
      ])
    ).toThrow();
    expect(() =>
      adjustmentSplit(1000, [
        { userId: 'a', adjustmentPaise: Number.POSITIVE_INFINITY },
        { userId: 'b', adjustmentPaise: 0 },
      ])
    ).toThrow();
  });

  it('guards against safe integer overflow in adjustments and basePool', () => {
    expect(() =>
      adjustmentSplit(1000, [
        { userId: 'a', adjustmentPaise: Number.MAX_SAFE_INTEGER },
        { userId: 'b', adjustmentPaise: 1 },
      ])
    ).toThrow();

    expect(() =>
      adjustmentSplit(Number.MAX_SAFE_INTEGER, [
        { userId: 'a', adjustmentPaise: -100 },
        { userId: 'b', adjustmentPaise: 0 },
      ])
    ).toThrow();
  });

  it('conserves totals across deterministic randomized valid adjustment inputs', () => {
    let seed = 0x9e3779b9;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    for (let sample = 0; sample < 200; sample++) {
      const n = 2 + Math.floor(random() * 7);
      const basePerPerson = 100 + Math.floor(random() * 50000);
      const remainder = Math.floor(random() * n);
      const basePool = basePerPerson * n + remainder;
      const participants = Array.from({ length: n }, (_, i) => {
        const baseShare = basePerPerson + (i < remainder ? 1 : 0);
        // Choose signed adjustment in [-baseShare, 20000] so every final share >= 0
        const minAdj = -baseShare;
        const maxAdj = 20000;
        const adjustmentPaise = minAdj + Math.floor(random() * (maxAdj - minAdj + 1));
        return { userId: `u${i}`, adjustmentPaise };
      });
      const sumAdj = participants.reduce((acc, p) => acc + p.adjustmentPaise, 0);
      const totalPaise = basePool + sumAdj;
      if (totalPaise <= 0) continue;

      const result = adjustmentSplit(totalPaise, participants);
      assertReconciled(result, totalPaise);
      for (const allocation of result.allocations) {
        expect(Number.isSafeInteger(allocation.amountPaise)).toBe(true);
        expect(allocation.amountPaise).toBeGreaterThanOrEqual(0);
      }
    }
  });
});
