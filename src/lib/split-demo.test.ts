import { expect, it } from 'vitest';
import { formatINR, parseINR } from './formatINR';
import { equalSplit, percentageSplit } from './splits';

it('splits a ₹1,000.01 group bill without losing any paise', () => {
  const total = parseINR('₹1,000.01');
  if (total === null) throw new Error('The entered bill should parse as INR');
  expect(total).toBe(100_001);
  const { allocations, reconciled } = equalSplit(total, ['asha', 'dev', 'ira']);

  expect(allocations).toEqual([
    { userId: 'asha', amountPaise: 33_334 },
    { userId: 'dev', amountPaise: 33_334 },
    { userId: 'ira', amountPaise: 33_333 },
  ]);
  expect(
    allocations.map(({ amountPaise }) => formatINR(amountPaise))
  ).toEqual(['₹333.34', '₹333.34', '₹333.33']);
  expect(allocations.reduce((sum, { amountPaise }) => sum + amountPaise, 0)).toBe(total);
  expect(reconciled).toBe(true);
});

it('breaks tied percentage remainders in input order', () => {
  const total = 100_001;
  const result = percentageSplit(total, [
    { userId: 'ira', percentage: 50 },
    { userId: 'asha', percentage: 50 },
  ]);

  expect(result).toEqual({
    allocations: [
      { userId: 'ira', amountPaise: 50_001 },
      { userId: 'asha', amountPaise: 50_000 },
    ],
    reconciled: true,
  });
});
