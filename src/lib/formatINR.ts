/**
 * Fall Split — Lightweight INR formatting and parsing utilities.
 *
 * Zero external dependencies (no decimal.js) so display-only components
 * and pages stay lightweight.
 *
 * All monetary values are integer PAISE (100 paise = 1 INR).
 */

/** Non-negative integer paise. */
export type Paise = number;

/** Signed integer paise (positive = owed, negative = owes). */
export type SignedPaise = number;

const INR_WHOLE_FORMATTER = new Intl.NumberFormat('en-IN', {
  maximumFractionDigits: 0,
});

/** Format paise as an INR string: 10050 → "₹100.50" */
export function formatINR(paise: SignedPaise): string {
  if (!Number.isSafeInteger(paise)) {
    throw new Error(`formatINR: paise must be a safe integer, got ${paise}`);
  }
  const isNegative = paise < 0;
  const abs = Math.abs(paise);
  const rupees = Math.floor(abs / 100);
  const paiseRemainder = abs % 100;
  const formattedRupees = INR_WHOLE_FORMATTER.format(rupees);
  const formattedPaise = String(paiseRemainder).padStart(2, '0');
  return `${isNegative ? '-' : ''}₹${formattedRupees}.${formattedPaise}`;
}

/**
 * Format paise in compact Indian units (K / L / Cr):
 * - < ₹1,000        → "₹999.99"
 * - ₹1,000 – ₹99.9K → "₹2.0K" (promotes to L when rounded K >= 100.0, i.e. >= ₹99,950)
 * - ₹1.0L – ₹99.9L  → "₹1.0L" (promotes to Cr when rounded L >= 100.0, i.e. >= ₹99,95,000)
 * - >= ₹1.0Cr       → "₹1.0Cr"
 */
export function formatINRCompact(paise: SignedPaise): string {
  if (!Number.isSafeInteger(paise)) {
    throw new Error(`formatINRCompact: paise must be a safe integer, got ${paise}`);
  }
  const isNegative = paise < 0;
  const abs = Math.abs(paise);
  const absRupees = abs / 100;
  const prefix = isNegative ? '-' : '';

  if (absRupees >= 10_000_000 || Math.round((absRupees / 100_000) * 10) >= 1000) {
    return `${prefix}₹${(absRupees / 10_000_000).toFixed(1)}Cr`;
  }
  if (absRupees >= 100_000 || Math.round((absRupees / 1000) * 10) >= 1000) {
    return `${prefix}₹${(absRupees / 100_000).toFixed(1)}L`;
  }
  if (absRupees >= 1000) {
    return `${prefix}₹${(absRupees / 1000).toFixed(1)}K`;
  }
  return `${prefix}${formatINR(abs)}`;
}

/**
 * Parse a non-negative rupee string to paise.
 * Accepts: "100", "100.", "100.50", ".50", ".5", "₹100.50", "1,00,000"
 * Returns null for invalid or negative input (e.g. "-100", "-.50").
 */
export function parseINR(value: string): Paise | null {
  if (typeof value !== 'string') return null;
  const rupeeSymbolIndex = value.indexOf('₹');
  if (rupeeSymbolIndex > 0 || value.indexOf('₹', rupeeSymbolIndex + 1) !== -1) return null;

  const normalized = value.replace(/[₹\s]/g, '').trim();
  if (!normalized) return null;

  const hasCommas = normalized.includes(',');
  const validGroupedAmount =
    /^-?(?:\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3})(?:\.\d{0,2})?$/.test(normalized);
  const validPlainAmount = /^-?(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(normalized);

  if (hasCommas ? !validGroupedAmount : !validPlainAmount) return null;

  const cleaned = normalized.replace(/,/g, '');
  if (cleaned.startsWith('-')) return null; // amounts cannot be negative in normal flow

  const parts = cleaned.split('.');
  const rupeeStr = parts[0] || '0';
  const significantRupees = rupeeStr.replace(/^0+(?=\d)/, '') || '0';
  if (significantRupees.length > 14) return null;

  const paiseStr = (parts[1] ?? '00').padEnd(2, '0').substring(0, 2);
  try {
    const totalPaise = BigInt(significantRupees) * 100n + BigInt(paiseStr);
    if (totalPaise > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(totalPaise);
  } catch {
    return null;
  }
}
