import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ROUTES } from '../../app/routes';
import { CreateGroupPage } from './CreateGroupPage';
import { GroupDetailPage } from './GroupDetailPage';
import { GroupsPage } from './GroupsPage';

const mocks = vi.hoisted(() => ({
  dbRpc: vi.fn(),
  supabaseRpc: vi.fn(),
  dbFrom: vi.fn(),
  supabaseFrom: vi.fn(),
  authValue: {
    user: { id: 'u-me', email: 'me@example.com' },
    emailVerified: true,
    profile: { id: 'u-me', display_name: 'Pratham', username: 'pratham' },
  },
}));

vi.mock('../auth/AuthContext', () => ({
  useAuth: () => mocks.authValue,
}));

vi.mock('../../lib/pageCache', () => ({
  CacheKey: {
    groupsList: 'groups_list',
    groupDetail: (id: string) => `group_${id}`,
  },
  STALE_TTL_MS: 60_000,
  readCache: () => ({ data: null, isStale: false }),
  writeCache: vi.fn(),
  invalidateLedgerCaches: vi.fn(),
  markLedgerCachesStale: vi.fn(),
}));

vi.mock('../../lib/platform', () => ({
  exportCsvDocument: vi.fn(),
}));

vi.mock('../../lib/supabase', () => ({
  db: {
    rpc: mocks.dbRpc,
    from: mocks.dbFrom,
  },
  supabase: {
    rpc: mocks.supabaseRpc,
    from: mocks.supabaseFrom,
  },
}));

describe('Groups flows', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('lists active and archived groups cleanly on GroupsPage', async () => {
    mocks.dbFrom.mockImplementation(() => ({
      select: () => ({
        eq: () => ({
          is: () =>
            Promise.resolve({
              data: [
                {
                  group_id: 'g-1',
                  group: {
                    id: 'g-1',
                    name: 'Goa Trip',
                    description: null,
                    type: 'trip',
                    archived_at: null,
                  },
                },
                {
                  group_id: 'g-2',
                  group: {
                    id: 'g-2',
                    name: 'Old Flat',
                    description: '2025',
                    type: 'household',
                    archived_at: '2026-01-01T00:00:00Z',
                  },
                },
              ],
              error: null,
            }),
        }),
      }),
    }));

    mocks.supabaseRpc.mockResolvedValue({
      data: [{ group_id: 'g-1', net_paise: 25000 }],
      error: null,
    });

    render(
      <MemoryRouter initialEntries={[ROUTES.groups]}>
        <GroupsPage />
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText('Goa Trip')).toBeTruthy();
    });
    expect(screen.queryByText('Old Flat')).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: /archived/i }));
    expect(screen.getByText('Old Flat')).toBeTruthy();
  });

  it('creates a group atomically via create_group_with_owner and adds selected friends', async () => {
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
      if (table === 'discoverable_profiles') {
        return {
          select: () => ({
            in: () =>
              Promise.resolve({
                data: [{ id: 'f-1', username: 'priya', display_name: 'Priya', avatar_url: null }],
                error: null,
              }),
          }),
        };
      }
      return { select: () => Promise.resolve({ data: [], error: null }) };
    });

    mocks.dbRpc.mockImplementation((fn: string) => {
      if (fn === 'create_group_with_owner') return Promise.resolve({ data: 'g-new', error: null });
      if (fn === 'add_friend_to_group') return Promise.resolve({ data: true, error: null });
      return Promise.resolve({ data: null, error: null });
    });

    render(
      <MemoryRouter initialEntries={[ROUTES.newGroup]}>
        <Routes>
          <Route path={ROUTES.newGroup} element={<CreateGroupPage />} />
          <Route path="/groups/:groupId" element={<div>Created Group View</div>} />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText('Priya')).toBeTruthy();
    });

    fireEvent.change(screen.getByLabelText('Group Name'), { target: { value: 'Coorg Drive' } });
    fireEvent.click(screen.getByRole('button', { name: /Priya/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Create group' }));

    await waitFor(() => {
      expect(mocks.dbRpc).toHaveBeenCalledWith('create_group_with_owner', {
        p_name: 'Coorg Drive',
        p_description: null,
        p_type: 'trip',
      });
    });
    expect(mocks.dbRpc).toHaveBeenCalledWith('add_friend_to_group', {
      p_group_id: 'g-new',
      p_friend_id: 'f-1',
    });
  });

  it('displays simplified group debts pointing to group-scoped instant settle route', async () => {
    mocks.supabaseFrom.mockImplementation((table: string) => {
      if (table === 'groups') {
        return {
          select: () => ({
            eq: () => ({
              single: () =>
                Promise.resolve({
                  data: {
                    id: 'g-1',
                    name: 'Goa Trip',
                    description: 'Weekend',
                    type: 'trip',
                    creator_id: 'u-me',
                    archived_at: null,
                    created_at: '2026-12-01',
                  },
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
              is: () =>
                Promise.resolve({
                  data: [
                    {
                      group_id: 'g-1',
                      user_id: 'u-me',
                      role: 'admin',
                      profile: { id: 'u-me', username: 'pratham', display_name: 'Pratham' },
                    },
                    {
                      group_id: 'g-1',
                      user_id: 'f-1',
                      role: 'member',
                      profile: { id: 'f-1', username: 'priya', display_name: 'Priya' },
                    },
                  ],
                  error: null,
                }),
            }),
          }),
        };
      }
      if (table === 'expenses') {
        return {
          select: () => ({
            eq: () => ({
              in: () => ({
                is: () => ({
                  order: () => ({
                    limit: () => Promise.resolve({ data: [], error: null }),
                  }),
                }),
              }),
            }),
          }),
        };
      }
      return { select: () => Promise.resolve({ data: [], error: null }) };
    });

    mocks.dbRpc.mockImplementation((fn: string) => {
      if (fn === 'get_group_balances') {
        return Promise.resolve({
          data: [{ other_user_id: 'f-1', net_paise: 15000 }],
          error: null,
        });
      }
      if (fn === 'get_group_member_balances') {
        return Promise.resolve({
          data: [{ from_user_id: 'f-1', to_user_id: 'u-me', amount_paise: 15000 }],
          error: null,
        });
      }
      return Promise.resolve({ data: null, error: null });
    });

    render(
      <MemoryRouter initialEntries={[ROUTES.groupDetail('g-1')]}>
        <Routes>
          <Route path="/groups/:groupId" element={<GroupDetailPage />} />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText('Suggested Settlements')).toBeTruthy();
    });
    const settleLink = screen.getByRole('link', { name: 'Settle' });
    expect(settleLink.getAttribute('href')).toBe('/friends/f-1?settle=1&amount=150.00&groupId=g-1');
  });
});
