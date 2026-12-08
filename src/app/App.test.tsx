import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';
import { ROUTES } from './routes';

const mocks = vi.hoisted(() => ({
  authState: {
    user: { id: 'u-me', email: 'pratham@example.com' } as { id: string; email: string } | null,
    session: { user: { id: 'u-me' } } as { user: { id: string } } | null,
    profile: { id: 'u-me', username: 'pratham', display_name: 'Pratham', avatar_url: null },
    loading: false,
    profileLoading: false,
    emailVerified: true,
    accountDeactivated: false,
  },
  initNativeLifecycle: vi.fn().mockResolvedValue(undefined),
  hideNativeSplash: vi.fn().mockResolvedValue(undefined),
  deepLinkHandler: null as ((path: string) => void) | null,
}));

vi.mock('../features/auth/AuthContext', () => ({
  useAuth: () => mocks.authState,
}));

vi.mock('../lib/platform', () => ({
  initNativeLifecycle: mocks.initNativeLifecycle,
  hideNativeSplash: mocks.hideNativeSplash,
  registerDeepLinkNavigator: (cb: (path: string) => void) => {
    mocks.deepLinkHandler = cb;
    return () => {
      mocks.deepLinkHandler = null;
    };
  },
  isNativePlatform: () => false,
  getAppPlatform: () => 'web',
  getDevicePermissionsSnapshot: vi
    .fn()
    .mockResolvedValue({ camera: 'prompt', notifications: 'prompt' }),
  hasNativePushToken: () => false,
  isUpiAppLaunchSupported: () => false,
  launchUpiPaymentAsync: vi.fn().mockResolvedValue({ launched: false }),
  openNativeAppSettings: vi.fn(),
  registerNativePushNotifications: vi.fn(),
  unregisterNativePushToken: vi.fn(),
  syncNativeStatusBar: vi.fn(),
}));

vi.mock('./ServiceWorkerBridge', () => ({
  ServiceWorkerBridge: () => null,
}));

vi.mock('../hooks/useOnlineStatus', () => ({
  useOnlineStatus: () => true,
}));

vi.mock('../features/home/HomePage', () => ({
  HomePage: () => <div>Home Screen</div>,
}));
vi.mock('../features/friends/FriendsPage', () => ({
  FriendsPage: () => <div>Friends Screen</div>,
}));
vi.mock('../features/friends/FriendDetailPage', () => ({
  FriendDetailPage: () => <div>Friend Detail Screen</div>,
}));
vi.mock('../features/friends/InvitePage', () => ({
  InvitePage: () => <div>Invite Screen</div>,
}));
vi.mock('../features/groups/GroupsPage', () => ({
  GroupsPage: () => <div>Groups Screen</div>,
}));
vi.mock('../features/groups/CreateGroupPage', () => ({
  CreateGroupPage: () => <div>Create Group Screen</div>,
}));
vi.mock('../features/groups/GroupDetailPage', () => ({
  GroupDetailPage: () => <div>Group Detail Screen</div>,
}));
vi.mock('../features/expenses/AddExpensePage', () => ({
  AddExpensePage: () => <div>Add Expense Screen</div>,
}));
vi.mock('../features/expenses/EditExpensePage', () => ({
  EditExpensePage: () => <div>Edit Expense Screen</div>,
}));
vi.mock('../features/expenses/ExpenseDetailPage', () => ({
  ExpenseDetailPage: () => <div>Expense Detail Screen</div>,
}));
vi.mock('../features/activity/ActivityPage', () => ({
  ActivityPage: () => <div>Activity Screen</div>,
}));
vi.mock('../features/notifications/NotificationsPage', () => ({
  NotificationsPage: () => <div>Notifications Screen</div>,
}));
vi.mock('../features/profile/ProfilePage', () => ({
  ProfilePage: () => <div>Profile Screen</div>,
}));
vi.mock('../features/auth/LoginPage', () => ({
  LoginPage: () => <div>Login Screen</div>,
}));
vi.mock('../features/auth/VerifyEmailPage', () => ({
  VerifyEmailPage: () => <div>Verify Email Screen</div>,
}));

