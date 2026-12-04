import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SpendingInsights, type SpendingInsightItem } from './SpendingInsights';

describe('SpendingInsights', () => {
  it('renders a graceful empty message when there are no items', () => {
    render(<SpendingInsights items={[]} />);

    expect(screen.getByRole('region', { name: 'Spending insights' })).toBeTruthy();
    expect(screen.getByText(/no expenses yet/i)).toBeTruthy();
    expect(screen.queryByRole('img', { name: /bar chart/i })).toBeNull();
  });

  it('ignores settlement items and shows empty state when only settlements exist', () => {
    const items: SpendingInsightItem[] = [
      {
        id: 's1',
        type: 'settlement',
        title: 'Paid Rahul',
        amountPaise: 50000,
        date: '2026-12-01',
        category: null,
      },
    ];

    render(<SpendingInsights items={items} />);
    expect(screen.getByText(/no expenses yet/i)).toBeTruthy();
  });

  it('renders a 6-month SVG bar chart with accessible rect bars and INR category breakdown', () => {
    const items: SpendingInsightItem[] = [
      {
        id: 'e1',
        type: 'expense',
        title: 'Team Dinner',
        amountPaise: 150000,
        date: '2026-12-03',
        category: 'Food',
      },
      {
        id: 'e2',
        type: 'expense',
        title: 'Airport Cab',
        amountPaise: 50000,
        date: '2026-11-20',
        category: 'Travel',
      },
      {
        id: 'e3',
        type: 'expense',
        title: 'Groceries',
        amountPaise: 100000,
        date: '2026-10-15',
        category: null,
      },
      {
        id: 's1',
        type: 'settlement',
        title: 'Settlement ignored',
        amountPaise: 999900,
        date: '2026-12-04',
        category: 'Food',
      },
    ];

    render(<SpendingInsights items={items} now={new Date(2026, 11, 4)} />);

    // Total spend excludes settlement (1500 + 500 + 1000 = ₹3,000.00)
    expect(screen.getByText('₹3,000.00')).toBeTruthy();

    // SVG 6-month bar chart with 6 <rect> elements
    const chart = screen.getByRole('img', { name: '6-month monthly spend bar chart' });
    const rects = chart.querySelectorAll('rect');
    expect(rects).toHaveLength(6);

    expect(within(chart).getByLabelText('Dec 2026: ₹1,500.00')).toBeTruthy();
    expect(within(chart).getByLabelText('Nov 2026: ₹500.00')).toBeTruthy();
    expect(within(chart).getByLabelText('Oct 2026: ₹1,000.00')).toBeTruthy();
    expect(within(chart).getByLabelText('Sep 2026: ₹0.00')).toBeTruthy();

    // Top category breakdown progress bars
    const foodBar = screen.getByRole('progressbar', { name: 'Food: ₹1,500.00 (50%)' });
    expect(foodBar.getAttribute('aria-valuenow')).toBe('50');

    const uncategorizedBar = screen.getByRole('progressbar', {
      name: 'Uncategorized: ₹1,000.00 (33%)',
    });
    expect(uncategorizedBar.getAttribute('aria-valuenow')).toBe('33');

    const travelBar = screen.getByRole('progressbar', { name: 'Travel: ₹500.00 (17%)' });
    expect(travelBar.getAttribute('aria-valuenow')).toBe('17');
  });

  it('caps category breakdown at top 5 categories and anchors historical dates', () => {
    const categories = ['Food', 'Travel', 'Rent', 'Utilities', 'Health', 'Entertainment'];
    const items: SpendingInsightItem[] = categories.map((cat, idx) => ({
      id: `hist-${idx}`,
      type: 'expense',
      title: `${cat} item`,
      amountPaise: (idx + 1) * 10000,
      date: '2024-06-10',
      category: cat,
    }));

    render(<SpendingInsights items={items} now={new Date(2026, 11, 4)} />);

    const progressbars = screen.getAllByRole('progressbar');
    expect(progressbars).toHaveLength(5);
    expect(screen.queryByText('Food')).toBeNull(); // lowest (₹100.00) excluded from top 5
    expect(screen.getByText('Entertainment')).toBeTruthy();

    const chart = screen.getByRole('img', { name: '6-month monthly spend bar chart' });
    expect(within(chart).getByLabelText('Jun 2024: ₹2,100.00')).toBeTruthy();
  });
});
