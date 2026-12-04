import { describe, it, expect } from 'vitest';
import {
  allocateExpensePayerShares,
  calculatePairBalances,
  simplifyDebts,
  aggregateBalance,
} from './balances';
import type { RawLedgerEntry, SettledEntry } from './balances';

describe('allocateExpensePayerShares', () => {
  const positivePartitions = (total: number, count: number): number[][] => {
    if (count === 1) return [[total]];
    const results: number[][] = [];
    for (let first = 1; first <= total - count + 1; first++) {
      for (const rest of positivePartitions(total - first, count - 1)) {
        results.push([first, ...rest]);
      }
    }
    return results;
  };

  it('allocates multiple equal shares proportionally across ₹60/₹40 payers', () => {
    const result = allocateExpensePayerShares(
      [
        { userId: 'alice', amountPaise: 5000 },
        { userId: 'bob', amountPaise: 5000 },
      ],
      [
        { userId: 'alice', amountPaise: 6000 },
        { userId: 'bob', amountPaise: 4000 },
      ]
    );

    expect(
      result.filter((row) => row.participantUserId === 'alice').map((row) => row.amountPaise)
    ).toEqual([3000, 2000]);
    expect(
      result.filter((row) => row.participantUserId === 'bob').map((row) => row.amountPaise)
    ).toEqual([3000, 2000]);
    expect(
      result
        .filter((row) => row.payerUserId === 'alice')
        .reduce((sum, row) => sum + row.amountPaise, 0)
    ).toBe(6000);
    expect(
      result
        .filter((row) => row.payerUserId === 'bob')
        .reduce((sum, row) => sum + row.amountPaise, 0)
    ).toBe(4000);
    const pairBalances = calculatePairBalances(
      result.map((row) => ({
        payerUserId: row.payerUserId,
        participantUserId: row.participantUserId,
        amountPaise: row.amountPaise,
      })),
      []
    );
    expect(
      pairBalances.find((row) => row.userId === 'alice' && row.otherUserId === 'bob')?.netPaise
    ).toBe(1000);
  });

  it('keeps Bob owing Alice ₹50 on a ₹100 equal split', () => {
    const allocation = allocateExpensePayerShares(
      [
        { userId: 'alice', amountPaise: 5000 },
        { userId: 'bob', amountPaise: 5000 },
      ],
      [{ userId: 'alice', amountPaise: 10000 }]
    );

    const balances = calculatePairBalances(
      allocation.map((row) => ({
        payerUserId: row.payerUserId,
        participantUserId: row.participantUserId,
        amountPaise: row.amountPaise,
      })),
      []
    );
    expect(
      balances.find((row) => row.userId === 'alice' && row.otherUserId === 'bob')?.netPaise
    ).toBe(5000);
  });

  it('conserves both participant shares and payer totals when every cell rounds fractionally', () => {
    const allocation = allocateExpensePayerShares(
      [
        { userId: 'alice', amountPaise: 2 },
        { userId: 'bob', amountPaise: 2 },
        { userId: 'carol', amountPaise: 2 },
      ],
      [
        { userId: 'payer-a', amountPaise: 2 },
        { userId: 'payer-b', amountPaise: 2 },
        { userId: 'payer-c', amountPaise: 2 },
      ]
    );

    for (const userId of ['alice', 'bob', 'carol']) {
      expect(
        allocation
          .filter((row) => row.participantUserId === userId)
          .reduce((sum, row) => sum + row.amountPaise, 0)
      ).toBe(2);
    }
    for (const userId of ['payer-a', 'payer-b', 'payer-c']) {
      expect(
        allocation
          .filter((row) => row.payerUserId === userId)
          .reduce((sum, row) => sum + row.amountPaise, 0)
      ).toBe(2);
    }
  });

  it('keeps every allocated cell within its proportional floor/ceiling for small ledgers', () => {
    for (let total = 1; total <= 7; total++) {
      for (let shareCount = 1; shareCount <= Math.min(3, total); shareCount++) {
        for (let payerCount = 1; payerCount <= Math.min(3, total); payerCount++) {
          for (const shareAmounts of positivePartitions(total, shareCount)) {
            for (const payerAmounts of positivePartitions(total, payerCount)) {
              const allocations = allocateExpensePayerShares(
                shareAmounts.map((amountPaise, index) => ({ userId: `s${index}`, amountPaise })),
                payerAmounts.map((amountPaise, index) => ({ userId: `p${index}`, amountPaise }))
              );

              shareAmounts.forEach((shareAmount, row) => {
                const actual = allocations
                  .filter((allocation) => allocation.participantUserId === `s${row}`)
                  .reduce((sum, allocation) => sum + allocation.amountPaise, 0);
                expect(actual).toBe(shareAmount);
                payerAmounts.forEach((payerAmount, column) => {
                  const cell = allocations.find(
                    (allocation) =>
                      allocation.participantUserId === `s${row}` &&
                      allocation.payerUserId === `p${column}`
                  )!.amountPaise;
                  const numerator = shareAmount * payerAmount;
                  const lower = Math.floor(numerator / total);
                  expect(cell).toBeGreaterThanOrEqual(lower);
                  expect(cell).toBeLessThanOrEqual(Math.ceil(numerator / total));
                });
              });

              payerAmounts.forEach((payerAmount, column) => {
                expect(
                  allocations
                    .filter((allocation) => allocation.payerUserId === `p${column}`)
                    .reduce((sum, allocation) => sum + allocation.amountPaise, 0)
                ).toBe(payerAmount);
              });
            }
          }
        }
      }
    }
  });

  it('rejects invalid shares and duplicate or invalid payers', () => {
    expect(() =>
      allocateExpensePayerShares(
        [{ userId: 'a', amountPaise: -1 }],
        [{ userId: 'b', amountPaise: 1 }]
      )
    ).toThrow();
    expect(() =>
      allocateExpensePayerShares(
        [{ userId: 'a', amountPaise: 2 }],
        [{ userId: 'b', amountPaise: 1 }]
      )
    ).toThrow();
    expect(() =>
      allocateExpensePayerShares(
        [{ userId: 'a', amountPaise: 1 }],
        [
          { userId: 'b', amountPaise: 1 },
          { userId: 'b', amountPaise: 0 },
        ]
      )
    ).toThrow();
  });
});

