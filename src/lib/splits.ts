/**
 * Fall Split — Split calculation engine
 *
 * All amounts in paise (integer). Never uses floating-point for money.
 *
 * Remainder distribution rule (documented):
 * When dividing P paise among N participants, each gets floor(P/N) paise.
 * The remainder (P mod N) is distributed one paise at a time to the first
 * (P mod N) participants in the order they appear in the input array.
 * This is deterministic and ensures sum(allocations) === totalPaise exactly.
 */

import type { SplitResult } from '../types';
import Decimal from 'decimal.js';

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
    if (allocationIndex === undefined)
      throw new Error(`${operation}: missing remainder allocation target`);
    amounts[allocationIndex] = amounts[allocationIndex]! + 1;
  }
  if (sumSafePaise(amounts, (amount) => amount, operation) !== totalPaise) {
    throw new Error(`${operation}: allocation did not reconcile to expense total`);
  }
  return amounts;
}

/**
 * A. Equal split
 * Divides totalPaise as evenly as possible.
 * Remainder is distributed to the first N participants (deterministic).
 */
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

  // Invariant: sum must equal total
  const sum = sumSafePaise(allocations, (a) => a.amountPaise, 'equalSplit');
  if (sum !== totalPaise) {
    throw new Error(`equalSplit: allocation sum ${sum} !== total ${totalPaise}`);
  }

  return { allocations, reconciled: true };
}

/**
 * B. Unequal split
 * Each participant has an explicitly assigned amount.
 * Validates that assignments sum to totalPaise.
 */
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

/**
 * Sum percentage values with high-precision Decimal arithmetic to prevent IEEE-754 drift
 * (e.g. 33.333 + 33.333 + 33.334 === 100, 14.1 + 14.2 + 71.7 === 100).
 */
export function sumPercentagesDecimal(values: number[]): number {
  let total = new CalculationDecimal(0);
  for (const value of values) {
    if (!Number.isFinite(value)) continue;
    total = total.plus(value.toString());
  }
  return total.toNumber();
}

/**
 * C. Percentage split
 * Percentages must sum to exactly 100.
 * Monetary allocations are calculated from percentages.
 * Remainder after rounding is assigned to the largest-percentage participant.
 */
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

  // Allow only a tiny tolerance for values rounded by the percentage input UI.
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

/**
 * D. Shares/weights split
 * Participants have relative share weights (e.g. 2:1:1).
 * Proportional amounts calculated, remainder distributed by largest fractional part.
 */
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

/**
 * E. Itemized split
 * Items have their own participant allocations.
 * Each item's participant allocations must reconcile to the item total.
 * All items combined must reconcile to the expense total.
 */
export function itemizedSplit(
  totalPaise: number,
  items: {
    name: string;
    totalPaise: number;
    participants: { userId: string; amountPaise: number }[];
  }[]
): SplitResult {
  if (!Number.isSafeInteger(totalPaise) || totalPaise <= 0) {
    throw new Error('itemizedSplit: totalPaise must be a positive integer');
  }
  if (items.length === 0) {
    throw new Error('itemizedSplit: at least one item required');
  }

  // Validate each item
  for (const item of items) {
    if (!isSafePaise(item.totalPaise)) {
      throw new Error(`itemizedSplit: item "${item.name}" has invalid totalPaise`);
    }
    if (item.participants.length === 0) {
      throw new Error(`itemizedSplit: item "${item.name}" requires at least one participant`);
    }

    const seen = new Set<string>();
    for (const p of item.participants) {
      if (typeof p.userId !== 'string' || p.userId.trim() === '' || seen.has(p.userId)) {
        throw new Error(`itemizedSplit: item "${item.name}" has duplicate or invalid userId`);
      }
      seen.add(p.userId);
      if (!isSafePaise(p.amountPaise)) {
        throw new Error(
          `itemizedSplit: item "${item.name}" has invalid amountPaise for ${p.userId}`
        );
      }
    }

    const itemSum = sumSafePaise(item.participants, (p) => p.amountPaise, 'itemizedSplit');
    if (itemSum !== item.totalPaise) {
      throw new Error(
        `itemizedSplit: item "${item.name}" participant sum ${itemSum} !== item total ${item.totalPaise}`
      );
    }
  }

  // Validate items sum to expense total
  const itemsTotal = sumSafePaise(items, (item) => item.totalPaise, 'itemizedSplit');
  if (itemsTotal !== totalPaise) {
    throw new Error(`itemizedSplit: items total ${itemsTotal} !== expense total ${totalPaise}`);
  }

  // Aggregate per-user allocations across all items
  const userTotals = new Map<string, number>();
  for (const item of items) {
    for (const p of item.participants) {
      const userTotal = (userTotals.get(p.userId) ?? 0) + p.amountPaise;
      if (!Number.isSafeInteger(userTotal)) {
        throw new Error(
          `itemizedSplit: aggregate for ${p.userId} exceeds the safe integer paise range`
        );
      }
      userTotals.set(p.userId, userTotal);
    }
  }

  const allocations = Array.from(userTotals.entries()).map(([userId, amountPaise]) => ({
    userId,
    amountPaise,
  }));

  const sum = sumSafePaise(allocations, (a) => a.amountPaise, 'itemizedSplit');
  if (sum !== totalPaise) {
    throw new Error(`itemizedSplit: allocation sum ${sum} !== total ${totalPaise}`);
  }

  return { allocations, reconciled: true };
}

