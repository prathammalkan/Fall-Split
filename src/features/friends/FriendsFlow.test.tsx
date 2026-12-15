import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ROUTES } from '../../app/routes';
import { FriendDetailPage } from './FriendDetailPage';
import { FriendsPage } from './FriendsPage';
import { InvitePage } from './InvitePage';
import { InviteQrScanner } from './InviteQrScanner';
import { SettleUpSheet } from './SettleUpSheet';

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
    friendsList: 'friends_list',
    friendDetail: (id: string) => `friend_${id}`,
    groupDetail: (id: string) => `group_${id}`,
    userSearch: (q: string) => `search_${q}`,
  },
  STALE_TTL_MS: 60_000,
  SEARCH_CACHE_TTL_MS: 60_000,
  readCache: () => ({ data: null, isStale: false }),
  writeCache: vi.fn(),
  invalidateCache: vi.fn(),
  invalidateLedgerCaches: vi.fn(),
  markLedgerCachesStale: vi.fn(),
}));

vi.mock('../../lib/platform', () => ({
  ensureCameraPermission: vi.fn().mockResolvedValue({ granted: false }),
  exportCsvDocument: vi.fn(),
  getConfiguredInviteOrigin: () => 'https://fall-split.vercel.app',
  getPublicAppOrigin: () => 'https://fall-split.vercel.app',
  isNativePlatform: () => false,
  isUpiAppLaunchSupported: vi.fn(() => false),
  launchUpiPayment: vi.fn(),
  launchUpiPaymentAsync: vi.fn().mockResolvedValue({ launched: true }),
  openNativeAppSettings: vi.fn(),
  shareLinkOrText: vi.fn().mockResolvedValue('shared'),
  triggerSuccessHaptic: vi.fn(),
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

describe('Friends & Invite flows', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('loads FriendsPage balances and sends payment request via search', async () => {
    mocks.dbFrom.mockImplementation((table: string) => {
      if (table === 'friend_requests') {
        return {
          select: () => ({
            in: () =>
              Promise.resolve({
                data: [
                  {
                    id: 'fr-1',
                    sender_id: 'u-me',
                    receiver_id: 'f-1',
                    status: 'accepted',
                    receiver: {
                      id: 'f-1',
                      username: 'priya',
                      display_name: 'Priya',
                      avatar_url: null,
                    },
                  },
                ],
                error: null,
              }),
          }),
        };
      }
      return { select: () => Promise.resolve({ data: [], error: null }) };
    });

    mocks.supabaseRpc.mockResolvedValue({
      data: [{ other_user_id: 'f-1', net_paise: 42000 }],
      error: null,
    });

    mocks.dbRpc.mockImplementation((fn: string) => {
      if (fn === 'get_suggested_friends') return Promise.resolve({ data: [], error: null });
      if (fn === 'search_discoverable_profiles') {
        return Promise.resolve({
          data: [{ id: 'u-new', username: 'rahul', display_name: 'Rahul', avatar_url: null }],
          error: null,
        });
      }
      if (fn === 'send_friend_request') return Promise.resolve({ data: 'fr-new', error: null });
      return Promise.resolve({ data: null, error: null });
    });

    render(
      <MemoryRouter initialEntries={[ROUTES.friends]}>
        <FriendsPage />
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText('Priya')).toBeTruthy();
    });
    expect(screen.getByText('₹420.00')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Search people by username'), {
      target: { value: 'ra' },
    });

    await waitFor(() => {
      expect(screen.getByText('Rahul')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => {
      expect(mocks.dbRpc).toHaveBeenCalledWith('send_friend_request', { p_receiver_id: 'u-new' });
    });
  });

  it('validates manual invite links cleanly in InviteQrScanner', () => {
    const onScan = vi.fn();
    render(<InviteQrScanner embedded onScan={onScan} onClose={vi.fn()} />);

    const input = screen.getByLabelText(/or paste invitation link/i);
    fireEvent.change(input, { target: { value: 'https://evil.example/invite/abcdef1234567890' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(onScan).not.toHaveBeenCalled();

    fireEvent.change(input, {
      target: { value: 'https://fall-split.vercel.app/invite/token_1234567890abcdef' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(onScan).toHaveBeenCalledWith('token_1234567890abcdef');
  });

  it('loads invitation preview and accepts via accept_invitation', async () => {
    mocks.dbRpc.mockImplementation((fn: string) => {
      if (fn === 'get_invitation_preview') {
        return Promise.resolve({ data: { type: 'group', creator_name: 'Priya' }, error: null });
      }
      if (fn === 'accept_invitation') {
        return Promise.resolve({
          data: { success: true, type: 'group', groupId: 'g-1' },
          error: null,
        });
      }
      return Promise.resolve({ data: null, error: null });
    });

    render(
      <MemoryRouter initialEntries={['/invite/valid_invite_token_123456']}>
        <Routes>
          <Route path="/invite/:token" element={<InvitePage />} />
          <Route path="/groups/:groupId" element={<div>Group Destination</div>} />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText(/Priya/i)).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Accept invitation' }));
    await waitFor(() => {
      expect(screen.getByText(/you're connected/i)).toBeTruthy();
    });
  });

  it('records 1-tap instant settlement and handles payment reminders on FriendDetailPage', async () => {
    mocks.dbRpc.mockImplementation((fn: string) => {
      if (fn === 'get_profile_for_user') {
        return Promise.resolve({
          data: [
            {
              id: 'f-1',
              username: 'priya',
              display_name: 'Priya',
              upi_id: 'priya@okaxis',
              avatar_url: null,
              bio: null,
            },
          ],
          error: null,
        });
      }
      if (fn === 'record_instant_settlement') return Promise.resolve({ data: 's-1', error: null });
      if (fn === 'send_payment_reminder') {
        return Promise.resolve({ error: { message: 'Reminder already sent recently' } });
      }
      return Promise.resolve({ data: [], error: null });
    });

    mocks.supabaseRpc.mockResolvedValue({
      data: [{ other_user_id: 'f-1', net_paise: 30000 }],
      error: null,
    });

    mocks.supabaseFrom.mockImplementation(() => ({
      select: () => ({
        eq: () => ({
          limit: () => Promise.resolve({ data: [], error: null }),
        }),
      }),
    }));

    render(
      <MemoryRouter initialEntries={[ROUTES.friendDetail('f-1')]}>
        <Routes>
          <Route path="/friends/:userId" element={<FriendDetailPage />} />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText('₹300.00')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Remind' }));
    await waitFor(() => {
      expect(screen.getByText(/try again in 12 hours/i)).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Settle up' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm received' }));

    await waitFor(() => {
      expect(mocks.dbRpc).toHaveBeenCalledWith(
        'record_instant_settlement',
        expect.objectContaining({
          p_other_user_id: 'f-1',
          p_amount_paise: 30000,
          p_direction: 'received',
        })
      );
    });
  });

  it('reveals UPI QR and helpful guidance on SettleUpSheet when Android reports no UPI app installed', async () => {
    const platform = await import('../../lib/platform');
    vi.mocked(platform.isUpiAppLaunchSupported).mockReturnValueOnce(true);
    vi.mocked(platform.launchUpiPaymentAsync).mockResolvedValueOnce({
      launched: false,
      reason: 'no_upi_app',
    });

    render(
      <SettleUpSheet
        open
        onClose={vi.fn()}
        friendName="Priya"
        friendUpiId="priya@okaxis"
        effectiveNetPaise={-25000}
        amount="250.00"
        onAmountChange={vi.fn()}
        settling={false}
        error={null}
        onSubmit={vi.fn()}
      />
    );

    const button = await screen.findByRole('button', { name: /Open UPI app/i });
    fireEvent.click(button);

    await waitFor(() => {
      expect(screen.getByText(/No UPI app found on this device/i)).toBeTruthy();
    });
  });
});