describe('calculatePairBalances', () => {
  it('computes simple A→B balance', () => {
    // A paid ₹100, B owes A ₹50 (equal split)
    const ledger: RawLedgerEntry[] = [
      { payerUserId: 'A', participantUserId: 'A', amountPaise: 5000 },
      { payerUserId: 'A', participantUserId: 'B', amountPaise: 5000 },
    ];
    const results = calculatePairBalances(ledger, []);
    const bPerspective = results.find((r) => r.userId === 'B' && r.otherUserId === 'A');
    expect(bPerspective?.netPaise).toBe(-5000); // B owes A
    const aPerspective = results.find((r) => r.userId === 'A' && r.otherUserId === 'B');
    expect(aPerspective?.netPaise).toBe(5000); // A is owed by B
  });

  it('nets multiple expenses between same pair', () => {
    const ledger: RawLedgerEntry[] = [
      { payerUserId: 'A', participantUserId: 'B', amountPaise: 5000 },
      { payerUserId: 'B', participantUserId: 'A', amountPaise: 3000 },
    ];
    const results = calculatePairBalances(ledger, []);
    const aPerspective = results.find((r) => r.userId === 'A' && r.otherUserId === 'B');
    // A is owed 5000 by B, A owes 3000 to B → net A is owed 2000
    expect(aPerspective?.netPaise).toBe(2000);
  });

  it('skips self-payments', () => {
    const ledger: RawLedgerEntry[] = [
      { payerUserId: 'A', participantUserId: 'A', amountPaise: 5000 },
    ];
    const results = calculatePairBalances(ledger, []);
    expect(results.length).toBe(0);
  });

  it('applies confirmed settlements', () => {
    const ledger: RawLedgerEntry[] = [
      { payerUserId: 'A', participantUserId: 'B', amountPaise: 5000 },
    ];
    const settlements: SettledEntry[] = [
      { payerUserId: 'B', recipientUserId: 'A', amountPaise: 5000 },
    ];
    const results = calculatePairBalances(ledger, settlements);
    // After settlement, they're even → results should be empty (filtered 0)
    const aPerspective = results.find((r) => r.userId === 'A');
    expect(aPerspective).toBeUndefined();
  });

  it('settles the exact ₹25 share of a ₹50 two-person expense', () => {
    const ledger: RawLedgerEntry[] = [
      { payerUserId: 'A', participantUserId: 'A', amountPaise: 2500 },
      { payerUserId: 'A', participantUserId: 'B', amountPaise: 2500 },
    ];
    const settled: SettledEntry[] = [{ payerUserId: 'B', recipientUserId: 'A', amountPaise: 2500 }];

    expect(
      calculatePairBalances(ledger, []).find(
        (balance) => balance.userId === 'A' && balance.otherUserId === 'B'
      )?.netPaise
    ).toBe(2500);
    expect(calculatePairBalances(ledger, settled)).toHaveLength(0);
  });

  it('keeps the unpaid remainder after a partial settlement', () => {
    const ledger: RawLedgerEntry[] = [
      { payerUserId: 'A', participantUserId: 'B', amountPaise: 5000 },
    ];
    const settled: SettledEntry[] = [{ payerUserId: 'B', recipientUserId: 'A', amountPaise: 2500 }];
    const aBalance = calculatePairBalances(ledger, settled).find(
      (balance) => balance.userId === 'A' && balance.otherUserId === 'B'
    );

    expect(aBalance?.netPaise).toBe(2500);
  });

  it('filters by groupId', () => {
    const ledger: RawLedgerEntry[] = [
      { payerUserId: 'A', participantUserId: 'B', amountPaise: 5000, groupId: 'g1' },
      { payerUserId: 'A', participantUserId: 'B', amountPaise: 3000, groupId: 'g2' },
    ];
    const resultsG1 = calculatePairBalances(ledger, [], 'g1');
    const aPerspective = resultsG1.find((r) => r.userId === 'A' && r.otherUserId === 'B');
    expect(aPerspective?.netPaise).toBe(5000);
  });

  it('rejects unsafe integers and NaN in ledgerEntries and settlements', () => {
    expect(() =>
      calculatePairBalances(
        [{ payerUserId: 'A', participantUserId: 'B', amountPaise: Number.NaN }],
        []
      )
    ).toThrow();
    expect(() =>
      calculatePairBalances([{ payerUserId: 'A', participantUserId: 'B', amountPaise: 10.5 }], [])
    ).toThrow();
    expect(() =>
      calculatePairBalances(
        [{ payerUserId: 'A', participantUserId: 'B', amountPaise: Number.MAX_SAFE_INTEGER + 1 }],
        []
      )
    ).toThrow();
    expect(() =>
      calculatePairBalances(
        [],
        [{ payerUserId: 'B', recipientUserId: 'A', amountPaise: Number.NaN }]
      )
    ).toThrow();
    expect(() =>
      calculatePairBalances(
        [
          { payerUserId: 'A', participantUserId: 'B', amountPaise: Number.MAX_SAFE_INTEGER },
          { payerUserId: 'A', participantUserId: 'B', amountPaise: 1 },
        ],
        []
      )
    ).toThrow();
  });
});

