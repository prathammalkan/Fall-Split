import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ROUTES } from '../../app/routes';
import { PrivacyPage, SupportPage, TermsPage } from '../legal/LegalPages';
import { NotificationsPage } from './NotificationsPage';
import { ProfilePage } from '../profile/ProfilePage';

const mockAuthState = vi.hoisted(() => ({
  user: { id: 'u-me', email: 'pratham@example.com' },
  session: { user: { id: 'u-me' } },
  profileLoading: false,
  profile: {
    id: 'u-me',
    username: 'pratham',
    display_name: 'Pratham Malkan',
    upi_id: 'pratham@okaxis',
    bio: 'Building clean software',
    avatar_url: null,
    created_at: '',
    updated_at: '',
    deleted_at: null,
  } as {
    id: string;
    username: string;
    display_name: string;
    upi_id: string | null;
    bio: string | null;
    avatar_url: string | null;
    created_at: string;
    updated_at: string;
    deleted_at: string | null;
  } | null,
}));

const mocks = vi.hoisted(() => ({
  dbFrom: vi.fn(),
  supabaseFrom: vi.fn(),
  syncBadge: vi.fn(),
  signOut: vi.fn().mockResolvedValue(undefined),
  refreshProfile: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../auth/AuthContext', () => ({
  useAuth: () => ({
    user: mockAuthState.user,
    session: mockAuthState.session,
    profile: mockAuthState.profile,
    profileLoading: mockAuthState.profileLoading,
    refreshProfile: mocks.refreshProfile,
    signOut: mocks.signOut,
    deleteAccount: vi.fn().mockResolvedValue({ error: null }),
  }),
}));

vi.mock('../../lib/pushNotifications', () => ({
  getNotificationPermissionState: () => 'default',
  isPushSupported: () => false,
  isWebPushConfigured: () => false,
  resolveVapidPublicKey: () => null,
  subscribeBrowserPush: vi.fn(),
  syncAppBadge: mocks.syncBadge,
  syncExistingPushSubscription: vi.fn(),
  unsubscribeBrowserPush: vi.fn(),
}));

vi.mock('../../lib/platform', () => ({
  exportTextDocument: vi.fn(),
  getDevicePermissionsSnapshot: vi.fn().mockResolvedValue({ notifications: 'granted' }),
  hasNativePushToken: () => false,
  isNativePlatform: () => false,
  openNativeAppSettings: vi.fn(),
  registerNativePushNotifications: vi.fn(),
  syncNativeStatusBar: vi.fn(),
  unregisterNativePushToken: vi.fn(),
}));

vi.mock('../../hooks/usePwaInstall', () => ({
  detectIosDevice: () => false,
  detectStandalonePwa: () => false,
  usePwaInstall: () => ({
    canInstall: false,
    isInstalled: false,
    isIos: false,
    promptInstall: vi.fn(),
  }),
}));

vi.mock('../../lib/supabase', () => ({
  db: { from: mocks.dbFrom },
  supabase: { from: mocks.supabaseFrom },
}));

describe('Notifications, Profile, and Legal pages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthState.profileLoading = false;
  });

  it('routes notification items cleanly to canonical routes without legacy /settlements paths', async () => {
    mocks.supabaseFrom.mockImplementation(() => ({
      select: () => ({
        eq: () => ({
          order: () => ({
            limit: () =>
              Promise.resolve({
                data: [
                  {
                    id: 'n-1',
                    user_id: 'u-me',
                    type: 'settlement_confirmed',
                    title: 'Priya settled ₹250.00',
                    body: 'Instant payment recorded',
                    read_at: null,
                    data: { friend_id: 'f-1' },
                    created_at: '2026-12-06T09:00:00Z',
                  },
                  {
                    id: 'n-2',
                    user_id: 'u-me',
                    type: 'friend_request',
                    title: 'New request from Rahul',
                    body: null,
                    read_at: null,
                    data: null,
                    created_at: '2026-12-06T08:00:00Z',
                  },
                ],
                error: null,
              }),
          }),
        }),
      }),
    }));
    mocks.dbFrom.mockImplementation(() => ({
      update: () => ({
        eq: () => ({
          is: () => Promise.resolve({ error: null }),
        }),
      }),
    }));

    render(
      <MemoryRouter initialEntries={[ROUTES.notifications]}>
        <Routes>
          <Route path={ROUTES.notifications} element={<NotificationsPage />} />
          <Route path="/friends/:userId" element={<div>Friend Ledger</div>} />
          <Route path={ROUTES.friends} element={<div>Friends Directory</div>} />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText('Priya settled ₹250.00')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: /Priya settled/i }));
    expect(await screen.findByText('Friend Ledger')).toBeTruthy();
  });

  it('waits cleanly while profileLoading is true before rendering Account UI', async () => {
    mockAuthState.profileLoading = true;
    const savedProfile = mockAuthState.profile;
    mockAuthState.profile = null;

    mocks.dbFrom.mockImplementation(() => ({
      select: () => ({
        eq: () => ({
          maybeSingle: () => Promise.resolve({ data: null, error: null }),
        }),
      }),
    }));

    render(
      <MemoryRouter initialEntries={[ROUTES.profile]}>
        <ProfilePage />
      </MemoryRouter>
    );

    expect(screen.queryByText(/could not load/i)).toBeNull();
    mockAuthState.profile = savedProfile;
  });

  it('renders Account profile card and handles theme preference switching', async () => {
    mocks.dbFrom.mockImplementation(() => ({
      select: () => ({
        eq: () => ({
          maybeSingle: () => Promise.resolve({ data: null, error: null }),
        }),
      }),
    }));

    render(
      <MemoryRouter initialEntries={[ROUTES.profile]}>
        <ProfilePage />
      </MemoryRouter>
    );

    expect(screen.getByText('Pratham Malkan')).toBeTruthy();
    expect(screen.getByText('@pratham')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /dark/i }));
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
  });

  it('renders Privacy, Terms, and Support documents cleanly with Pratham Malkan ownership', () => {
    render(
      <MemoryRouter>
        <PrivacyPage />
        <TermsPage />
        <SupportPage />
      </MemoryRouter>
    );

    expect(screen.getByRole('heading', { name: 'Privacy Policy' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Terms & Conditions' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Contact & Support' })).toBeTruthy();
    expect(screen.getAllByText(/Pratham Malkan/i).length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('karmamusic4462@gmail.com').length).toBeGreaterThanOrEqual(2);
  });
});
