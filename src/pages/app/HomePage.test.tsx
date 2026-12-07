import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HomePage } from './HomePage';
import { clearAllCaches } from '../../lib/pageCache';

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  rpc: vi.fn(),
  user: { id: 'current-user-1' },
}));

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: mocks.user, emailVerified: true }),
}));

vi.mock('../../lib/supabase', () => ({
  supabase: {
    from: mocks.from,
    rpc: mocks.rpc,
  },
}));

function createQueryBuilder(resultData: unknown) {
  const b: Record<string, unknown> = {};
  b.select = vi.fn(() => b);
  b.in = vi.fn(() => b);
  b.or = vi.fn(() => b);
  b.eq = vi.fn(() => b);
  b.is = vi.fn(() => b);
  b.order = vi.fn(() => b);
  b.limit = vi.fn(() => b);
  b.then = (resolve: (v: unknown) => unknown) =>
    Promise.resolve({ data: resultData, error: null }).then(resolve);
  return b;
}

function renderHomePage() {
  return render(
    <MemoryRouter>
      <HomePage />
    </MemoryRouter>
  );
}

describe('HomePage Minimal Balance Dashboard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearAllCaches();

    mocks.rpc.mockResolvedValue({
      data: [{ other_user_id: 'friend-alice', net_paise: -35000 }],
      error: null,
    });

    mocks.from.mockImplementation((table: string) => {
      if (table === 'discoverable_profiles') {
        return createQueryBuilder([
          {
            id: 'friend-alice',
            username: 'alice',
            display_name: 'Alice Wonder',
            avatar_url: null,
          },
        ]);
      }
      if (table === 'notifications') {
        const b = createQueryBuilder([]);
        b.then = (resolve: (v: unknown) => unknown) =>
          Promise.resolve({ count: 0, error: null }).then(resolve);
        return b;
      }
      return createQueryBuilder([]);
    });
  });

  it('renders clean net balance and friend row without showcase clutter', async () => {
    renderHomePage();

    expect(await screen.findByText('Alice Wonder')).toBeTruthy();
    expect(screen.getByText('Overall balance')).toBeTruthy();
    expect(screen.getAllByText('₹350.00').length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText('Pending Actions')).toBeNull();
  });

  it('shows settled state, quick actions, and sections cleanly when balances are zero', async () => {
    mocks.rpc.mockResolvedValue({ data: [], error: null });
    renderHomePage();

    expect(await screen.findByText('All settled up')).toBeTruthy();
    expect(screen.getByText('No unsettled friend balances')).toBeTruthy();
    expect(screen.getByText('Create a group')).toBeTruthy();
    expect(screen.getByText('No splits recorded yet')).toBeTruthy();
  });

  it('renders groups and recent splits summary rows when available', async () => {
    mocks.from.mockImplementation((table: string) => {
      if (table === 'group_members') {
        return createQueryBuilder([
          {
            group_id: 'group-1',
            groups: { id: 'group-1', name: 'Goa Weekend', type: 'trip', archived_at: null },
          },
        ]);
      }
      if (table === 'expense_payers') {
        return createQueryBuilder([
          {
            expense_id: 'exp-1',
            amount_paise: 120000,
            expenses: {
              id: 'exp-1',
              title: 'Beach Shack Dinner',
              amount_paise: 120000,
              expense_date: '2026-12-06',
              status: 'confirmed',
              category: 'food',
            },
          },
        ]);
      }
      if (table === 'expense_shares') {
        return createQueryBuilder([
          {
            expense_id: 'exp-1',
            amount_paise: 40000,
            expenses: {
              id: 'exp-1',
              title: 'Beach Shack Dinner',
              amount_paise: 120000,
              expense_date: '2026-12-06',
              status: 'confirmed',
              category: 'food',
            },
          },
        ]);
      }
      if (table === 'notifications') {
        const b = createQueryBuilder([]);
        b.then = (resolve: (v: unknown) => unknown) =>
          Promise.resolve({ count: 0, error: null }).then(resolve);
        return b;
      }
      return createQueryBuilder([]);
    });

    renderHomePage();

    expect(await screen.findByText('Goa Weekend')).toBeTruthy();
    expect(screen.getByText('Beach Shack Dinner')).toBeTruthy();
    expect(screen.getByText('₹800.00')).toBeTruthy();
  });

  it('safely upgrades legacy cached snapshots missing groups and recentExpenses arrays', async () => {
    const legacyPayload = JSON.stringify({
      data: {
        netPaise: -35000,
        owedToPaise: 0,
        owingPaise: 35000,
        friends: [],
      },
      unreadCount: 0,
      refreshedAt: Date.now(),
    });
    localStorage.setItem('fs_cache_v1_current-user-1_home_balances', legacyPayload);

    renderHomePage();

    expect(await screen.findByText('Alice Wonder')).toBeTruthy();
  });
});