export interface ItemizedLineItem {
  name: string;
  totalPaise: number;
  participants: { userId: string; amountPaise: number }[];
  quantity?: number;
  unitPricePaise?: number;
  itemType?: string;
}

export interface ItemizedWithExtrasInput {
  items: ItemizedLineItem[];
  participantIds: string[];
  discountPaise?: number;
  taxPercent?: number;
  taxPaise?: number;
  tipPercent?: number;
  tipPaise?: number;
  applyTaxBeforeDiscount?: boolean;
}

export interface ItemizedWithExtrasResult {
  allocations: Map<string, number>;
  itemSubtotalPaise: number;
  discountPaise: number;
  taxPaise: number;
  tipPaise: number;
  grandTotalPaise: number;
}

function calculatePercentPaise(basePaise: number, percent: number, label: string): number {
  if (!Number.isFinite(percent) || percent < 0) {
    throw new Error(`calculateItemizedWithExtras: ${label} must be a non-negative finite number`);
  }
  const result = new CalculationDecimal(basePaise)
    .times(percent.toString())
    .div(100)
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  if (!result.isFinite() || result.gt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`calculateItemizedWithExtras: ${label} exceeds the safe integer paise range`);
  }
  const paise = result.toNumber();
  if (!isSafePaise(paise)) {
    throw new Error(`calculateItemizedWithExtras: ${label} must be a non-negative safe integer`);
  }
  return paise;
}

/**
 * F. Itemized split with discount, tax, and tip/service charge.
 * Distributes discount (0 <= discountPaise <= itemSubtotalPaise, with grandTotalPaise > 0),
 * tax (flat or % on discounted or pre-discount subtotal), and tip (flat or % on discounted subtotal)
 * proportionally using Hamilton largest-remainder so SUM(allocations) === grandTotalPaise
 * with zero paise leak and every share >= 0.
 * Under a 100% discount (discountedSubtotalPaise === 0) with flat tax/tip > 0, post-discount
 * extras fall back to pre-discount item shares (or equal weights if all are zero).
 */
