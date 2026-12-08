/**
 * Fall Split — Money utilities
 *
 * All monetary values are stored as INTEGER PAISE (100 paise = 1 INR).
 * Never use floating-point arithmetic for financial calculations.
 *
 * Sign convention:
 *   positive net_balance → user is owed money
 *   negative net_balance → user owes money
 *   zero                 → settled
 */

import Decimal from 'decimal.js';
import { formatINR, formatINRCompact, parseINR, type Paise, type SignedPaise } from './formatINR';

export { formatINR, formatINRCompact, parseINR, type Paise, type SignedPaise };

const MoneyDecimal = Decimal.clone({ precision: 60, rounding: Decimal.ROUND_HALF_UP });

/** Convert rupee number to exact integer paise using Decimal.ROUND_HALF_UP. */
export function rupeesToPaise(rupees: number): number {
  if (typeof rupees !== 'number' || !Number.isFinite(rupees) || rupees < 0) {
    throw new Error('rupeesToPaise: rupees must be a finite non-negative number');
  }
  const paiseDecimal = new MoneyDecimal(rupees.toString())
    .times(100)
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  if (!paiseDecimal.isFinite() || paiseDecimal.gt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('rupeesToPaise: amount exceeds the safe integer paise range');
  }
  const paise = paiseDecimal.toNumber();
  if (!Number.isSafeInteger(paise) || paise < 0) {
    throw new Error('rupeesToPaise: amount exceeds the safe integer paise range');
  }
  return paise;
}

/** Convert integer paise to rupees as a JS number. */
export function paiseToRupees(paise: number): number {
  assertSignedPaise(paise);
  return paise / 100;
}

/** Assert that a value is a valid non-negative integer paise amount. */
export function assertPaise(value: unknown, name = 'value'): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      `${name} must be a non-negative safe integer paise, got ${JSON.stringify(value)}`
    );
  }
}

/** Assert signed paise (can be negative for net balances). */
export function assertSignedPaise(value: unknown, name = 'value'): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new Error(`${name} must be a safe integer paise, got ${JSON.stringify(value)}`);
  }
}
