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

const MoneyDecimal = Decimal.clone({ precision: 60, rounding: Decimal.ROUND_HALF_UP });
const MAX_EXPRESSION_LENGTH = 120;
const MAX_EXPRESSION_TOKENS = 64;
const MAX_PAREN_DEPTH = 12;
const MAX_EXPRESSION_PAISE = 100_000_000_000;

/** Format paise as an INR string: 10050 → "₹100.50" */
export function formatINR(paise: number): string {
  if (!Number.isSafeInteger(paise)) {
    throw new Error(`formatINR: paise must be a safe integer, got ${paise}`);
  }
  const isNegative = paise < 0;
  const abs = Math.abs(paise);
  const rupees = Math.floor(abs / 100);
  const paiseRemainder = abs % 100;
  const formattedRupees = new Intl.NumberFormat('en-IN', {
    maximumFractionDigits: 0,
  }).format(rupees);
  const formattedPaise = String(paiseRemainder).padStart(2, '0');
  return `${isNegative ? '-' : ''}₹${formattedRupees}.${formattedPaise}`;
}

/** Format paise as compact form: 150000 → "₹1,500" */
export function formatINRCompact(paise: number): string {
  if (!Number.isSafeInteger(paise)) {
    throw new Error(`formatINRCompact: paise must be a safe integer, got ${paise}`);
  }
  const isNegative = paise < 0;
  const abs = Math.abs(paise);
  const rupees = abs / 100;
  const prefix = isNegative ? '-' : '';
  if (rupees >= 100000) {
    return `${prefix}₹${(rupees / 100000).toFixed(1)}L`;
  }
  if (rupees >= 1000) {
    return `${prefix}₹${(rupees / 1000).toFixed(1)}K`;
  }
  return `${prefix}${formatINR(abs).replace(/^-/, '')}`;
}

/**
 * Parse a rupee string to paise.
 * Accepts: "100", "100.50", "₹100.50", "1,00,000"
 * Returns null for invalid input.
 */
export function parseINR(value: string): number | null {
  if (typeof value !== 'string') return null;
  const rupeeSymbolIndex = value.indexOf('₹');
  if (rupeeSymbolIndex > 0 || value.indexOf('₹', rupeeSymbolIndex + 1) !== -1) return null;
  const normalized = value.replace(/[₹\s]/g, '').trim();
  const hasCommas = normalized.includes(',');
  const validGroupedAmount =
    /^-?(?:\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3})(?:\.\d{0,2})?$/.test(normalized);
  if (hasCommas ? !validGroupedAmount : !/^-?\d+(\.\d{0,2})?$/.test(normalized)) return null;
  const cleaned = normalized.replace(/,/g, '');
  if (cleaned.startsWith('-')) return null; // amounts cannot be negative in normal flow
  // Convert to paise using integer math to avoid floating point errors
  const parts = cleaned.split('.');
  const rupeeStr = parts[0] ?? '0';
  const significantRupees = rupeeStr.replace(/^0+(?=\d)/, '');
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

export interface AmountExpressionResult {
  paise: number | null;
  isExpression: boolean;
  error?: string;
}

type ExprToken =
  | { type: 'NUMBER'; value: string }
  | { type: 'PLUS' | 'MINUS' | 'STAR' | 'SLASH' | 'PERCENT' | 'LPAREN' | 'RPAREN' };

class ExpressionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExpressionError';
  }
}

