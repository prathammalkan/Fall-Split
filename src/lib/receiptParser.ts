/**
 * On-device deterministic receipt text parser.
 * Extracts itemized lines, taxes (GST/CGST+SGST/TAX), discounts, tips/service charges,
 * and totals using pure regex/line scanning with zero external dependencies or eval.
 */

import Decimal from 'decimal.js';
import { parseINR } from './formatINR';

const ReceiptDecimal = Decimal.clone({ precision: 60, rounding: Decimal.ROUND_HALF_UP });

export interface ParsedReceiptItem {
  name: string;
  quantity: number;
  unitPricePaise: number;
  totalPaise: number;
}

export interface ParsedReceiptResult {
  items: ParsedReceiptItem[];
  subtotalPaise: number | null;
  taxPaise: number | null;
  taxPercent: number | null;
  discountPaise: number | null;
  tipPaise: number | null;
  tipPercent: number | null;
  roundOffPaise: number | null;
  grandTotalPaise: number | null;
  itemSubtotalPaise: number;
  skippedLines: string[];
}

const MAX_INPUT_CHARS = 50_000;
const MAX_LINES = 500;
const MAX_ITEM_PAISE = 100_000_000; // ₹10,00,000 per line sanity cap

const SEPARATOR_RE = /^[-=_*~.|:\s/\\]+$/;
const DATE_OR_TIME_RE =
  /^(?:date|time)\b|\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b|\b\d{1,2}:\d{2}(?::\d{2})?\s*(?:am|pm)?\b/i;

