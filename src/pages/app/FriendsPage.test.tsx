import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FriendsPage } from './FriendsPage';

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  rpc: vi.fn(),
  dbFrom: vi.fn(),
  dbRpc: vi.fn(),
  update: vi.fn(),
  eq: vi.fn(),
  user: { id: 'current-user' },
}));

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: mocks.user, emailVerified: true }),
}));

vi.mock('../../lib/supabase', () => ({
  supabase: { from: mocks.from, rpc: mocks.rpc },
  db: { from: mocks.dbFrom, rpc: mocks.dbRpc },
}));

vi.mock('../../components/ui/ShareInviteModal', () => ({
  ShareInviteModal: ({ onClose }: { onClose: () => void }) => (
    <div data-testid="share-invite-modal">
      <button onClick={onClose}>Close invite modal</button>
    </div>
  ),
}));

function renderPage() {
  return render(
    <MemoryRouter>
      <FriendsPage />
    </MemoryRouter>
  );
}

describe('FriendsPage request and failure states', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.from.mockImplementation((table: string) => {
      const builder: Record<string, unknown> = {};
      for (const method of ['select', 'or', 'in', 'ilike', 'neq', 'limit']) {
        builder[method] = vi.fn(() => builder);
      }
      builder.then = (resolve: (value: unknown) => unknown) =>
        Promise.resolve(
          table === 'friend_requests' ? { data: [], error: null } : { data: [], error: null }
        ).then(resolve);
      return builder;
    });
    mocks.rpc.mockResolvedValue({ data: [], error: null });
    mocks.dbRpc.mockResolvedValue({ data: true, error: null });
    mocks.dbFrom.mockImplementation(() => ({
      update: mocks.update,
    }));
    mocks.update.mockImplementation(() => ({ eq: mocks.eq }));
    mocks.eq.mockImplementation(() => ({
      select: vi.fn(() => ({
        maybeSingle: vi.fn().mockResolvedValue({ data: { id: 'request-1' }, error: null }),
      })),
    }));
  });

  it('shows a recoverable error instead of presenting failed reads as an empty friend list', async () => {
    mocks.from.mockImplementationOnce(() => {
      const builder: Record<string, unknown> = {};
      builder.select = vi.fn(() => builder);
      builder.or = vi.fn(() => ({
        then: (resolve: (value: unknown) => unknown) =>
          Promise.resolve({ data: null, error: new Error('network unavailable') }).then(resolve),
      }));
      return builder;
    });

    renderPage();

    expect(await screen.findByText(/Could not load friends and balances/)).toBeTruthy();
    expect(screen.queryByText('No friends yet')).toBeNull();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('lets a user cancel an outgoing request', async () => {
    const rows = [
      {
        id: 'request-1',
        sender_id: 'current-user',
        receiver_id: 'other-user',
        status: 'pending',
        created_at: '2026-10-22T00:00:00.000Z',
      },
    ];
    mocks.from.mockImplementation((table: string) => {
      const builder: Record<string, unknown> = {};
      const result =
        table === 'friend_requests'
          ? { data: rows, error: null }
          : {
              data: [
                {
                  id: 'other-user',
                  username: 'other',
                  display_name: 'Other Person',
                  avatar_url: null,
                },
              ],
              error: null,
            };
      for (const method of ['select', 'or', 'in', 'ilike', 'neq', 'limit']) {
        builder[method] = vi.fn(() => builder);
      }
      builder.then = (resolve: (value: unknown) => unknown) =>
        Promise.resolve(result).then(resolve);
      return builder;
    });

    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel request to Other Person' }));

    await waitFor(() => expect(mocks.update).toHaveBeenCalledWith({ status: 'cancelled' }));
    expect(mocks.eq).toHaveBeenCalledWith('id', 'request-1');
  });

  it('supports Guest Contacts creation, quick guest expense, settle, invite, and remove', async () => {
    const sampleGuests = [
      {
        id: 'guest-1',
        owner_id: 'current-user',
        display_name: 'Rohan Guest',
        contact_hint: 'Roommate',
        created_at: '2026-10-20T00:00:00.000Z',
      },
    ];
    const sampleGuestExpenses = [
      {
        id: 'gexp-1',
        owner_id: 'current-user',
        guest_id: 'guest-1',
        title: 'Coffee',
        total_paise: 40000,
        guest_share_paise: 20000,
        paid_by_owner: true,
        expense_date: '2026-10-21',
        settled_at: null,
        created_at: '2026-10-21T00:00:00.000Z',
      },
    ];

    mocks.from.mockImplementation((table: string) => {
      const builder: Record<string, unknown> = {};
      for (const method of ['select', 'or', 'in', 'ilike', 'neq', 'limit']) {
        builder[method] = vi.fn(() => builder);
      }
      const data =
        table === 'guest_contacts'
          ? sampleGuests
          : table === 'guest_expenses'
            ? sampleGuestExpenses
            : [];
      builder.then = (resolve: (value: unknown) => unknown) =>
        Promise.resolve({ data, error: null }).then(resolve);
      return builder;
    });

    renderPage();

    expect(await screen.findByText(/Guest Contacts \(Not on Fall Split yet\)/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Guest Contacts/i }));
    expect(await screen.findByText('Rohan Guest')).toBeTruthy();
    expect(screen.getByText('Coffee')).toBeTruthy();
    expect(screen.getByText('₹200.00')).toBeTruthy();

    // Add guest contact
    fireEvent.click(screen.getByRole('button', { name: /Add guest/i }));
    fireEvent.change(screen.getByLabelText('Guest name'), { target: { value: 'Asha' } });
    fireEvent.change(screen.getByLabelText('Phone or note'), {
      target: { value: 'College friend' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save guest' }));

    await waitFor(() => {
      expect(mocks.dbRpc).toHaveBeenCalledWith('create_guest_contact', {
        p_display_name: 'Asha',
        p_contact_hint: 'College friend',
      });
    });

    // Record quick guest expense with expression evaluation
    fireEvent.click(screen.getByRole('button', { name: 'Add expense' }));
    fireEvent.change(screen.getByLabelText('Expense description'), { target: { value: 'Cab' } });
    fireEvent.change(screen.getByLabelText('Total amount in rupees'), {
      target: { value: '250+150' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save expense' }));

    await waitFor(() => {
      expect(mocks.dbRpc).toHaveBeenCalledWith('add_guest_expense', {
        p_guest_id: 'guest-1',
        p_title: 'Cab',
        p_total_paise: 40000,
        p_guest_share_paise: 20000,
        p_paid_by_owner: true,
      });
    });

    // 1-tap Mark settled
    fireEvent.click(screen.getByRole('button', { name: 'Mark settled' }));
    await waitFor(() => {
      expect(mocks.dbRpc).toHaveBeenCalledWith('settle_guest_expense', {
        p_guest_expense_id: 'gexp-1',
      });
    });

    // 1-tap Invite to Fall Split
    fireEvent.click(screen.getByRole('button', { name: 'Invite to Fall Split' }));
    expect(await screen.findByTestId('share-invite-modal')).toBeTruthy();
    fireEvent.click(screen.getByText('Close invite modal'));

    // 1-tap Remove
    fireEvent.click(screen.getByRole('button', { name: 'Remove Rohan Guest' }));
    await waitFor(() => {
      expect(mocks.dbRpc).toHaveBeenCalledWith('delete_guest_contact', {
        p_guest_id: 'guest-1',
      });
    });
  });
});