function tokenizeAmountExpression(raw: string): ExprToken[] {
  const tokens: ExprToken[] = [];
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i]!;

    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    if (ch === '₹') {
      i++;
      while (i < raw.length && /\s/.test(raw[i]!)) {
        i++;
      }
      if (i >= raw.length || !/[\d.]/.test(raw[i]!)) {
        throw new ExpressionError('Currency symbol ₹ must precede a number');
      }
      continue;
    }

    if (ch === '+') {
      tokens.push({ type: 'PLUS' });
      i++;
    } else if (ch === '-') {
      tokens.push({ type: 'MINUS' });
      i++;
    } else if (ch === '*') {
      tokens.push({ type: 'STAR' });
      i++;
    } else if (ch === '/') {
      tokens.push({ type: 'SLASH' });
      i++;
    } else if (ch === '%') {
      tokens.push({ type: 'PERCENT' });
      i++;
    } else if (ch === '(') {
      tokens.push({ type: 'LPAREN' });
      i++;
    } else if (ch === ')') {
      tokens.push({ type: 'RPAREN' });
      i++;
    } else if (/[\d.]/.test(ch)) {
      const start = i;
      while (i < raw.length && /[\d.,]/.test(raw[i]!)) {
        i++;
      }
      const numStr = raw.slice(start, i);
      const hasCommas = numStr.includes(',');
      const validWithCommas = /^(?:\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3})(?:\.\d+)?$/.test(
        numStr
      );
      const validPlain = /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(numStr);
      if (hasCommas ? !validWithCommas : !validPlain) {
        throw new ExpressionError(`Invalid number "${numStr}"`);
      }
      tokens.push({ type: 'NUMBER', value: numStr.replace(/,/g, '') });
    } else {
      throw new ExpressionError(`Unexpected character "${ch}"`);
    }

    if (tokens.length > MAX_EXPRESSION_TOKENS) {
      throw new ExpressionError(`Expression exceeds maximum of ${MAX_EXPRESSION_TOKENS} tokens`);
    }
  }

  if (tokens.length === 0) {
    throw new ExpressionError('Amount is required');
  }

  return tokens;
}

function evaluateTokens(tokens: ExprToken[]): Decimal {
  let pos = 0;
  let parenDepth = 0;

  const peek = (): ExprToken | undefined => tokens[pos];
  const consume = (): ExprToken => tokens[pos++]!;

  const resolveValue = (node: { value: Decimal; isRawPercent: boolean }): Decimal =>
    node.isRawPercent ? node.value.div(100) : node.value;

  const parsePrimary = (): { value: Decimal; isRawPercent: boolean } => {
    const tok = peek();
    if (!tok) {
      throw new ExpressionError('Unexpected end of expression');
    }
    if (tok.type === 'NUMBER') {
      consume();
      return { value: new MoneyDecimal(tok.value), isRawPercent: false };
    }
    if (tok.type === 'LPAREN') {
      consume();
      parenDepth++;
      if (parenDepth > MAX_PAREN_DEPTH) {
        throw new ExpressionError(`Parentheses depth exceeds maximum of ${MAX_PAREN_DEPTH}`);
      }
      const inner = parseExpr();
      if (peek()?.type !== 'RPAREN') {
        throw new ExpressionError('Mismatched parentheses');
      }
      consume();
      parenDepth--;
      return { value: inner, isRawPercent: false };
    }
    throw new ExpressionError('Invalid expression syntax');
  };

  const parsePostfix = (): { value: Decimal; isRawPercent: boolean } => {
    const node = parsePrimary();
    if (peek()?.type === 'PERCENT') {
      consume();
      if (peek()?.type === 'PERCENT') {
        throw new ExpressionError('Invalid consecutive percentage operators');
      }
      return { value: node.value, isRawPercent: true };
    }
    return node;
  };

  const parseUnary = (): { value: Decimal; isRawPercent: boolean } => {
    const tok = peek();
    if (tok?.type === 'PLUS' || tok?.type === 'MINUS') {
      consume();
      const inner = resolveValue(parsePostfix());
      return {
        value: tok.type === 'MINUS' ? inner.negated() : inner,
        isRawPercent: false,
      };
    }
    return parsePostfix();
  };

  const parseTerm = (): { value: Decimal; isRawPercent: boolean } => {
    let left = parseUnary();
    while (peek()?.type === 'STAR' || peek()?.type === 'SLASH') {
      const op = consume();
      const right = parseUnary();
      const leftVal = resolveValue(left);
      const rightVal = resolveValue(right);
      if (op.type === 'SLASH' && rightVal.isZero()) {
        throw new ExpressionError('Division by zero');
      }
      left = {
        value: op.type === 'STAR' ? leftVal.times(rightVal) : leftVal.div(rightVal),
        isRawPercent: false,
      };
    }
    return left;
  };

  const parseExpr = (): Decimal => {
    let acc = resolveValue(parseTerm());
    while (peek()?.type === 'PLUS' || peek()?.type === 'MINUS') {
      const op = consume();
      const right = parseTerm();
      if (right.isRawPercent) {
        const rate = right.value.div(100);
        acc =
          op.type === 'PLUS'
            ? acc.times(new MoneyDecimal(1).plus(rate))
            : acc.times(new MoneyDecimal(1).minus(rate));
      } else {
        acc = op.type === 'PLUS' ? acc.plus(right.value) : acc.minus(right.value);
      }
    }
    return acc;
  };

  const result = parseExpr();
  if (pos !== tokens.length) {
    throw new ExpressionError('Unexpected token in expression');
  }
  return result;
}