export function calculateItemizedWithExtras(
  input: ItemizedWithExtrasInput
): ItemizedWithExtrasResult {
  const { items, participantIds } = input;
  if (!Array.isArray(participantIds) || participantIds.length === 0) {
    throw new Error('calculateItemizedWithExtras: at least one participant required');
  }

  const participantSet = new Set<string>();
  for (const userId of participantIds) {
    if (typeof userId !== 'string' || userId.trim() === '' || participantSet.has(userId)) {
      throw new Error(
        'calculateItemizedWithExtras: participantIds must be unique, non-empty strings'
      );
    }
    participantSet.add(userId);
  }

  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('calculateItemizedWithExtras: at least one item required');
  }

  for (const item of items) {
    if (!isSafePaise(item.totalPaise)) {
      throw new Error(`calculateItemizedWithExtras: item "${item.name}" has invalid totalPaise`);
    }
    for (const p of item.participants) {
      if (!participantSet.has(p.userId)) {
        throw new Error(
          `calculateItemizedWithExtras: item "${item.name}" references unknown participant "${p.userId}"`
        );
      }
    }
  }

  const itemSubtotalPaise = sumSafePaise(
    items,
    (item) => item.totalPaise,
    'calculateItemizedWithExtras'
  );
  if (itemSubtotalPaise <= 0) {
    throw new Error('calculateItemizedWithExtras: itemSubtotalPaise must be a positive integer');
  }

  const itemizedResult = itemizedSplit(itemSubtotalPaise, items);
  const itemSubtotalByUser = new Map<string, number>(
    itemizedResult.allocations.map((allocation) => [allocation.userId, allocation.amountPaise])
  );
  const itemShares = participantIds.map((userId) => itemSubtotalByUser.get(userId) ?? 0);

  const discountPaise = input.discountPaise ?? 0;
  if (!isSafePaise(discountPaise) || discountPaise > itemSubtotalPaise) {
    throw new Error(
      'calculateItemizedWithExtras: discountPaise must satisfy 0 <= discountPaise <= itemSubtotalPaise'
    );
  }
  const discountedSubtotalPaise = itemSubtotalPaise - discountPaise;

  const applyTaxBeforeDiscount = input.applyTaxBeforeDiscount ?? false;
  if (input.taxPercent !== undefined && input.taxPaise !== undefined) {
    throw new Error('calculateItemizedWithExtras: provide either taxPercent or taxPaise, not both');
  }
  let taxPaise = 0;
  if (input.taxPaise !== undefined) {
    if (!isSafePaise(input.taxPaise)) {
      throw new Error('calculateItemizedWithExtras: taxPaise must be a non-negative safe integer');
    }
    taxPaise = input.taxPaise;
  } else if (input.taxPercent !== undefined) {
    const taxBase = applyTaxBeforeDiscount ? itemSubtotalPaise : discountedSubtotalPaise;
    taxPaise = calculatePercentPaise(taxBase, input.taxPercent, 'taxPercent');
  }

  if (input.tipPercent !== undefined && input.tipPaise !== undefined) {
    throw new Error('calculateItemizedWithExtras: provide either tipPercent or tipPaise, not both');
  }
  let tipPaise = 0;
  if (input.tipPaise !== undefined) {
    if (!isSafePaise(input.tipPaise)) {
      throw new Error('calculateItemizedWithExtras: tipPaise must be a non-negative safe integer');
    }
    tipPaise = input.tipPaise;
  } else if (input.tipPercent !== undefined) {
    tipPaise = calculatePercentPaise(discountedSubtotalPaise, input.tipPercent, 'tipPercent');
  }

  const grandTotalPaise = discountedSubtotalPaise + taxPaise + tipPaise;
  if (!Number.isSafeInteger(grandTotalPaise) || grandTotalPaise <= 0) {
    throw new Error('calculateItemizedWithExtras: grandTotalPaise must be a positive safe integer');
  }

  const discountShares =
    discountPaise > 0
      ? allocateProportionally(
          discountPaise,
          itemShares,
          (weight) => weight,
          'calculateItemizedWithExtras(discount)'
        )
      : participantIds.map(() => 0);

  const discountedShares = participantIds.map(
    (_, index) => itemShares[index]! - discountShares[index]!
  );
  const hasDiscountedWeights = discountedShares.some((weight) => weight > 0);
  const hasItemWeights = itemShares.some((weight) => weight > 0);
  const fallbackWeights = hasItemWeights ? itemShares : participantIds.map(() => 1);
  const postDiscountWeights = hasDiscountedWeights ? discountedShares : fallbackWeights;
  const preDiscountWeights = hasItemWeights ? itemShares : participantIds.map(() => 1);
  const taxWeights = applyTaxBeforeDiscount ? preDiscountWeights : postDiscountWeights;

  const taxShares =
    taxPaise > 0
      ? allocateProportionally(
          taxPaise,
          taxWeights,
          (weight) => weight,
          'calculateItemizedWithExtras(tax)'
        )
      : participantIds.map(() => 0);

  const tipShares =
    tipPaise > 0
      ? allocateProportionally(
          tipPaise,
          postDiscountWeights,
          (weight) => weight,
          'calculateItemizedWithExtras(tip)'
        )
      : participantIds.map(() => 0);

  const allocations = new Map<string, number>();
  let totalAllocated = 0;
  for (let i = 0; i < participantIds.length; i++) {
    const share = discountedShares[i]! + taxShares[i]! + tipShares[i]!;
    if (!isSafePaise(share)) {
      throw new Error(
        'calculateItemizedWithExtras: participant share must be a non-negative integer'
      );
    }
    allocations.set(participantIds[i]!, share);
    totalAllocated += share;
    if (!Number.isSafeInteger(totalAllocated)) {
      throw new Error('calculateItemizedWithExtras: allocation sum exceeds safe integer range');
    }
  }

  if (totalAllocated !== grandTotalPaise) {
    throw new Error(
      `calculateItemizedWithExtras: allocation sum ${totalAllocated} !== grandTotal ${grandTotalPaise}`
    );
  }

  return {
    allocations,
    itemSubtotalPaise,
    discountPaise,
    taxPaise,
    tipPaise,
    grandTotalPaise,
  };
}

