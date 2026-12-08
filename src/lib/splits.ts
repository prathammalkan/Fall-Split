/**
 * Fall Split — Core Split Calculation Engine
 *
 * All amounts in integer paise (100 paise = 1 INR).
 * Supports: Equal, Unequal (Exact), Percentage, Shares, and Multi-Payer validation.
 */

import Decimal from 'decimal.js';
import type { SplitResult } from '../types';

const CalculationDecimal = Decimal.clone({ precision: 60, rounding: Decimal.ROUND_FLOOR });

function isSafePaise(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function sumSafePaise<T>(values: T[], getAmount: (value: T) => number, operation: string): number {
  let sum = 0;
  for (const value of values) {
    sum += getAmount(value);
    if (!Number.isSafeInteger(sum)) {
      throw new Error(`${operation}: sum exceeds the safe integer paise range`);
    }
  }
  return sum;
}

export function allocateProportionally<T>(
  totalPaise: number,
  assignments: T[],
  getWeight: (assignment: T) => number,
  operation: string
): number[] {
  const weights = assignments.map(
    (assignment) => new CalculationDecimal(getWeight(assignment).toString())
  );
  const totalWeight = weights.reduce((sum, weight) => sum.plus(weight), new CalculationDecimal(0));
  if (!totalWeight.isFinite() || totalWeight.lte(0)) {
    throw new Error(`${operation}: total weight must be positive and finite`);
  }

  const total = new CalculationDecimal(totalPaise);
  const bases = weights.map((weight) => total.times(weight).dividedToIntegerBy(totalWeight));
  const remainders = weights.map((weight) => total.times(weight).mod(totalWeight));
  const amounts = bases.map((amount) => amount.toNumber());
  const remainder = totalPaise - sumSafePaise(amounts, (amount) => amount, operation);
  const order = remainders
    .map((fraction, index) => ({ index, fraction }))
    .sort((left, right) => right.fraction.comparedTo(left.fraction) || left.index - right.index);

  if (!Number.isSafeInteger(remainder) || remainder < 0 || remainder > assignments.length) {
    throw new Error(`${operation}: remainder could not be reconciled safely`);
  }
  for (let index = 0; index < remainder; index++) {
    const allocationIndex = order[index]?.index;
    if (allocationIndex === undefined) {
      throw new Error(`${operation}: missing remainder allocation target`);
    }
    amounts[allocationIndex] = amounts[allocationIndex]! + 1;
  }
  if (sumSafePaise(amounts, (amount) => amount, operation) !== totalPaise) {
    throw new Error(`${operation}: allocation did not reconcile to expense total`);
  }
  return amounts;
}

/** Divides totalPaise evenly; remainder goes 1 paise at a time to the first N participants. */
export function equalSplit(totalPaise: number, participantIds: string[]): SplitResult {
  if (!Number.isSafeInteger(totalPaise) || totalPaise <= 0) {
    throw new Error(`equalSplit: totalPaise must be a positive integer, got ${totalPaise}`);
  }
  if (participantIds.length === 0) {
    throw new Error('equalSplit: at least one participant required');
  }

  const seen = new Set<string>();
  for (const userId of participantIds) {
    if (typeof userId !== 'string' || userId.trim() === '' || seen.has(userId)) {
      throw new Error('equalSplit: participantIds must be unique, non-empty strings');
    }
    seen.add(userId);
  }

  const n = participantIds.length;
  const base = Math.floor(totalPaise / n);
  const remainder = totalPaise % n;

  const allocations = participantIds.map((userId, i) => ({
    userId,
    amountPaise: base + (i < remainder ? 1 : 0),
  }));

  const sum = sumSafePaise(allocations, (a) => a.amountPaise, 'equalSplit');
  if (sum !== totalPaise) {
    throw new Error(`equalSplit: allocation sum ${sum} !== total ${totalPaise}`);
  }

  return { allocations, reconciled: true };
}

/** Validates explicit participant amounts sum exactly to totalPaise. */
export function unequalSplit(
  totalPaise: number,
  assignments: { userId: string; amountPaise: number }[]
): SplitResult {
  if (!Number.isSafeInteger(totalPaise) || totalPaise <= 0) {
    throw new Error('unequalSplit: totalPaise must be a positive integer');
  }
  if (assignments.length === 0) {
    throw new Error('unequalSplit: at least one assignment required');
  }

  const seen = new Set<string>();
  for (const a of assignments) {
    if (typeof a.userId !== 'string' || a.userId.trim() === '' || seen.has(a.userId)) {
      throw new Error('unequalSplit: userId must be unique and non-empty');
    }
    seen.add(a.userId);
    if (!isSafePaise(a.amountPaise)) {
      throw new Error(
        `unequalSplit: amountPaise must be a non-negative integer for ${a.userId}, got ${a.amountPaise}`
      );
    }
  }

  const sum = sumSafePaise(assignments, (a) => a.amountPaise, 'unequalSplit');
  if (sum !== totalPaise) {
    throw new Error(
      `unequalSplit: amounts sum to ${sum} paise but expense total is ${totalPaise} paise`
    );
  }

  return {
    allocations: assignments.map((a) => ({ userId: a.userId, amountPaise: a.amountPaise })),
    reconciled: true,
  };
}

/** Sum percentage values using Decimal precision to avoid IEEE-754 drift. */
export function sumPercentagesDecimal(values: number[]): number {
  let total = new CalculationDecimal(0);
  for (const value of values) {
    if (!Number.isFinite(value)) continue;
    total = total.plus(value.toString());
  }
  return total.toNumber();
}

/** Allocates totalPaise proportionally by percentage (must sum to 100%). */
export function percentageSplit(
  totalPaise: number,
  assignments: { userId: string; percentage: number }[]
): SplitResult {
  if (!Number.isSafeInteger(totalPaise) || totalPaise <= 0) {
    throw new Error('percentageSplit: totalPaise must be a positive integer');
  }
  if (assignments.length === 0) {
    throw new Error('percentageSplit: at least one assignment required');
  }

  const seen = new Set<string>();
  for (const a of assignments) {
    if (typeof a.userId !== 'string' || a.userId.trim() === '' || seen.has(a.userId)) {
      throw new Error('percentageSplit: userId must be unique and non-empty');
    }
    seen.add(a.userId);
    if (!Number.isFinite(a.percentage) || a.percentage < 0 || a.percentage > 100) {
      throw new Error(`percentageSplit: invalid percentage ${a.percentage} for ${a.userId}`);
    }
  }

  const totalPct = assignments.reduce(
    (acc, assignment) => acc.plus(assignment.percentage.toString()),
    new CalculationDecimal(0)
  );
  if (totalPct.minus(100).abs().gt('0.0001')) {
    throw new Error(`percentageSplit: percentages sum to ${totalPct.toString()}, must equal 100`);
  }

  const amounts = allocateProportionally(
    totalPaise,
    assignments,
    (a) => a.percentage,
    'percentageSplit'
  );

  return {
    allocations: assignments.map((assignment, index) => ({
      userId: assignment.userId,
      amountPaise: amounts[index]!,
    })),
    reconciled: true,
  };
}

/** Allocates totalPaise proportionally by relative share weights (e.g. 2:1:1). */
export function sharesSplit(
  totalPaise: number,
  assignments: { userId: string; shares: number }[]
): SplitResult {
  if (!Number.isSafeInteger(totalPaise) || totalPaise <= 0) {
    throw new Error('sharesSplit: totalPaise must be a positive integer');
  }
  if (assignments.length === 0) {
    throw new Error('sharesSplit: at least one assignment required');
  }

  const seen = new Set<string>();
  for (const a of assignments) {
    if (typeof a.userId !== 'string' || a.userId.trim() === '' || seen.has(a.userId)) {
      throw new Error('sharesSplit: userId must be unique and non-empty');
    }
    seen.add(a.userId);
    if (!Number.isFinite(a.shares) || a.shares <= 0) {
      throw new Error(
        `sharesSplit: shares must be a positive finite number for ${a.userId}, got ${a.shares}`
      );
    }
  }

  const amounts = allocateProportionally(totalPaise, assignments, (a) => a.shares, 'sharesSplit');

  return {
    allocations: assignments.map((assignment, index) => ({
      userId: assignment.userId,
      amountPaise: amounts[index]!,
    })),
    reconciled: true,
  };
}

/** Validate that multi-payer contributions are positive integers summing to totalPaise. */
export function validateMultiplePayers(
  totalPaise: number,
  payers: { userId: string; amountPaise: number }[]
): void {
  if (!Number.isSafeInteger(totalPaise) || totalPaise <= 0) {
    throw new Error('validateMultiplePayers: totalPaise must be a positive integer');
  }
  if (payers.length === 0) {
    throw new Error('validateMultiplePayers: at least one payer required');
  }
  const seen = new Set<string>();
  for (const p of payers) {
    if (typeof p.userId !== 'string' || p.userId.trim() === '' || seen.has(p.userId)) {
      throw new Error('validateMultiplePayers: userId must be unique and non-empty');
    }
    seen.add(p.userId);
    if (!Number.isSafeInteger(p.amountPaise) || p.amountPaise <= 0) {
      throw new Error(
        `validateMultiplePayers: amountPaise must be a positive integer for ${p.userId}`
      );
    }
  }
  const sum = sumSafePaise(payers, (p) => p.amountPaise, 'validateMultiplePayers');
  if (sum !== totalPaise) {
    throw new Error(
      `validateMultiplePayers: payer contributions ${sum} !== expense total ${totalPaise}`
    );
  }
}