/**
 * Evaluate a plain INR amount or arithmetic expression into integer paise.
 * Zero eval/Function; uses deterministic recursive-descent with 60-digit Decimal.
 */
export function evaluateAmountExpression(raw: string): AmountExpressionResult {
  if (typeof raw !== 'string') {
    return { paise: null, isExpression: false, error: 'Input must be a string' };
  }

  const isExpression = /[+\-*/%()]/.test(raw);

  if (raw.length > MAX_EXPRESSION_LENGTH) {
    return {
      paise: null,
      isExpression,
      error: `Expression exceeds maximum length of ${MAX_EXPRESSION_LENGTH} characters`,
    };
  }

  if (raw.trim() === '') {
    return { paise: null, isExpression: false, error: 'Amount is required' };
  }

  if (!isExpression) {
    const parsed = parseINR(raw);
    if (parsed === null) {
      return { paise: null, isExpression: false, error: 'Invalid INR amount' };
    }
    if (parsed > MAX_EXPRESSION_PAISE) {
      return {
        paise: null,
        isExpression: false,
        error: 'Amount exceeds maximum allowed limit',
      };
    }
    return { paise: parsed, isExpression: false };
  }

  try {
    const tokens = tokenizeAmountExpression(raw);
    const resultRupees = evaluateTokens(tokens);
    if (!resultRupees.isFinite()) {
      return { paise: null, isExpression: true, error: 'Result is not finite' };
    }
    const paiseDecimal = resultRupees.times(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
    if (paiseDecimal.lt(0)) {
      return { paise: null, isExpression: true, error: 'Amount cannot be negative' };
    }
    if (paiseDecimal.gt(MAX_EXPRESSION_PAISE)) {
      return {
        paise: null,
        isExpression: true,
        error: 'Amount exceeds maximum allowed limit',
      };
    }
    return { paise: paiseDecimal.toNumber(), isExpression: true };
  } catch (err) {
    return {
      paise: null,
      isExpression: true,
      error: err instanceof ExpressionError ? err.message : 'Invalid expression',
    };
  }
}

/**
 * Convert rupee decimal to paise (exact integer).
 * Uses 60-digit Decimal arithmetic with ROUND_HALF_UP.
 */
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

/** Convert paise to rupees as a JS number */
export function paiseToRupees(paise: number): number {
  assertSignedPaise(paise);
  return paise / 100;
}

/** Assert that a value is a valid paise integer */
export function assertPaise(value: unknown, name = 'value'): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      `${name} must be a non-negative safe integer paise, got ${JSON.stringify(value)}`
    );
  }
}

/** Assert signed paise (can be negative for net balances) */
export function assertSignedPaise(value: unknown, name = 'value'): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new Error(`${name} must be a safe integer paise, got ${JSON.stringify(value)}`);
  }
}
