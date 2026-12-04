/**
 * Canonical expense categories shared across AddExpensePage, EditExpensePage, and ActivityPage.
 */
export const CATEGORIES = [
  'Food & Drink',
  'Transport',
  'Accommodation',
  'Entertainment',
  'Shopping',
  'Utilities',
  'Healthcare',
  'Travel',
  'Other',
] as const;

export type ExpenseCategory = (typeof CATEGORIES)[number];
