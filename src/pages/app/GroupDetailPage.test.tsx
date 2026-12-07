import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GroupDetailPage } from './GroupDetailPage';

const mocks = vi.hoisted(() => ({
  user: { id: 'admin-user-id' },
  from: vi.fn(),
  rpc: vi.fn(),
}));

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: mocks.user }),
}));

vi.mock('../../lib/supabase', () => ({
  supabase: {
    from: mocks.from,
  },
  db: {
    from: mocks.from,
    rpc: mocks.rpc,
  },
}));

vi.mock('../../components/ui/ShareInviteModal', () => ({
  ShareInviteModal: ({
    onClose,
    groupId,
    type,
  }: {
    onClose: () => void;
    groupId?: string;
    type?: string;
  }) => (
    <div data-testid="share-invite-modal" data-group-id={groupId} data-type={type}>
      <button onClick={onClose}>Close modal</button>
    </div>
  ),
}));

function renderPage(groupId = 'group-100') {
  return render(
    <MemoryRouter initialEntries={[`/groups/${groupId}`]}>
      <Routes>
        <Route path="/groups/:groupId" element={<GroupDetailPage />} />
        <Route path="/groups" element={<p>Groups screen</p>} />
      </Routes>
    </MemoryRouter>
  );
}

describe('GroupDetailPage', () => {
  const sampleGroup = {
    id: 'group-100',
    name: 'Trip to Manali',
    description: 'Mountains and chill',
    type: 'trip',
    creator_id: 'admin-user-id',
    created_at: new Date().toISOString(),
  };

  const sampleMembers = [
    {
      user_id: 'admin-user-id',
      role: 'admin',
      profile: {
        id: 'admin-user-id',
        display_name: 'Admin User',
        avatar_url: null,
        username: 'admin',
      },
    },
    {
      user_id: 'member-user-id',
      role: 'member',
      profile: {
        id: 'member-user-id',
        display_name: 'Regular Member',
        avatar_url: null,
        username: 'member',
      },
    },
  ];

  const sampleExpenses = [
    {
      id: 'exp-1',
      title: 'Cab ride',
      amount_paise: 150000,
      expense_date: '2026-10-20',
      status: 'confirmed',
    },
    {
      id: 'exp-2',
      title: 'Dinner buffet',
      amount_paise: 250000,
      expense_date: '2026-10-21',
      status: 'pending_approval',
    },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.user = { id: 'admin-user-id' };
    mocks.rpc.mockResolvedValue({ data: [], error: null });

    mocks.from.mockImplementation((table: string) => {
      if (table === 'groups') {
        return {
          select: () => ({
            eq: () => ({
              single: () => Promise.resolve({ data: sampleGroup, error: null }),
            }),
          }),
        };
      }
      if (table === 'group_members') {
        return {
          select: () => ({
            eq: () => ({
              is: () => Promise.resolve({ data: sampleMembers, error: null }),
            }),
          }),
        };
      }
      if (table === 'expenses') {
        return {
          select: () => ({
            eq: () => ({
              in: () => ({
                order: () => ({
                  limit: () => Promise.resolve({ data: sampleExpenses, error: null }),
                }),
              }),
            }),
          }),
        };
      }
      return { select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) };
    });
  });

  it('renders group details, member count, and group ledger total without legacy breakdown clutter', async () => {
    renderPage();

    expect(await screen.findByText('Trip to Manali')).toBeTruthy();
    expect(screen.getByText('Mountains and chill')).toBeTruthy();
    expect(screen.getByText('Members (2)')).toBeTruthy();
    expect(screen.getByText('Admin User')).toBeTruthy();
    expect(screen.getByText('Regular Member')).toBeTruthy();

    // Group ledger total
    expect(screen.getByText('Group expenses')).toBeTruthy();
    expect(screen.getAllByText('₹1,500.00')).toHaveLength(2);
    expect(screen.queryByText('In-Flight & Pending Breakdown')).toBeNull();

    // Expenses list
    expect(screen.getByText('Cab ride')).toBeTruthy();
    expect(screen.getByText('Dinner buffet')).toBeTruthy();
    expect(screen.getByText('Pending approval')).toBeTruthy();
  });

  it('shows Invite button to group admin and opens group ShareInviteModal', async () => {
    renderPage();

    const inviteBtn = await screen.findByRole('button', { name: 'Invite to group' });
    expect(inviteBtn).toBeTruthy();

    fireEvent.click(inviteBtn);

    const modal = await screen.findByTestId('share-invite-modal');
    expect(modal).toBeTruthy();
    expect(modal.getAttribute('data-group-id')).toBe('group-100');
    expect(modal.getAttribute('data-type')).toBe('group');

    fireEvent.click(screen.getByText('Close modal'));
    await waitFor(() => expect(screen.queryByTestId('share-invite-modal')).toBeNull());
  });

  it('does not show Invite button to non-admin member', async () => {
    mocks.user = { id: 'member-user-id' };
    renderPage();

    await screen.findByText('Trip to Manali');
    expect(screen.queryByRole('button', { name: 'Invite to group' })).toBeNull();
  });

  it('shows recoverable error state when group details fail to load', async () => {
    mocks.from.mockImplementation(() => ({
      select: () => ({
        eq: () => ({
          single: () => Promise.resolve({ data: null, error: new Error('Network error') }),
        }),
      }),
    }));

    renderPage();

    expect(await screen.findByText(/Group details could not be loaded/)).toBeTruthy();
  });

  it('allows admin to archive and unarchive the group while hiding archive from non-admins', async () => {
    mocks.rpc.mockImplementation((fn: string) => {
      if (fn === 'archive_group') return Promise.resolve({ data: true, error: null });
      return Promise.resolve({ data: [], error: null });
    });

    const { unmount } = renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Group settings' }));
    const archiveBtn = await screen.findByRole('button', { name: 'Archive group' });
    fireEvent.click(archiveBtn);

    await waitFor(() => {
      expect(mocks.rpc).toHaveBeenCalledWith('archive_group', {
        p_group_id: 'group-100',
        p_archived: true,
      });
    });

    unmount();

    // Non-admin member should not see Archive group button
    mocks.user = { id: 'member-user-id' };
    renderPage();
    await screen.findByText('Trip to Manali');
    fireEvent.click(screen.getByRole('button', { name: 'Group settings' }));
    expect(screen.queryByRole('button', { name: /Archive group/i })).toBeNull();
    expect(screen.getByRole('button', { name: 'Leave group' })).toBeTruthy();
  });

  it('confirms and leaves the group, or displays a clear error if unsettled balances block leaving', async () => {
    mocks.rpc.mockImplementation((fn: string) => {
      if (fn === 'leave_group') {
        return Promise.resolve({
          data: null,
          error: { message: 'Cannot leave group with unsettled balances' },
        });
      }
      return Promise.resolve({ data: [], error: null });
    });

    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Group settings' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Leave group' }));
    expect(await screen.findByText('Leave Trip to Manali?')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Confirm leave' }));

    await waitFor(() => {
      expect(mocks.rpc).toHaveBeenCalledWith('leave_group', { p_group_id: 'group-100' });
    });
    expect(await screen.findByText('Cannot leave group with unsettled balances')).toBeTruthy();

    // Now succeed on retry
    mocks.rpc.mockImplementation((fn: string) => {
      if (fn === 'leave_group') return Promise.resolve({ data: null, error: null });
      return Promise.resolve({ data: [], error: null });
    });

    fireEvent.click(screen.getByRole('button', { name: 'Confirm leave' }));
    expect(await screen.findByText('Groups screen')).toBeTruthy();
  });

  it('maps get_group_balances pairwise net_paise by other_user_id for group balance and settlements', async () => {
    mocks.rpc.mockImplementation((fn: string) => {
      if (fn === 'get_group_balances') {
        return Promise.resolve({
          data: [{ other_user_id: 'member-user-id', net_paise: 50000 }],
          error: null,
        });
      }
      return Promise.resolve({ data: [], error: null });
    });

    renderPage();

    expect(await screen.findByText(/Your net in this group: \+₹500\.00/)).toBeTruthy();
    expect(screen.getByText('Suggested settlements')).toBeTruthy();
    expect(screen.getAllByText('Regular Member').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('You')).toBeTruthy();
    expect(screen.getByText('₹500.00')).toBeTruthy();
    const settleLink = screen.getByRole('link', { name: 'Settle' });
    expect(settleLink.getAttribute('href')).toContain('groupId=group-100');
  });

  it('simplifies multi-member chains via get_group_member_balances and allows admin group edit', async () => {
    mocks.rpc.mockImplementation((fn: string) => {
      if (fn === 'get_group_balances') {
        return Promise.resolve({
          data: [{ other_user_id: 'member-user-id', net_paise: -50000 }],
          error: null,
        });
      }
      if (fn === 'get_group_member_balances') {
        return Promise.resolve({
          data: [
            { from_user_id: 'admin-user-id', to_user_id: 'member-user-id', amount_paise: 50000 },
          ],
          error: null,
        });
      }
      if (fn === 'update_group_details') {
        return Promise.resolve({ data: true, error: null });
      }
      return Promise.resolve({ data: [], error: null });
    });

    renderPage();

    const settleLink = await screen.findByRole('link', { name: 'Settle' });
    expect(settleLink.getAttribute('href')).toBe(
      '/friends/member-user-id?settle=1&amount=500.00&groupId=group-100'
    );

    fireEvent.click(screen.getByRole('button', { name: 'Group settings' }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit group' }));
    const nameInput = await screen.findByLabelText(/Group name/i);
    fireEvent.change(nameInput, { target: { value: 'Trip to Spiti' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save details' }));

    await waitFor(() => {
      expect(mocks.rpc).toHaveBeenCalledWith(
        'update_group_details',
        expect.objectContaining({
          p_group_id: 'group-100',
          p_name: 'Trip to Spiti',
        })
      );
    });
  });
});
