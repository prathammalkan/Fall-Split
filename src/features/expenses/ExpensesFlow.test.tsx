import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ROUTES } from '../../app/routes';
import { buildCsvDocument, sanitizeCsvCell } from '../../lib/csv';
import { ActivityPage } from '../activity/ActivityPage';
import { AddExpensePage } from './AddExpensePage';
import { EditExpensePage } from './EditExpensePage';
import { ExpenseDetailPage } from './ExpenseDetailPage';
import { computeSplitAllocations } from './splitAllocation';

const mocks = vi.hoisted(() => ({
  dbRpc: vi.fn(),
  supabaseFrom: vi.fn(),
  authValue: {
    user: { id: 'u-me', email: 'me@example.com' },
    profile: { id: 'u-me', display_name: 'Pratham', username: 'pratham', avatar_url: null },
  },
}));

vi.mock('../auth/AuthContext', () => ({
  useAuth: () => mocks.authValue,
}));

vi.mock('../../lib/pageCache', () => ({
  CacheKey: {
    activityFeed: 'activity_feed',
    composerDirectory: 'composer_directory',
    expenseDetail: (id: string) => `expense_${id}`,
  },
  STALE_TTL_MS: 60_000,
  readCache: () => ({ data: null, isStale: false }),
  writeCache: vi.fn(),
  invalidateCache: vi.fn(),
  invalidateLedgerCaches: vi.fn(),
  markLedgerCachesStale: vi.fn(),
}));

vi.mock('../../lib/platform', () => ({
  exportCsvDocument: vi.fn(),
  triggerSuccessHaptic: vi.fn(),
}));

vi.mock('../../lib/supabase', () => ({
  db: { rpc: mocks.dbRpc },
  supabase: { from: mocks.supabaseFrom },
}));

