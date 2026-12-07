import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { ActivityPage } from './ActivityPage';

const mocks = vi.hoisted(() => ({ from: vi.fn(), dbFrom: vi.fn(), rpc: vi.fn() }));

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'current-user' } }),
}));

vi.mock('../../lib/supabase', () => ({
  supabase: { from: mocks.from },
  db: { from: mocks.dbFrom, rpc: mocks.rpc },
}));

describe('ActivityPage', () => {
  it('shows a recoverable error rather than an empty activity state when reads fail', async () => {
    mocks.from.mockImplementation(() => {
      const builder: Record<string, unknown> = {};
      builder.select = vi.fn(() => builder);
      builder.eq = vi.fn(() => builder);
      builder.order = vi.fn(() => builder);
      builder.limit = vi.fn(() => builder);
      builder.or = vi.fn(() => builder);
      builder.in = vi.fn(() => builder);
      builder.then = (resolve: (value: unknown) => unknown) =>
        Promise.resolve({ data: null, error: new Error('network unavailable') }).then(resolve);
      return builder;
    });

    render(
      <MemoryRouter>
        <ActivityPage />
      </MemoryRouter>
    );

    expect(await screen.findByText(/Activity could not be loaded/)).toBeTruthy();
    expect(screen.queryByText('No activity yet')).toBeNull();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('renders confirmed expenses and queries with bounded 50-record limit', async () => {
    const limitSpy = vi.fn();
    mocks.from.mockImplementation((table: string) => {
      const builder: Record<string, unknown> = {};
      builder.select = vi.fn(() => builder);
      builder.eq = vi.fn(() => builder);
      builder.order = vi.fn(() => builder);
      builder.limit = vi.fn((n: number) => {
        limitSpy(table, n);
        return builder;
      });
      builder.or = vi.fn(() => builder);
      builder.in = vi.fn(() => builder);
      builder.then = (resolve: (value: unknown) => unknown) => {
        if (table === 'expense_payers') {
          return Promise.resolve({
            data: [
              {
                expense_id: 'exp-1',
                amount_paise: 5000,
                expenses: {
                  id: 'exp-1',
                  title: 'Team Lunch',
                  amount_paise: 5000,
                  expense_date: '2026-10-24',
                  status: 'confirmed',
                },
              },
            ],
            error: null,
          }).then(resolve);
        }
        if (table === 'expense_shares') {
          return Promise.resolve({ data: [], error: null }).then(resolve);
        }
        if (table === 'settlements') {
          return Promise.resolve({ data: [], error: null }).then(resolve);
        }
        return Promise.resolve({ data: [], error: null }).then(resolve);
      };
      return builder;
    });

    render(
      <MemoryRouter>
        <ActivityPage />
      </MemoryRouter>
    );

    expect(await screen.findByText('Team Lunch')).toBeTruthy();
    expect(limitSpy).toHaveBeenCalledWith('expense_payers', 50);
    expect(limitSpy).toHaveBeenCalledWith('expense_shares', 50);
    expect(limitSpy).toHaveBeenCalledWith('settlements', 50);
  });

  it('indicates partial history when queries reach limit and allows loading more', async () => {
    // 50 records from settlements
    const fiftySettlements = Array.from({ length: 50 }, (_, i) => ({
      id: `settle-${i}`,
      payer_id: 'current-user',
      recipient_id: 'other-user',
      amount_paise: 1000,
      status: 'confirmed',
      created_at: '2026-10-24T10:00:00Z',
      notes: null,
    }));

    mocks.from.mockImplementation((table: string) => {
      const builder: Record<string, unknown> = {};
      builder.select = vi.fn(() => builder);
      builder.eq = vi.fn(() => builder);
      builder.order = vi.fn(() => builder);
      builder.limit = vi.fn(() => builder);
      builder.or = vi.fn(() => builder);
      builder.in = vi.fn(() => builder);
      builder.then = (resolve: (value: unknown) => unknown) => {
        if (table === 'settlements') {
          return Promise.resolve({ data: fiftySettlements, error: null }).then(resolve);
        }
        return Promise.resolve({ data: [], error: null }).then(resolve);
      };
      return builder;
    });

    render(
      <MemoryRouter>
        <ActivityPage />
      </MemoryRouter>
    );

    expect(await screen.findByText(/Showing recent activity. Older records exist./)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Load older activity' })).toBeTruthy();
  });

  it('reconciles omitted payer records when expense was only retrieved in share query', async () => {
    mocks.from.mockImplementation((table: string) => {
      const builder: Record<string, unknown> = {};
      let inValues: string[] = [];
      builder.select = vi.fn(() => builder);
      builder.eq = vi.fn(() => builder);
      builder.order = vi.fn(() => builder);
      builder.limit = vi.fn(() => builder);
      builder.or = vi.fn(() => builder);
      builder.in = vi.fn((_col: string, vals: string[]) => {
        inValues = vals;
        return builder;
      });
      builder.then = (resolve: (value: unknown) => unknown) => {
        if (table === 'expense_payers') {
          // If called with .in('expense_id', ...), return the missing payer record
          if (inValues.includes('exp-shared-only')) {
            return Promise.resolve({
              data: [{ expense_id: 'exp-shared-only' }],
              error: null,
            }).then(resolve);
          }
          // Initial query returns empty
          return Promise.resolve({ data: [], error: null }).then(resolve);
        }
        if (table === 'expense_shares') {
          return Promise.resolve({
            data: [
              {
                expense_id: 'exp-shared-only',
                amount_paise: 2500,
                expenses: {
                  id: 'exp-shared-only',
                  title: 'Shared Dinner',
                  amount_paise: 2500,
                  expense_date: '2026-10-24',
                  status: 'confirmed',
                },
              },
            ],
            error: null,
          }).then(resolve);
        }
        return Promise.resolve({ data: [], error: null }).then(resolve);
      };
      return builder;
    });

    render(
      <MemoryRouter>
        <ActivityPage />
      </MemoryRouter>
    );

    expect(await screen.findByText('Shared Dinner')).toBeTruthy();
    // User is identified as payer via reconciled query, so amount is positive (+)
    const amountEl = screen.getByText(/\+₹25/);
    expect(amountEl.className).toContain('amount-positive');
  });

  it('toggles Spending Insights card lazily and displays monthly spend and top categories', async () => {
    const user = userEvent.setup();
    mocks.from.mockImplementation((table: string) => {
      const builder: Record<string, unknown> = {};
      builder.select = vi.fn(() => builder);
      builder.eq = vi.fn(() => builder);
      builder.order = vi.fn(() => builder);
      builder.limit = vi.fn(() => builder);
      builder.or = vi.fn(() => builder);
      builder.in = vi.fn(() => builder);
      builder.then = (resolve: (value: unknown) => unknown) => {
        if (table === 'expense_payers') {
          return Promise.resolve({
            data: [
              {
                expense_id: 'exp-food',
                amount_paise: 12000,
                expenses: {
                  id: 'exp-food',
                  title: 'Team Lunch',
                  amount_paise: 12000,
                  expense_date: '2026-10-24',
                  status: 'confirmed',
                  creator_id: 'current-user',
                  category: 'Food & Drink',
                },
              },
              {
                expense_id: 'exp-travel',
                amount_paise: 8000,
                expenses: {
                  id: 'exp-travel',
                  title: 'Airport Cab',
                  amount_paise: 8000,
                  expense_date: '2026-10-20',
                  status: 'confirmed',
                  creator_id: 'current-user',
                  category: 'Transport',
                },
              },
            ],
            error: null,
          }).then(resolve);
        }
        return Promise.resolve({ data: [], error: null }).then(resolve);
      };
      return builder;
    });

    render(
      <MemoryRouter>
        <ActivityPage />
      </MemoryRouter>
    );

    expect(await screen.findByText('Team Lunch')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Spending insights' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'More & filters' }));
    await user.click(screen.getByRole('button', { name: 'Spending insights' }));

    const insightsRegion = await screen.findByRole('region', { name: 'Spending insights' });
    expect(insightsRegion).toBeTruthy();
    expect(await screen.findByText('Monthly spend')).toBeTruthy();
    expect(screen.getByText('Top categories')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Hide insights' })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Hide insights' }));
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: 'Spending insights' })).toBeNull();
    });
  });

  it('filters activity on-device by category and date range', async () => {
    const user = userEvent.setup();
    const now = new Date();
    const formatLocalYmd = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const todayStr = formatLocalYmd(now);
    const oldDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 60);
    const oldDateStr = formatLocalYmd(oldDate);

    mocks.from.mockImplementation((table: string) => {
      const builder: Record<string, unknown> = {};
      builder.select = vi.fn(() => builder);
      builder.eq = vi.fn(() => builder);
      builder.order = vi.fn(() => builder);
      builder.limit = vi.fn(() => builder);
      builder.or = vi.fn(() => builder);
      builder.in = vi.fn(() => builder);
      builder.then = (resolve: (value: unknown) => unknown) => {
        if (table === 'expense_payers') {
          return Promise.resolve({
            data: [
              {
                expense_id: 'exp-1',
                amount_paise: 5000,
                expenses: {
                  id: 'exp-1',
                  title: 'Recent Coffee',
                  amount_paise: 5000,
                  expense_date: todayStr,
                  status: 'confirmed',
                  creator_id: 'current-user',
                  category: 'Food & Drink',
                },
              },
              {
                expense_id: 'exp-2',
                amount_paise: 15000,
                expenses: {
                  id: 'exp-2',
                  title: 'Old Flight',
                  amount_paise: 15000,
                  expense_date: oldDateStr,
                  status: 'confirmed',
                  creator_id: 'current-user',
                  category: 'Travel',
                },
              },
              {
                expense_id: 'exp-3',
                amount_paise: 3000,
                expenses: {
                  id: 'exp-3',
                  title: 'Uncategorized Snack',
                  amount_paise: 3000,
                  expense_date: todayStr,
                  status: 'confirmed',
                  creator_id: 'current-user',
                  category: null,
                },
              },
            ],
            error: null,
          }).then(resolve);
        }
        return Promise.resolve({ data: [], error: null }).then(resolve);
      };
      return builder;
    });

    render(
      <MemoryRouter>
        <ActivityPage />
      </MemoryRouter>
    );

    expect(await screen.findByText('Recent Coffee')).toBeTruthy();
    expect(screen.getByText('Old Flight')).toBeTruthy();
    expect(screen.getByText('Uncategorized Snack')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'More & filters' }));

    // Filter by category: Food & Drink
    const categorySelect = screen.getByLabelText('Filter by category');
    await user.selectOptions(categorySelect, 'Food & Drink');
    expect(screen.getByText('Recent Coffee')).toBeTruthy();
    expect(screen.queryByText('Old Flight')).toBeNull();
    expect(screen.queryByText('Uncategorized Snack')).toBeNull();

    // Filter by uncategorized
    await user.selectOptions(categorySelect, 'uncategorized');
    expect(screen.queryByText('Recent Coffee')).toBeNull();
    expect(screen.getByText('Uncategorized Snack')).toBeTruthy();

    // Reset category and test date range filters
    await user.selectOptions(categorySelect, 'all');
    expect(screen.getByText('Old Flight')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'This month' }));
    expect(screen.getByText('Recent Coffee')).toBeTruthy();
    expect(screen.getByText('Uncategorized Snack')).toBeTruthy();
    expect(screen.queryByText('Old Flight')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Last 30 days' }));
    expect(screen.getByText('Recent Coffee')).toBeTruthy();
    expect(screen.queryByText('Old Flight')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'All time' }));
    expect(screen.getByText('Old Flight')).toBeTruthy();
  });

  it('edits a recurring bill via update_recurring_expense SheetDialog', async () => {
    const user = userEvent.setup({ delay: null });
    mocks.from.mockImplementation(() => {
      const builder: Record<string, unknown> = {};
      builder.select = vi.fn(() => builder);
      builder.eq = vi.fn(() => builder);
      builder.order = vi.fn(() => builder);
      builder.limit = vi.fn(() => builder);
      builder.or = vi.fn(() => builder);
      builder.in = vi.fn(() => builder);
      builder.then = (resolve: (value: unknown) => unknown) =>
        Promise.resolve({ data: [], error: null }).then(resolve);
      return builder;
    });
    mocks.dbFrom.mockImplementation((table: string) => {
      const builder: Record<string, unknown> = {};
      builder.select = vi.fn(() => builder);
      builder.eq = vi.fn(() => builder);
      builder.order = vi.fn(() => builder);
      builder.then = (resolve: (value: unknown) => unknown) => {
        if (table === 'recurring_expenses') {
          return Promise.resolve({
            data: [
              {
                id: 'rec-1',
                title: 'Fiber Internet',
                amount_paise: 99900,
                frequency: 'monthly',
                next_run_date: '2026-12-01',
                category: 'Utilities',
                notes: 'Old plan',
                active: true,
              },
            ],
            error: null,
          }).then(resolve);
        }
        return Promise.resolve({ data: [], error: null }).then(resolve);
      };
      return builder;
    });
    mocks.rpc.mockImplementation((fn: string) => {
      if (fn === 'process_due_recurring_expenses') {
        return Promise.resolve({ data: 0, error: null });
      }
      return Promise.resolve({ data: true, error: null });
    });

    render(
      <MemoryRouter>
        <ActivityPage />
      </MemoryRouter>
    );

    await user.click(await screen.findByRole('button', { name: 'More & filters' }));
    const toggleRecurring = await screen.findByRole('button', { name: /Recurring Bills/i });
    await user.click(toggleRecurring);

    const editBtn = await screen.findByRole('button', { name: 'Edit Fiber Internet' });
    await user.click(editBtn);

    const dialog = await screen.findByRole('dialog', { name: 'Edit recurring bill' });
    expect(dialog).toBeTruthy();

    const titleInput = screen.getByLabelText('Title');
    await user.clear(titleInput);
    await user.type(titleInput, 'Gigabit Fiber');

    const amountInput = screen.getByLabelText('Amount (₹)');
    await user.clear(amountInput);
    await user.type(amountInput, '1199');

    await user.click(screen.getByRole('button', { name: 'Weekly' }));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() =>
      expect(mocks.rpc).toHaveBeenCalledWith('update_recurring_expense', {
        p_recurring_id: 'rec-1',
        p_title: 'Gigabit Fiber',
        p_amount_paise: 119900,
        p_frequency: 'weekly',
        p_next_run_date: '2026-12-01',
        p_category: 'Utilities',
        p_notes: 'Old plan',
      })
    );
    expect(await screen.findByText('Updated "Gigabit Fiber".')).toBeTruthy();
  });
});