const HEADER_NOISE_RE =
  /\b(?:thank\s*you|thanks|visit\s*again|welcome|have\s*a\s*(?:nice|great)\s*day|gstin|fssai|cin\b|pan\b|tin\b|tax\s*invoice|invoice|receipt|bill\s*(?:no|num|#)|order\s*(?:no|num|id|#)|token\s*(?:no|#)?|table\s*(?:no|#)?|seat\b|cashier|server\b|waiter|tel\b|phone|mobile|mob\b|fax\b|email|www\.|https?:\/\/|pin\s*code|pincode|road\b|street\b|avenue\b|floor\b|sector\b|phase\b|block\b|opp\.?\b|near\b|address|cash\b|card\b|visa\b|mastercard|rupay|upi\b|gpay|phonepe|paytm|paid\b|change\b|balance\b|total\s*items|total\s*qty|you\s*saved|savings|particulars|description|hsn\b|sac\b)\b/i;

const ROUND_OFF_RE = /\b(?:round[\s-]*off|roundoff|rounding(?:\s+adj(?:ustment)?)?)\b/i;

const ADDRESS_CITY_RE =
  /\b(?:bengaluru|bangalore|mumbai|delhi|new\s*delhi|hyderabad|chennai|pune|kolkata|ahmedabad|jaipur|karnataka|maharashtra|tamil\s*nadu|telangana|india)\b/i;

const TABLE_HEADER_RE =
  /^(?:item|items|description|particulars)\s+(?:qty|rate|price|amt|amount)\b/i;

const SUBTOTAL_RE = /\b(?:sub[\s-]*total|item[\s-]*total|food[\s-]*total)\b/i;

const GRAND_TOTAL_RE =
  /\b(?:grand\s*total|net\s*total|net\s*payable|total\s*payable|amount\s*payable|bill\s*total|total\s*amount|total\s*due|amount\s*due)\b|^total\b/i;

const NON_MONEY_TOTAL_RE =
  /\btotal\s*(?:items|qty|quantity|pieces|pcs|units|tax|gst|discount|savings)\b/i;

const TAX_RE = /\b(?:cgst|sgst|igst|utgst|gst|vat|tax)\b/i;
const TAX_NOISE_RE = /\b(?:gstin|tax\s*invoice|tax\s*id|tax\s*no|tax\s*summary|hsn|sac)\b/i;
const TOTAL_TAX_SUMMARY_RE = /\b(?:total\s*(?:gst|tax)|gst\s*total|tax\s*total)\b/i;

const DISCOUNT_RE =
  /\b(?:discount|disc\.?|coupon|promo(?:\s*code)?|voucher|cashback)\b|\b\d+(?:\.\d{1,2})?\s*%\s*off\b/i;
const DISCOUNT_NOISE_RE = /\b(?:after\s*discount|before\s*discount|pre[\s-]*discount)\b/i;

const TIP_RE = /\b(?:tip|gratuity|service\s*charge|s\.?\s*charge|srv\.?\s*chg)\b/i;

interface ParsedMoney {
  paise: number;
  isNegative: boolean;
  hasCurrencyOrDecimal: boolean;
}

function parseMoneyToken(rawToken: string): ParsedMoney | null {
  let token = rawToken.trim();
  if (!token) return null;

  let isNegative = false;
  if (token.startsWith('(') && token.endsWith(')')) {
    isNegative = true;
    token = token.slice(1, -1).trim();
  }

  if (token.startsWith('-')) {
    isNegative = true;
    token = token.slice(1).trim();
  } else if (token.startsWith('+')) {
    token = token.slice(1).trim();
  }

  const hasCurrencyOrDecimal = /(?:₹|rs\.?|inr|[.,])/i.test(token);
  const stripped = token
    .replace(/^(?:₹|rs\.?|inr)\s*/i, '')
    .replace(/₹/g, '')
    .trim();
  if (!stripped || !/^(?:\d|\.\d)/.test(stripped)) return null;

  const paise = parseINR(stripped);
  if (paise === null) return null;

  return { paise, isNegative, hasCurrencyOrDecimal };
}

/**
 * Extract a trailing money amount from a line (avoiding percentages like "5%").
 */
function extractTrailingMoney(line: string): { prefix: string; money: ParsedMoney } | null {
  const match = line.match(
    /^(.*?)(?:\s+|\.{2,}|[-:|]\s*)(\(?\s*[+-]?(?:₹|rs\.?|inr)?\s*(?:(?:\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3}|\d+)(?:\.\d{1,2})?|\.\d{1,2})\s*\)?)\s*(?!%)$/i
  );
  if (!match) return null;

  const prefix = match[1] ?? '';
  const rawToken = match[2] ?? '';

  // Reject if the token immediately preceded a '%' in the original string
  const tokenEndIndex = line.lastIndexOf(rawToken.trim()) + rawToken.trim().length;
  if (line.slice(tokenEndIndex).trim().startsWith('%')) {
    return null;
  }

  const money = parseMoneyToken(rawToken);
  if (!money) return null;
  return { prefix, money };
}

function extractPercentages(line: string): number[] {
  const matches = line.matchAll(/(\d+(?:\.\d{1,2})?)\s*%/g);
  const percents: number[] = [];
  for (const m of matches) {
    const val = Number(m[1]);
    if (Number.isFinite(val) && val >= 0 && val <= 100) {
      percents.push(val);
    }
  }
  return percents;
}

function roundPercent(value: Decimal): number {
  return value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();
}

function parseItemLine(line: string): ParsedReceiptItem | null {
  const extracted = extractTrailingMoney(line);
  if (!extracted) return null;

  const { prefix, money } = extracted;
  if (money.isNegative || money.paise <= 0 || money.paise > MAX_ITEM_PAISE) {
    return null;
  }

  // Guard against bare 6+ digit integers (e.g., postal PIN codes or phone numbers)
  if (!money.hasCurrencyOrDecimal && money.paise >= 100_000 * 100) {
    return null;
  }

  let rawName = prefix.trim();
  let quantity = 1;
  let explicitUnitPricePaise: number | null = null;

  // Pattern 1: Leading quantity like "2x Coke", "2 x Coke", "2* Coke", "2 pcs Coke"
  const prefixQtyMatch = rawName.match(/^(\d{1,3})\s*(?:x|×|\*|pcs|nos)\s+(.+)$/i);
  if (prefixQtyMatch) {
    const parsedQty = Number(prefixQtyMatch[1]);
    if (parsedQty >= 1 && parsedQty <= 999) {
      quantity = parsedQty;
      rawName = prefixQtyMatch[2]!.trim();
    }
  } else {
    // Pattern 2: Quantity + unit price like "Coke 2 x 60" or "Coke 2 @ 60"
    const qtyUnitMatch = rawName.match(
      /^(.+?)\s+(\d{1,3})\s*(?:x|×|\*|@)\s*(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d{1,2})?)$/i
    );
    if (qtyUnitMatch) {
      const parsedQty = Number(qtyUnitMatch[2]);
      const unitMoney = parseMoneyToken(qtyUnitMatch[3]!);
      if (parsedQty >= 1 && parsedQty <= 999 && unitMoney && unitMoney.paise > 0) {
        quantity = parsedQty;
        explicitUnitPricePaise = unitMoney.paise;
        rawName = qtyUnitMatch[1]!.trim();
      }
    } else {
      // Pattern 3: Suffix quantity like "Coke x2", "Coke (x2)", "Coke 2x", "Coke *2"
      const suffixQtyMatch = rawName.match(
        /^(.+?)\s+(?:\(?\s*(?:x|×|\*)\s*(\d{1,3})\s*\)?|\(?\s*(\d{1,3})\s*(?:x|×|\*|pcs|nos)\s*\)?)$/i
      );
      if (suffixQtyMatch) {
        const parsedQty = Number(suffixQtyMatch[2] ?? suffixQtyMatch[3]);
        if (parsedQty >= 1 && parsedQty <= 999) {
          quantity = parsedQty;
          rawName = suffixQtyMatch[1]!.trim();
        }
      }
    }
  }

  // Strip trailing unit-price annotations like "2x Coke @ 60" if still present
  const trailingUnitAtMatch = rawName.match(
    /^(.+?)\s*@\s*(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d{1,2})?)$/i
  );
  if (trailingUnitAtMatch) {
    const unitMoney = parseMoneyToken(trailingUnitAtMatch[2]!);
    if (unitMoney && unitMoney.paise > 0) {
      explicitUnitPricePaise = unitMoney.paise;
    }
    rawName = trailingUnitAtMatch[1]!.trim();
  }

  const cleanName = rawName
    .replace(/[-.:|\s]+$/g, '')
    .replace(/^[-.:|\s]+/g, '')
    .trim();
  if (!cleanName || !/[a-zA-Z]/.test(cleanName)) {
    return null;
  }

  if (HEADER_NOISE_RE.test(cleanName) || ADDRESS_CITY_RE.test(cleanName)) {
    return null;
  }

  const totalPaise = money.paise;
  const unitPricePaise =
    explicitUnitPricePaise !== null && explicitUnitPricePaise * quantity === totalPaise
      ? explicitUnitPricePaise
      : Math.round(totalPaise / quantity);

  return {
    name: cleanName,
    quantity,
    unitPricePaise,
    totalPaise,
  };
}

