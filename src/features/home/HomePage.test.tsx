import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ROUTES } from '../../app/routes';
import { HomePage } from './HomePage';

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  from: vi.fn(),
  authValue: {
    user: { id: 'u-me', email: 'me@example.com' },
    profile: { id: 'u-me', display_name: 'Pratham', username: 'pratham', avatar_url: null },
  },
}));

vi.mock('../auth/AuthContext', () => ({
  useAuth: () => mocks.authValue,
}));

vi.mock('../../lib/pageCache', () => ({
  CacheKey: { homeDashboard: () => 'home_dashboard' },
  STALE_TTL_MS: 30_000,
  readCache: () => ({ data: null, isStale: false }),
  writeCache: vi.fn(),
}));

vi.mock('../../lib/pushNotifications', () => ({
  syncAppBadge: vi.fn(),
}));

vi.mock('../../lib/supabase', () => ({
  supabase: {
    rpc: mocks.rpc,
    from: mocks.from,
  },
}));

describe('HomePage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders net summary cards, balances, recent bills, and clean canonical links', async () => {
    mocks.rpc.mockImplementation((fnName: string) => {
      if (fnName === 'get_friend_balances') {
        return Promise.resolve({
          data: [{ other_user_id: 'f-1', net_paise: 50000, owed_to_paise: 50000, owing_paise: 0 }],
          error: null,
        });
      }
      if (fnName === 'get_user_group_net_balances') {
        return Promise.resolve({
          data: [{ group_id: 'g-1', net_paise: -15000 }],
          error: null,
        });
      }
      return Promise.resolve({ data: [], error: null });
    });

    mocks.from.mockImplementation((table: string) => {
      if (table === 'discoverable_profiles') {
        return {
          select: () => ({
            in: () =>
              Promise.resolve({
                data: [{ id: 'f-1', display_name: 'Priya', username: 'priya', avatar_url: null }],
                error: null,
              }),
          }),
        };
      }
      if (table === 'group_members') {
        return {
          select: () => ({
            eq: () => ({
              is: () =>
                Promise.resolve({
                  data: [
                    {
                      group_id: 'g-1',
                      groups: { id: 'g-1', name: 'Goa Trip', type: 'trip', archived_at: null },
                    },
                  ],
                  error: null,
                }),
            }),
          }),
        };
      }
      if (table === 'notifications') {
        return {
          select: () => ({
            eq: () => ({
              is: () => Promise.resolve({ count: 2, error: null }),
            }),
          }),
        };
      }
      if (table === 'expense_payers') {
        return {
          select: () => ({
            eq: () => ({
              in: () => ({
                is: () => ({
                  order: () => ({
                    limit: () =>
                      Promise.resolve({
                        data: [
                          {
                            expense_id: 'exp-1',
                            amount_paise: 100000,
                            expenses: {
                              id: 'exp-1',
                              title: 'Beach Shack Dinner',
                              amount_paise: 100000,
                              expense_date: '2026-12-01',
                              category: 'food',
                              status: 'active',
                            },
                          },
                        ],
                        error: null,
                      }),
                  }),
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'expense_shares') {
        return {
          select: () => ({
            eq: () => ({
              in: () => ({
                is: () => ({
                  order: () => ({
                    limit: () =>
                      Promise.resolve({
                        data: [{ expense_id: 'exp-1', amount_paise: 50000, expenses: null }],
                        error: null,
                      }),
                  }),
                }),
              }),
            }),
          }),
        };
      }
      return { select: () => Promise.resolve({ data: [], error: null }) };
    });

    render(
      <MemoryRouter initialEntries={[ROUTES.home]}>
        <HomePage />
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText('Beach Shack Dinner')).toBeTruthy();
    });

    expect(screen.getByText('Priya')).toBeTruthy();
    expect(screen.getByText('Goa Trip')).toBeTruthy();
    const seeAllHrefs = screen
      .getAllByRole('link', { name: /see all/i })
      .map((a) => a.getAttribute('href'));
    expect(seeAllHrefs).toContain(ROUTES.groups);
    expect(seeAllHrefs).toContain(ROUTES.activity);
    expect(screen.getByRole('link', { name: /notifications/i }).getAttribute('href')).toBe(
      ROUTES.notifications
    );
  });
});