describe('App router, guards, and native lifecycle integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authState = {
      user: { id: 'u-me', email: 'pratham@example.com' },
      session: { user: { id: 'u-me' } },
      profile: { id: 'u-me', username: 'pratham', display_name: 'Pratham', avatar_url: null },
      loading: false,
      profileLoading: false,
      emailVerified: true,
      accountDeactivated: false,
    };
  });

  it('redirects unauthenticated users from protected tabs to /login and keeps public legal/invite routes open', async () => {
    mocks.authState.user = null;
    mocks.authState.session = null;

    const { unmount } = render(
      <MemoryRouter initialEntries={[ROUTES.friends]}>
        <App />
      </MemoryRouter>
    );

    expect(await screen.findByText('Login Screen')).toBeTruthy();
    expect(mocks.initNativeLifecycle).toHaveBeenCalledOnce();
    expect(mocks.hideNativeSplash).toHaveBeenCalled();
    unmount();

    render(
      <MemoryRouter initialEntries={[ROUTES.privacy]}>
        <App />
      </MemoryRouter>
    );
    expect(await screen.findByRole('heading', { name: 'Privacy Policy' })).toBeTruthy();
  });

  it('redirects authenticated unverified accounts cleanly to /verify-email', async () => {
    mocks.authState.emailVerified = false;

    render(
      <MemoryRouter initialEntries={[ROUTES.home]}>
        <App />
      </MemoryRouter>
    );

    expect(await screen.findByText('Verify Email Screen')).toBeTruthy();
  });

  it('navigates cleanly via registered Capacitor deep-link callback and renders NotFound on removed legacy paths', async () => {
    render(
      <MemoryRouter initialEntries={[ROUTES.home]}>
        <App />
      </MemoryRouter>
    );

    expect(await screen.findByText('Home Screen')).toBeTruthy();
    expect(mocks.deepLinkHandler).not.toBeNull();

    act(() => {
      mocks.deepLinkHandler?.(ROUTES.friendDetail('f-1'));
    });
    expect(await screen.findByText('Friend Detail Screen')).toBeTruthy();

    act(() => {
      mocks.deepLinkHandler?.('/people');
    });
    await waitFor(() => {
      expect(screen.getByText('Page not found')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('link', { name: 'Go home' }));
    expect(await screen.findByText('Home Screen')).toBeTruthy();
  });

  it('routes every canonical app screen and hides BottomNav only on full-screen composer routes', async () => {
    const routesToCheck: Array<[string, string, boolean]> = [
      [ROUTES.friends, 'Friends Screen', true],
      [ROUTES.groups, 'Groups Screen', true],
      [ROUTES.newGroup, 'Create Group Screen', false],
      [ROUTES.groupDetail('g-1'), 'Group Detail Screen', true],
      [ROUTES.newExpense, 'Add Expense Screen', false],
      [ROUTES.expenseDetail('e-1'), 'Expense Detail Screen', true],
      [ROUTES.editExpense('e-1'), 'Edit Expense Screen', false],
      [ROUTES.activity, 'Activity Screen', true],
      [ROUTES.notifications, 'Notifications Screen', true],
      [ROUTES.profile, 'Profile Screen', true],
      [ROUTES.invite('valid_token_123456'), 'Invite Screen', false],
    ];

    for (const [path, label, expectsNav] of routesToCheck) {
      const { unmount } = render(
        <MemoryRouter initialEntries={[path]}>
          <App />
        </MemoryRouter>
      );
      expect(await screen.findByText(label)).toBeTruthy();
      const nav = screen.queryByRole('navigation', { name: 'Main navigation' });
      expect(Boolean(nav)).toBe(expectsNav);
      unmount();
    }
  });
});