export interface AdjustmentParticipant {
  userId: string;
  adjustmentPaise: number;
}

/**
 * G. Adjustment split (Equal +/- extra)
 * Each participant gets an equal share of (totalPaise - sum(adjustmentPaise)),
 * plus their signed adjustmentPaise. Remainder of basePool is distributed 1 paise
 * at a time to the first (basePool % n) participants.
 */
export function adjustmentSplit(
  totalPaise: number,
  participants: AdjustmentParticipant[]
): SplitResult {
  if (!Number.isSafeInteger(totalPaise) || totalPaise <= 0) {
    throw new Error(`adjustmentSplit: totalPaise must be a positive integer, got ${totalPaise}`);
  }
  if (!Array.isArray(participants) || participants.length === 0) {
    throw new Error('adjustmentSplit: at least one participant required');
  }

  const seen = new Set<string>();
  for (const p of participants) {
    if (typeof p.userId !== 'string' || p.userId.trim() === '' || seen.has(p.userId)) {
      throw new Error('adjustmentSplit: userId must be unique and non-empty');
    }
    seen.add(p.userId);
    if (!Number.isSafeInteger(p.adjustmentPaise)) {
      throw new Error(
        `adjustmentSplit: adjustmentPaise must be a safe integer for ${p.userId}, got ${p.adjustmentPaise}`
      );
    }
  }

  const sumAdjustments = sumSafePaise(participants, (p) => p.adjustmentPaise, 'adjustmentSplit');
  const basePoolDecimal = new CalculationDecimal(totalPaise).minus(sumAdjustments);
  if (basePoolDecimal.lt(0)) {
    throw new Error('adjustmentSplit: Adjustments exceed total expense');
  }
  if (!basePoolDecimal.isFinite() || basePoolDecimal.gt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('adjustmentSplit: base pool exceeds the safe integer paise range');
  }

  const basePool = basePoolDecimal.isZero() ? 0 : basePoolDecimal.toNumber();
  const n = participants.length;
  const base = Math.floor(basePool / n);
  const remainder = basePool % n;

  const allocations = participants.map((p, i) => {
    const baseShare = base + (i < remainder ? 1 : 0);
    const amountDecimal = new CalculationDecimal(baseShare).plus(p.adjustmentPaise);
    if (amountDecimal.lt(0)) {
      throw new Error(`adjustmentSplit: negative adjustment for ${p.userId} exceeds base share`);
    }
    if (!amountDecimal.isFinite() || amountDecimal.gt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(
        `adjustmentSplit: allocation for ${p.userId} exceeds the safe integer paise range`
      );
    }
    const amountPaise = amountDecimal.isZero() ? 0 : amountDecimal.toNumber();
    if (!isSafePaise(amountPaise)) {
      throw new Error(`adjustmentSplit: invalid allocation for ${p.userId}`);
    }
    return {
      userId: p.userId,
      amountPaise,
    };
  });

  const sum = sumSafePaise(allocations, (a) => a.amountPaise, 'adjustmentSplit');
  if (sum !== totalPaise) {
    throw new Error(`adjustmentSplit: allocation sum ${sum} !== total ${totalPaise}`);
  }

  return { allocations, reconciled: true };
}

/**
 * Validate multiple payer contributions
 */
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