/**
 * Parse raw OCR / pasted receipt text into structured items and bill extras on-device.
 */
export function parseReceiptText(raw: string): ParsedReceiptResult {
  const empty: ParsedReceiptResult = {
    items: [],
    subtotalPaise: null,
    taxPaise: null,
    taxPercent: null,
    discountPaise: null,
    tipPaise: null,
    tipPercent: null,
    roundOffPaise: null,
    grandTotalPaise: null,
    itemSubtotalPaise: 0,
    skippedLines: [],
  };

  if (typeof raw !== 'string' || raw.trim() === '') {
    return empty;
  }

  const bounded = raw.slice(0, MAX_INPUT_CHARS);
  const lines = bounded.split(/\r?\n/).slice(0, MAX_LINES);

  const items: ParsedReceiptItem[] = [];
  const skippedLines: string[] = [];

  let subtotalPaise: number | null = null;
  let taxPaiseAccum = 0;
  let hasTaxAmount = false;
  let taxPercentAccum = new ReceiptDecimal(0);
  let hasTaxPercent = false;
  let discountPaiseAccum = 0;
  let discountPercentAccum = new ReceiptDecimal(0);
  let hasDiscount = false;
  let tipPaiseAccum = 0;
  let hasTipAmount = false;
  let tipPercentAccum = new ReceiptDecimal(0);
  let hasTipPercent = false;
  let roundOffAccum = 0;
  let hasRoundOff = false;
  let grandTotalPaise: number | null = null;

  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+/g, ' ').trim();
    if (!line) continue;

    if (SEPARATOR_RE.test(line) || TABLE_HEADER_RE.test(line)) {
      skippedLines.push(line);
      continue;
    }

    // 0. Round off / rounding adjustment lines
    if (ROUND_OFF_RE.test(line)) {
      const trailing = extractTrailingMoney(line);
      if (trailing) {
        const signed = trailing.money.isNegative ? -trailing.money.paise : trailing.money.paise;
        roundOffAccum += signed;
        hasRoundOff = true;
      }
      skippedLines.push(line);
      continue;
    }

    // 1. Discount lines
    if (DISCOUNT_RE.test(line) && !DISCOUNT_NOISE_RE.test(line)) {
      const trailing = extractTrailingMoney(line);
      if (trailing && trailing.money.paise > 0) {
        discountPaiseAccum += trailing.money.paise;
        hasDiscount = true;
      } else {
        const percents = extractPercentages(line);
        if (percents.length > 0) {
          for (const p of percents) {
            discountPercentAccum = discountPercentAccum.plus(p.toString());
          }
        }
      }
      skippedLines.push(line);
      continue;
    }

    // 2. Tip / Service charge lines
    if (TIP_RE.test(line)) {
      const percents = extractPercentages(line);
      if (percents.length > 0) {
        for (const p of percents) {
          tipPercentAccum = tipPercentAccum.plus(p.toString());
        }
        hasTipPercent = true;
      }
      const trailing = extractTrailingMoney(line);
      if (trailing && !trailing.money.isNegative && trailing.money.paise >= 0) {
        tipPaiseAccum += trailing.money.paise;
        hasTipAmount = true;
      }
      skippedLines.push(line);
      continue;
    }

    // 3. Tax lines (GST, CGST, SGST, IGST, VAT, TAX)
    if (TAX_RE.test(line) && !TAX_NOISE_RE.test(line)) {
      const isSummaryTaxLine = TOTAL_TAX_SUMMARY_RE.test(line);
      const percents = extractPercentages(line);
      const trailing = extractTrailingMoney(line);

      if (isSummaryTaxLine && hasTaxAmount && trailing && trailing.money.paise === taxPaiseAccum) {
        skippedLines.push(line);
        continue;
      }

      if (percents.length > 0 && !(isSummaryTaxLine && hasTaxPercent)) {
        for (const p of percents) {
          taxPercentAccum = taxPercentAccum.plus(p.toString());
        }
        hasTaxPercent = true;
      }

      if (trailing && !trailing.money.isNegative && trailing.money.paise >= 0) {
        if (isSummaryTaxLine && hasTaxAmount) {
          taxPaiseAccum = trailing.money.paise;
        } else {
          taxPaiseAccum += trailing.money.paise;
        }
        hasTaxAmount = true;
      }

      skippedLines.push(line);
      continue;
    }

    // 4. Subtotal lines
    if (SUBTOTAL_RE.test(line)) {
      const trailing = extractTrailingMoney(line);
      if (trailing && !trailing.money.isNegative && trailing.money.paise >= 0) {
        subtotalPaise = trailing.money.paise;
      }
      skippedLines.push(line);
      continue;
    }

    // 5. Grand total / total lines
    if (GRAND_TOTAL_RE.test(line) && !NON_MONEY_TOTAL_RE.test(line)) {
      const trailing = extractTrailingMoney(line);
      if (trailing && !trailing.money.isNegative && trailing.money.paise > 0) {
        grandTotalPaise = trailing.money.paise;
      }
      skippedLines.push(line);
      continue;
    }

    // 6. Date/time or header/address noise
    if (DATE_OR_TIME_RE.test(line) || HEADER_NOISE_RE.test(line) || ADDRESS_CITY_RE.test(line)) {
      skippedLines.push(line);
      continue;
    }

    // 7. Itemized line
    const item = parseItemLine(line);
    if (item) {
      items.push(item);
    } else {
      skippedLines.push(line);
    }
  }

  const itemSubtotalPaise = items.reduce((sum, item) => sum + item.totalPaise, 0);

  if (discountPercentAccum.gt(0)) {
    const discountBase =
      subtotalPaise !== null && subtotalPaise > 0 ? subtotalPaise : itemSubtotalPaise;
    if (discountBase > 0) {
      const pctDiscountPaise = new ReceiptDecimal(discountBase)
        .times(discountPercentAccum)
        .div(100)
        .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
        .toNumber();
      if (pctDiscountPaise > 0) {
        discountPaiseAccum += pctDiscountPaise;
        hasDiscount = true;
      }
    }
  }

  return {
    items,
    subtotalPaise,
    taxPaise: hasTaxAmount ? taxPaiseAccum : null,
    taxPercent: hasTaxPercent ? roundPercent(taxPercentAccum) : null,
    discountPaise: hasDiscount ? discountPaiseAccum : null,
    tipPaise: hasTipAmount ? tipPaiseAccum : null,
    tipPercent: hasTipPercent ? roundPercent(tipPercentAccum) : null,
    roundOffPaise: hasRoundOff ? roundOffAccum : null,
    grandTotalPaise,
    itemSubtotalPaise,
    skippedLines,
  };
}
