import assert from 'node:assert/strict';
import { it } from 'vitest';
import { formatINR, parseINR } from './formatINR';
import { equalSplit, percentageSplit } from './splits';

it('splits a ₹1,000.01 group bill without losing any paise', () => {
  const total = parseINR('₹1,000.01');
  assert.ok(total !== null, 'the entered bill should parse as INR');
  assert.equal(total, 100_001);
  const { allocations, reconciled } = equalSplit(total, ['asha', 'dev', 'ira']);

  assert.deepEqual(allocations, [
    { userId: 'asha', amountPaise: 33_334 },
    { userId: 'dev', amountPaise: 33_334 },
    { userId: 'ira', amountPaise: 33_333 },
  ]);
  assert.deepEqual(
    allocations.map(({ amountPaise }) => formatINR(amountPaise)),
    ['₹333.34', '₹333.34', '₹333.33']
  );
  assert.equal(allocations.reduce((sum, { amountPaise }) => sum + amountPaise, 0), total);
  assert.equal(reconciled, true);
});

it('breaks tied percentage remainders in input order', () => {
  const total = 100_001;
  const result = percentageSplit(total, [
    { userId: 'ira', percentage: 50 },
    { userId: 'asha', percentage: 50 },
  ]);

  assert.deepEqual(result, {
    allocations: [
      { userId: 'ira', amountPaise: 50_001 },
      { userId: 'asha', amountPaise: 50_000 },
    ],
    reconciled: true,
  });
});