describe('Expenses, split allocation, Activity feed & CSV security', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('computes equal, unequal, percentage, and shares allocations cleanly', () => {
    const eq = computeSplitAllocations(10000, {
      method: 'equal',
      participantIds: ['u-me', 'f-1'],
      multiPayerMode: false,
      singlePayerId: 'u-me',
      payerAmounts: {},
      unequalAmounts: {},
      percentages: {},
      shareWeights: {},
    });
    expect(eq.shares?.map((s) => s.amountPaise)).toEqual([5000, 5000]);

    const pct = computeSplitAllocations(10000, {
      method: 'percentage',
      participantIds: ['u-me', 'f-1'],
      multiPayerMode: false,
      singlePayerId: 'u-me',
      payerAmounts: {},
      unequalAmounts: {},
      percentages: { 'u-me': '60', 'f-1': '40' },
      shareWeights: {},
    });
    expect(pct.shares?.map((s) => s.amountPaise)).toEqual([6000, 4000]);

    const sh = computeSplitAllocations(9000, {
      method: 'shares',
      participantIds: ['u-me', 'f-1'],
      multiPayerMode: false,
      singlePayerId: 'u-me',
      payerAmounts: {},
      unequalAmounts: {},
      percentages: {},
      shareWeights: { 'u-me': 2, 'f-1': 1 },
    });
    expect(sh.shares?.map((s) => s.amountPaise)).toEqual([6000, 3000]);
  });

  it('neutralizes spreadsheet formula prefixes in exported CSV cells', () => {
    expect(sanitizeCsvCell('=CMD("calc")')).toBe('"\'=CMD(""calc"")"');
    expect(sanitizeCsvCell('+1+1')).toBe('"\'+1+1"');
    const doc = buildCsvDocument(['Title', 'Amount'], [['Dinner', '120.00']]);
    expect(doc).toBe('"Title","Amount"\r\n"Dinner","120.00"');
  });

  it('creates an expense via create_expense_with_records and navigates to detail view', async () => {
    mocks.supabaseFrom.mockImplementation((table: string) => {
      if (table === 'friend_requests') {
        return {
          select: () => ({
            eq: () => ({
              or: () =>
                Promise.resolve({
                  data: [{ sender_id: 'u-me', receiver_id: 'f-1' }],
                  error: null,
                }),
            }),
          }),
        };
      }
      if (table === 'group_members') {
        return {
          select: () => ({
            eq: () => ({
              is: () => Promise.resolve({ data: [], error: null }),
            }),
          }),
        };
      }
      if (table === 'discoverable_profiles') {
        return {
          select: () => ({
            in: () =>
              Promise.resolve({
                data: [{ id: 'f-1', display_name: 'Priya', avatar_url: null }],
                error: null,
              }),
          }),
        };
      }
      return { select: () => Promise.resolve({ data: [], error: null }) };
    });

    mocks.dbRpc.mockResolvedValue({ data: 'exp-created', error: null });

    render(
      <MemoryRouter initialEntries={[ROUTES.newExpense]}>
        <Routes>
          <Route path={ROUTES.newExpense} element={<AddExpensePage />} />
          <Route path="/expenses/:expenseId" element={<div>Created Expense Detail</div>} />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByLabelText('Amount')).toBeTruthy();
    });

    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '450' } });
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Coffee' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save expense' }));

    await waitFor(() => {
      expect(mocks.dbRpc).toHaveBeenCalledWith(
        'create_expense_with_records',
        expect.objectContaining({
          p_expense: expect.objectContaining({
            title: 'Coffee',
            amount_paise: 45000,
            split_method: 'equal',
          }),
        })
      );
    });
    expect(await screen.findByText('Created Expense Detail')).toBeTruthy();
  });

  it('renders ExpenseDetailPage and deletes owner expense via delete_expense', async () => {
    mocks.supabaseFrom.mockImplementation(() => ({
      select: () => ({
        eq: () => ({
          is: () => ({
            in: () => ({
              single: () =>
                Promise.resolve({
                  data: {
                    id: 'exp-1',
                    title: 'Train Tickets',
                    amount_paise: 80000,
                    split_method: 'equal',
                    expense_date: '2026-12-03',
                    category: 'travel',
                    notes: 'Retained receipt ref',
                    creator_id: 'u-me',
                    group_id: null,
                    group: null,
                    expense_payers: [
                      {
                        user_id: 'u-me',
                        amount_paise: 80000,
                        profile: { id: 'u-me', display_name: 'Pratham' },
                      },
                    ],
                    expense_shares: [
                      {
                        user_id: 'u-me',
                        amount_paise: 40000,
                        percentage: null,
                        share_weight: null,
                        profile: { id: 'u-me', display_name: 'Pratham' },
                      },
                      {
                        user_id: 'f-1',
                        amount_paise: 40000,
                        percentage: null,
                        share_weight: null,
                        profile: { id: 'f-1', display_name: 'Priya' },
                      },
                    ],
                  },
                  error: null,
                }),
            }),
          }),
        }),
      }),
    }));

    mocks.dbRpc.mockResolvedValue({ data: 'exp-1', error: null });

    render(
      <MemoryRouter initialEntries={[ROUTES.expenseDetail('exp-1')]}>
        <Routes>
          <Route path="/expenses/:expenseId" element={<ExpenseDetailPage />} />
          <Route path={ROUTES.activity} element={<div>Activity Feed</div>} />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText('Train Tickets')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Delete expense' }));
    const dialogDeleteButtons = screen.getAllByRole('button', { name: 'Delete expense' });
    fireEvent.click(dialogDeleteButtons[dialogDeleteButtons.length - 1]!);

    await waitFor(() => {
      expect(mocks.dbRpc).toHaveBeenCalledWith('delete_expense', { p_expense_id: 'exp-1' });
    });
  });

  it('links settlements in ActivityPage directly to FriendDetailPage with zero /settlements links', async () => {
    mocks.supabaseFrom.mockImplementation((table: string) => {
      if (table === 'expense_payers' || table === 'expense_shares') {
        return {
          select: () => ({
            eq: () => ({
              in: () => ({
                is: () => ({
                  limit: () => Promise.resolve({ data: [], error: null }),
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'settlements') {
        return {
          select: () => ({
            or: () => ({
              eq: () => ({
                order: () => ({
                  limit: () =>
                    Promise.resolve({
                      data: [
                        {
                          id: 'set-1',
                          payer_id: 'u-me',
                          recipient_id: 'f-1',
                          amount_paise: 25000,
                          created_at: '2026-12-05T10:00:00Z',
                        },
                      ],
                      error: null,
                    }),
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'discoverable_profiles') {
        return {
          select: () => ({
            in: () =>
              Promise.resolve({
                data: [{ id: 'f-1', display_name: 'Priya' }],
                error: null,
              }),
          }),
        };
      }
      return { select: () => Promise.resolve({ data: [], error: null }) };
    });

    render(
      <MemoryRouter initialEntries={[ROUTES.activity]}>
        <ActivityPage />
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText('You paid Priya')).toBeTruthy();
    });
    const link = screen.getByRole('link', { name: /You paid Priya/i });
    expect(link.getAttribute('href')).toBe(ROUTES.friendDetail('f-1'));
  });

  it('loads EditExpensePage, handles optimistic lock conflict (40001), and saves updates via update_expense_with_records', async () => {
    mocks.supabaseFrom.mockImplementation((table: string) => {
      if (table === 'expenses') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                in: () => ({
                  is: () => ({
                    single: () =>
                      Promise.resolve({
                        data: {
                          id: 'exp-edit-1',
                          title: 'Dinner',
                          amount_paise: 100000,
                          expense_date: '2026-12-01',
                          notes: 'Split',
                          category: 'food',
                          group_id: null,
                          split_method: 'equal',
                          updated_at: '2026-12-01T10:00:00Z',
                          expense_payers: [
                            {
                              user_id: 'u-me',
                              amount_paise: 100000,
                              profile: { id: 'u-me', display_name: 'Pratham', avatar_url: null },
                            },
                          ],
                          expense_shares: [
                            {
                              user_id: 'u-me',
                              amount_paise: 50000,
                              percentage: null,
                              share_weight: null,
                              profile: { id: 'u-me', display_name: 'Pratham', avatar_url: null },
                            },
                            {
                              user_id: 'f-1',
                              amount_paise: 50000,
                              percentage: null,
                              share_weight: null,
                              profile: { id: 'f-1', display_name: 'Priya', avatar_url: null },
                            },
                          ],
                        },
                        error: null,
                      }),
                  }),
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'friend_requests') {
        return {
          select: () => ({
            eq: () => ({
              or: () => Promise.resolve({ data: [], error: null }),
            }),
          }),
        };
      }
      return { select: () => Promise.resolve({ data: [], error: null }) };
    });

    mocks.dbRpc.mockResolvedValueOnce({
      data: null,
      error: { code: '40001', message: 'serialization failure' },
    });

    render(
      <MemoryRouter initialEntries={[ROUTES.editExpense('exp-edit-1')]}>
        <Routes>
          <Route path="/expenses/:expenseId/edit" element={<EditExpensePage />} />
          <Route path="/expenses/:expenseId" element={<div>Updated Detail</div>} />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByDisplayValue('Dinner')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => {
      expect(screen.getByText(/was updated elsewhere/i)).toBeTruthy();
    });

    mocks.dbRpc.mockResolvedValueOnce({ data: 'exp-edit-1', error: null });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => {
      expect(mocks.dbRpc).toHaveBeenCalledWith(
        'update_expense_with_records',
        expect.objectContaining({
          p_expense_id: 'exp-edit-1',
          p_expected_updated_at: '2026-12-01T10:00:00Z',
        })
      );
    });
    expect(await screen.findByText('Updated Detail')).toBeTruthy();
  });

  it('queues new expense locally on IndexedDB when device is offline without blocking UI', async () => {
    const offlineMod = await import('../../lib/offlineSyncQueue');
    await offlineMod.clearAllOfflineMutations();

    Object.defineProperty(window.navigator, 'onLine', { value: false, configurable: true });

    mocks.supabaseFrom.mockImplementation((table: string) => {
      if (table === 'friend_requests') {
        return {
          select: () => ({
            eq: () => ({
              or: () =>
                Promise.resolve({
                  data: [{ sender_id: 'u-me', receiver_id: 'f-1' }],
                  error: null,
                }),
            }),
          }),
        };
      }
      if (table === 'group_members') {
        return {
          select: () => ({
            eq: () => ({
              is: () => Promise.resolve({ data: [], error: null }),
            }),
          }),
        };
      }
      if (table === 'discoverable_profiles') {
        return {
          select: () => ({
            in: () =>
              Promise.resolve({
                data: [{ id: 'f-1', display_name: 'Priya', avatar_url: null }],
                error: null,
              }),
          }),
        };
      }
      return { select: () => Promise.resolve({ data: [], error: null }) };
    });

    render(
      <MemoryRouter initialEntries={[ROUTES.newExpense]}>
        <Routes>
          <Route path={ROUTES.newExpense} element={<AddExpensePage />} />
          <Route path="/expenses/:expenseId" element={<div>Queued Offline Expense View</div>} />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByLabelText('Amount')).toBeTruthy();
    });

    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '200' } });
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Offline Snacks' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save expense' }));

    expect(await screen.findByText('Queued Offline Expense View')).toBeTruthy();
    expect(mocks.dbRpc).not.toHaveBeenCalled();
    expect(offlineMod.getCachedOfflineMutations('u-me')).toHaveLength(1);

    Object.defineProperty(window.navigator, 'onLine', { value: true, configurable: true });
    await offlineMod.clearAllOfflineMutations();
  });
});