describe('simplifyDebts', () => {
  it('returns empty for empty input and all-zero balances', () => {
    expect(simplifyDebts([])).toEqual([]);
    const result = simplifyDebts([
      { userId: 'A', netPaise: 0 },
      { userId: 'B', netPaise: 0 },
    ]);
    expect(result).toHaveLength(0);
  });

  it('rejects duplicate or empty userId entries', () => {
    expect(() =>
      simplifyDebts([
        { userId: 'A', netPaise: 100 },
        { userId: 'A', netPaise: -100 },
      ])
    ).toThrow();
    expect(() =>
      simplifyDebts([
        { userId: ' ', netPaise: 100 },
        { userId: 'B', netPaise: -100 },
      ])
    ).toThrow();
  });

  it('collapses multi-party debt chains into minimal transfers', () => {
    // A owes B 4000, B owes C 4000, C owes D 2500 -> A=-4000, B=0, C=1500, D=2500
    const debts = simplifyDebts([
      { userId: 'A', netPaise: -4000 },
      { userId: 'B', netPaise: 0 },
      { userId: 'C', netPaise: 1500 },
      { userId: 'D', netPaise: 2500 },
    ]);
    expect(debts).toEqual([
      { fromUserId: 'A', toUserId: 'D', amountPaise: 2500 },
      { fromUserId: 'A', toUserId: 'C', amountPaise: 1500 },
    ]);
  });

  it('handles simple A owes B', () => {
    const result = simplifyDebts([
      { userId: 'A', netPaise: -5000 },
      { userId: 'B', netPaise: 5000 },
    ]);
    expect(result).toHaveLength(1);
    expect(result[0]?.fromUserId).toBe('A');
    expect(result[0]?.toUserId).toBe('B');
    expect(result[0]?.amountPaise).toBe(5000);
  });

  it('minimizes transactions: 3 people circular debt', () => {
    // A owes B 3000, B owes C 3000, C owes A 3000 → all zero net, no transactions
    const result = simplifyDebts([
      { userId: 'A', netPaise: 0 },
      { userId: 'B', netPaise: 0 },
      { userId: 'C', netPaise: 0 },
    ]);
    expect(result).toHaveLength(0);
  });

  it('minimizes transactions: A owes B and C', () => {
    const result = simplifyDebts([
      { userId: 'A', netPaise: -8000 },
      { userId: 'B', netPaise: 5000 },
      { userId: 'C', netPaise: 3000 },
    ]);
    // Should produce at most 2 transactions (A→B and A→C)
    expect(result.length).toBeLessThanOrEqual(2);
    const totalPaid = result.reduce((acc, d) => acc + d.amountPaise, 0);
    expect(totalPaid).toBe(8000);
  });

  it('throws if balances do not sum to zero', () => {
    expect(() =>
      simplifyDebts([
        { userId: 'A', netPaise: -5000 },
        { userId: 'B', netPaise: 6000 }, // sum = 1000 ≠ 0
      ])
    ).toThrow();
  });

  it('preserves net positions', () => {
    const balances = [
      { userId: 'A', netPaise: -9000 },
      { userId: 'B', netPaise: 4000 },
      { userId: 'C', netPaise: 5000 },
    ];
    const debts = simplifyDebts(balances);
    // Verify each user's net from the simplified debts matches original
    const netFromDebts: Record<string, number> = { A: 0, B: 0, C: 0 };
    for (const d of debts) {
      netFromDebts[d.fromUserId]! -= d.amountPaise;
      netFromDebts[d.toUserId]! += d.amountPaise;
    }
    expect(netFromDebts['A']).toBe(-9000);
    expect(netFromDebts['B']).toBe(4000);
    expect(netFromDebts['C']).toBe(5000);
  });

  it('rejects NaN, floats, unsafe integers, and 1-paise non-zero sums', () => {
    expect(() =>
      simplifyDebts([
        { userId: 'A', netPaise: Number.NaN },
        { userId: 'B', netPaise: 0 },
      ])
    ).toThrow();
    expect(() =>
      simplifyDebts([
        { userId: 'A', netPaise: 10.5 },
        { userId: 'B', netPaise: -10.5 },
      ])
    ).toThrow();
    expect(() =>
      simplifyDebts([
        { userId: 'A', netPaise: Number.MAX_SAFE_INTEGER + 1 },
        { userId: 'B', netPaise: -(Number.MAX_SAFE_INTEGER + 1) },
      ])
    ).toThrow();
    // Previously allowed 1 paise error; must now throw strictly
    expect(() =>
      simplifyDebts([
        { userId: 'A', netPaise: -5000 },
        { userId: 'B', netPaise: 5001 },
      ])
    ).toThrow();
    expect(() =>
      simplifyDebts([
        { userId: 'A', netPaise: -5001 },
        { userId: 'B', netPaise: 5000 },
      ])
    ).toThrow();
  });

  it('verifies sum with BigInt at MAX_SAFE_INTEGER scale without overflow', () => {
    const debts = simplifyDebts([
      { userId: 'A', netPaise: Number.MAX_SAFE_INTEGER },
      { userId: 'B', netPaise: -Number.MAX_SAFE_INTEGER },
    ]);
    expect(debts).toEqual([
      { fromUserId: 'B', toUserId: 'A', amountPaise: Number.MAX_SAFE_INTEGER },
    ]);
  });

  it('finds optimal zero-sum subset partition via bitmask DP (beats greedy)', () => {
    // Greedy max-heap matches +11 with -8 leaving +3 -> 5 transfers.
    // Optimal partition {+11, -7, -4} and {+10, -8, -2} needs only 4 transfers.
    const balances = [
      { userId: 'A', netPaise: 11 },
      { userId: 'B', netPaise: 10 },
      { userId: 'C', netPaise: -8 },
      { userId: 'D', netPaise: -7 },
      { userId: 'E', netPaise: -4 },
      { userId: 'F', netPaise: -2 },
    ];
    const debts = simplifyDebts(balances);
    expect(debts).toHaveLength(4);

    const net = new Map<string, number>(balances.map((b) => [b.userId, 0]));
    for (const d of debts) {
      net.set(d.fromUserId, net.get(d.fromUserId)! - d.amountPaise);
      net.set(d.toUserId, net.get(d.toUserId)! + d.amountPaise);
    }
    for (const b of balances) {
      expect(net.get(b.userId)).toBe(b.netPaise);
    }
  });

  it('cancels exact +v/-v pairs first and handles n=16 DP boundary', () => {
    // 2 exact pairs (+100/-100, +200/-200) + 12 nodes forming 4 disjoint 3-node components (total 16)
    const balances = [
      { userId: 'P1', netPaise: 100 },
      { userId: 'P2', netPaise: -100 },
      { userId: 'P3', netPaise: 200 },
      { userId: 'P4', netPaise: -200 },
      // Component 1: +11, -7, -4 -> 2 transfers
      { userId: 'C1a', netPaise: 11 },
      { userId: 'C1b', netPaise: -7 },
      { userId: 'C1c', netPaise: -4 },
      // Component 2: +17, -9, -8 -> 2 transfers
      { userId: 'C2a', netPaise: 17 },
      { userId: 'C2b', netPaise: -9 },
      { userId: 'C2c', netPaise: -8 },
      // Component 3: +25, -13, -12 -> 2 transfers
      { userId: 'C3a', netPaise: 25 },
      { userId: 'C3b', netPaise: -13 },
      { userId: 'C3c', netPaise: -12 },
      // Component 4: +31, -16, -15 -> 2 transfers
      { userId: 'C4a', netPaise: 31 },
      { userId: 'C4b', netPaise: -16 },
      { userId: 'C4c', netPaise: -15 },
    ];
    const debts = simplifyDebts(balances);
    // 2 pair transfers + 4 * 2 component transfers = 10 transfers
    expect(debts).toHaveLength(10);

    const net = new Map<string, number>(balances.map((b) => [b.userId, 0]));
    for (const d of debts) {
      expect(d.amountPaise).toBeGreaterThan(0);
      net.set(d.fromUserId, net.get(d.fromUserId)! - d.amountPaise);
      net.set(d.toUserId, net.get(d.toUserId)! + d.amountPaise);
    }
    for (const b of balances) {
      expect(net.get(b.userId)).toBe(b.netPaise);
    }
  });

  it('handles n > 16 with exact pair cancellation + dynamic max-heap', () => {
    // 20 non-zero balances with no exact pairs (10 creditors, 10 debtors)
    const balances: { userId: string; netPaise: number }[] = [];
    let posSum = 0;
    for (let i = 0; i < 10; i++) {
      const val = 100 + i * 13;
      posSum += val;
      balances.push({ userId: `cred-${i}`, netPaise: val });
    }
    let negAssigned = 0;
    for (let i = 0; i < 9; i++) {
      const val = -(50 + i * 11);
      negAssigned += val;
      balances.push({ userId: `debt-${i}`, netPaise: val });
    }
    balances.push({ userId: 'debt-9', netPaise: -(posSum + negAssigned) });

    const debts = simplifyDebts(balances);
    expect(debts.length).toBeLessThanOrEqual(19);

    const net = new Map<string, number>(balances.map((b) => [b.userId, 0]));
    for (const d of debts) {
      expect(d.amountPaise).toBeGreaterThan(0);
      expect(d.fromUserId).not.toBe(d.toUserId);
      net.set(d.fromUserId, net.get(d.fromUserId)! - d.amountPaise);
      net.set(d.toUserId, net.get(d.toUserId)! + d.amountPaise);
    }
    for (const b of balances) {
      expect(net.get(b.userId)).toBe(b.netPaise);
    }
  });

  it('preserves net balances across deterministic randomized graphs for both n<=16 and n>16', () => {
    let seed = 0x98765432;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    for (const count of [6, 12, 16, 22]) {
      for (let trial = 0; trial < 20; trial++) {
        const balances = Array.from({ length: count }, (_, idx) => ({
          userId: `u${idx}`,
          netPaise: 0,
        }));
        for (let edge = 0; edge < count * 2; edge++) {
          const from = Math.floor(random() * count);
          const to = Math.floor(random() * count);
          if (from === to) continue;
          const amt = 1 + Math.floor(random() * 5000);
          balances[from]!.netPaise -= amt;
          balances[to]!.netPaise += amt;
        }
        const nonZeroCount = balances.filter((b) => b.netPaise !== 0).length;
        const debts = simplifyDebts(balances);
        if (nonZeroCount > 0) {
          expect(debts.length).toBeLessThanOrEqual(nonZeroCount - 1);
        }

        const net = new Map<string, number>(balances.map((b) => [b.userId, 0]));
        for (const d of debts) {
          expect(d.amountPaise).toBeGreaterThan(0);
          expect(d.fromUserId).not.toBe(d.toUserId);
          net.set(d.fromUserId, net.get(d.fromUserId)! - d.amountPaise);
          net.set(d.toUserId, net.get(d.toUserId)! + d.amountPaise);
        }
        for (const b of balances) {
          expect(net.get(b.userId)).toBe(b.netPaise);
        }
      }
    }
  });
});

describe('aggregateBalance', () => {
  it('calculates user totals from pair balances', () => {
    const pairBalances = [
      { userId: 'A', otherUserId: 'B', netPaise: 5000 },
      { userId: 'A', otherUserId: 'C', netPaise: -3000 },
      { userId: 'B', otherUserId: 'A', netPaise: -5000 },
      { userId: 'C', otherUserId: 'A', netPaise: 3000 },
    ];
    const result = aggregateBalance(pairBalances, 'A');
    expect(result.owedToPaise).toBe(5000);
    expect(result.owingPaise).toBe(3000);
    expect(result.netPaise).toBe(2000);
  });

  it('returns zeros for unknown user', () => {
    const result = aggregateBalance([], 'Z');
    expect(result.netPaise).toBe(0);
    expect(result.owedToPaise).toBe(0);
    expect(result.owingPaise).toBe(0);
  });
});
