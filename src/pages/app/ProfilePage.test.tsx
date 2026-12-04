import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetVapidKeyCache } from '../../lib/pushNotifications';
import { db } from '../../lib/supabase';
import { ProfilePage } from './ProfilePage';

const mocks = vi.hoisted(() => ({
  profile: null as {
    id: string;
    username: string;
    display_name: string;
    avatar_url: string | null;
    bio: string | null;
    upi_id: string | null;
  } | null,
  refreshProfile: vi.fn(),
  signOut: vi.fn(),
  deleteAccount: vi.fn(),
  updateSpy: vi.fn(),
  functionsInvoke: vi.fn(),
}));

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 'current-user', email: 'current@example.com' },
    profile: mocks.profile,
    refreshProfile: mocks.refreshProfile,
    signOut: mocks.signOut,
    deleteAccount: mocks.deleteAccount,
  }),
}));

vi.mock('../../lib/supabase', () => ({
  db: {
    from: vi.fn(() => ({
      update: mocks.updateSpy,
    })),
  },
  supabase: {
    functions: {
      invoke: (...args: unknown[]) => mocks.functionsInvoke(...(args as [])),
    },
  },
}));

const VALID_VAPID_KEY =
  'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U';

describe('ProfilePage', () => {
  const originalNotification = globalThis.Notification;
  const originalPushManager = (globalThis as Record<string, unknown>)['PushManager'];
  const originalServiceWorker = navigator.serviceWorker;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    resetVapidKeyCache();
    vi.stubEnv('VITE_SUPABASE_URL', '');
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', '');
    vi.mocked(db.from).mockImplementation(
      () =>
        ({
          update: mocks.updateSpy,
        }) as never
    );
    mocks.functionsInvoke.mockResolvedValue({ data: { ok: true, sent: 1 }, error: null });
    mocks.profile = {
      id: 'current-user',
      username: 'karmamusic4462',
      display_name: 'Pratham Malkan',
      avatar_url: null,
      bio: null,
      upi_id: null,
    };
    mocks.updateSpy.mockReturnValue({
      eq: vi.fn().mockResolvedValue({ error: null }),
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    resetVapidKeyCache();
    if (originalNotification === undefined) {
      delete (globalThis as Record<string, unknown>)['Notification'];
    } else {
      Object.defineProperty(globalThis, 'Notification', {
        configurable: true,
        writable: true,
        value: originalNotification,
      });
    }
    if (originalPushManager === undefined) {
      delete (globalThis as Record<string, unknown>)['PushManager'];
    } else {
      Object.defineProperty(globalThis, 'PushManager', {
        configurable: true,
        writable: true,
        value: originalPushManager,
      });
    }
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: originalServiceWorker,
    });
  });

  it('offers a single-flight retry and hides profile editing until data loads', async () => {
    mocks.profile = null;
    let resolveRefresh: () => void = () => {};
    mocks.refreshProfile.mockImplementation(
      () => new Promise<void>((resolve) => (resolveRefresh = resolve))
    );

    const view = render(
      <MemoryRouter>
        <ProfilePage />
      </MemoryRouter>
    );

    expect(screen.getByRole('alert').textContent).toContain('Your profile could not be loaded.');
    expect(screen.getByText('Profile unavailable')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Edit profile' })).toBeNull();
    expect(screen.queryByLabelText('Display name')).toBeNull();

    const retryButton = screen.getByRole('button', { name: 'Try again' });
    await userEvent.setup().click(retryButton);
    expect(retryButton.hasAttribute('disabled')).toBe(true);
    expect(mocks.refreshProfile).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveRefresh();
    });
    expect(retryButton.hasAttribute('disabled')).toBe(false);

    mocks.profile = {
      id: 'current-user',
      username: 'current_user',
      display_name: 'Loaded profile',
      avatar_url: null,
      bio: null,
      upi_id: null,
    };
    view.rerender(
      <MemoryRouter>
        <ProfilePage />
      </MemoryRouter>
    );
    await userEvent.setup().click(screen.getByRole('button', { name: 'Edit profile' }));
    expect(await screen.findByDisplayValue('Loaded profile')).toBeTruthy();
  });

  it('1. Profile save succeeds with valid editable fields and converts empty upi_id/bio to null', async () => {
    const user = userEvent.setup();
    const eqMock = vi.fn().mockResolvedValue({ error: null });
    mocks.updateSpy.mockReturnValue({ eq: eqMock });
    mocks.refreshProfile.mockResolvedValue(undefined);

    render(
      <MemoryRouter>
        <ProfilePage />
      </MemoryRouter>
    );

    await user.click(screen.getByRole('button', { name: 'Edit profile' }));

    const usernameInput = await screen.findByLabelText('Username');
    await user.clear(usernameInput);
    await user.type(usernameInput, 'karma7');

    const saveButton = screen.getByRole('button', { name: 'Save changes' });
    await user.click(saveButton);

    await waitFor(() => {
      expect(db.from).toHaveBeenCalledWith('profiles');
      expect(mocks.updateSpy).toHaveBeenCalledWith({
        display_name: 'Pratham Malkan',
        username: 'karma7',
        bio: null,
        upi_id: null,
      });
      expect(eqMock).toHaveBeenCalledWith('id', 'current-user');
      expect(mocks.refreshProfile).toHaveBeenCalledTimes(1);
    });

    expect(screen.queryByText('Save changes')).toBeNull();
  });

  it('2. Duplicate username displays the correct message', async () => {
    const user = userEvent.setup();
    const eqMock = vi.fn().mockResolvedValue({
      error: {
        code: '23505',
        message: 'duplicate key value violates unique constraint "profiles_username_key"',
      },
    });
    mocks.updateSpy.mockReturnValue({ eq: eqMock });

    render(
      <MemoryRouter>
        <ProfilePage />
      </MemoryRouter>
    );

    await user.click(screen.getByRole('button', { name: 'Edit profile' }));

    const usernameInput = await screen.findByLabelText('Username');
    await user.clear(usernameInput);
    await user.type(usernameInput, 'taken_user');

    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain(
        'Username already taken. Please choose another.'
      );
    });

    // Form retains the user's typed changes
    expect((screen.getByLabelText('Username') as HTMLInputElement).value).toBe('taken_user');
  });

  it('3. Unauthorized profile update is rejected with safe permission message', async () => {
    const user = userEvent.setup();
    const eqMock = vi.fn().mockResolvedValue({
      error: {
        code: '42501',
        message: 'permission denied for table profiles',
      },
    });
    mocks.updateSpy.mockReturnValue({ eq: eqMock });

    render(
      <MemoryRouter>
        <ProfilePage />
      </MemoryRouter>
    );

    await user.click(screen.getByRole('button', { name: 'Edit profile' }));
    await user.click(await screen.findByRole('button', { name: 'Save changes' }));

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain(
        'You do not have permission to update this profile.'
      );
    });
  });

  it('4. Profile refresh failure is not falsely reported as a failed database write', async () => {
    const user = userEvent.setup();
    const eqMock = vi.fn().mockResolvedValue({ error: null });
    mocks.updateSpy.mockReturnValue({ eq: eqMock });
    mocks.refreshProfile.mockRejectedValue(new Error('Network timeout during refresh'));

    render(
      <MemoryRouter>
        <ProfilePage />
      </MemoryRouter>
    );

    await user.click(screen.getByRole('button', { name: 'Edit profile' }));
    await user.click(await screen.findByRole('button', { name: 'Save changes' }));

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain(
        'Profile changes were saved, but your view could not be refreshed. Please reload the page.'
      );
    });
    expect(screen.queryByText('Failed to save profile.')).toBeNull();
  });

  it('5. Unexpected exceptions always reset loading state and do not leave button spinning', async () => {
    const user = userEvent.setup();
    mocks.updateSpy.mockImplementation(() => {
      throw new Error('Immediate unexpected exception');
    });

    render(
      <MemoryRouter>
        <ProfilePage />
      </MemoryRouter>
    );

    await user.click(screen.getByRole('button', { name: 'Edit profile' }));
    const saveButton = await screen.findByRole('button', { name: 'Save changes' });
    await user.click(saveButton);

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain(
        'An unexpected error occurred while saving your profile. Please try again.'
      );
    });
    // Loading state is reset, button is not disabled
    expect(saveButton.hasAttribute('disabled')).toBe(false);
  });

  it('6. Cancel button restores previous profile values and clears error state', async () => {
    const user = userEvent.setup();

    render(
      <MemoryRouter>
        <ProfilePage />
      </MemoryRouter>
    );

    await user.click(screen.getByRole('button', { name: 'Edit profile' }));

    const usernameInput = (await screen.findByLabelText('Username')) as HTMLInputElement;
    await user.clear(usernameInput);
    await user.type(usernameInput, 'new_unsaved_name');
    expect(usernameInput.value).toBe('new_unsaved_name');

    // Click Cancel
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    // Re-enter edit mode: original value restored
    await user.click(screen.getByRole('button', { name: 'Edit profile' }));
    expect(((await screen.findByLabelText('Username')) as HTMLInputElement).value).toBe(
      'karmamusic4462'
    );
  });

  it('7. Renders Notifications & Web Push card safely even with minimal db.from mock', () => {
    render(
      <MemoryRouter>
        <ProfilePage />
      </MemoryRouter>
    );

    expect(screen.getByRole('region', { name: 'Notifications and Web Push' })).toBeTruthy();
    expect(screen.getByText('Unsupported')).toBeTruthy();
    expect(
      screen.getByRole('switch', { name: 'Expense alerts' }).getAttribute('aria-checked')
    ).toBe('true');
    expect(
      screen.getByRole('switch', { name: 'Settlement alerts' }).getAttribute('aria-checked')
    ).toBe('true');
    expect(
      screen.getByRole('switch', { name: 'Payment reminders' }).getAttribute('aria-checked')
    ).toBe('true');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('8. Toggles notification preferences and persists via notification_preferences upsert', async () => {
    const user = userEvent.setup();
    const upsertSpy = vi.fn().mockResolvedValue({ error: null });
    const maybeSingleSpy = vi.fn().mockResolvedValue({
      data: {
        expense_notifications: true,
        settlement_notifications: false,
        reminder_enabled: true,
      },
      error: null,
    });

    vi.mocked(db.from).mockImplementation((table: string) => {
      if (table === 'notification_preferences') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({ maybeSingle: maybeSingleSpy })),
          })),
          upsert: upsertSpy,
        } as never;
      }
      return { update: mocks.updateSpy } as never;
    });

    render(
      <MemoryRouter>
        <ProfilePage />
      </MemoryRouter>
    );

    const settlementSwitch = screen.getByRole('switch', { name: 'Settlement alerts' });
    await waitFor(() => {
      expect(settlementSwitch.getAttribute('aria-checked')).toBe('false');
    });

    const expenseSwitch = screen.getByRole('switch', { name: 'Expense alerts' });
    await user.click(expenseSwitch);

    await waitFor(() => {
      expect(upsertSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          user_id: 'current-user',
          expense_notifications: false,
          settlement_notifications: false,
          reminder_enabled: true,
        }),
        { onConflict: 'user_id' }
      );
    });
    expect(expenseSwitch.getAttribute('aria-checked')).toBe('false');
  });

  it('9. Subscribes and unsubscribes browser Web Push when supported and configured', async () => {
    const user = userEvent.setup();
    vi.stubEnv('VITE_VAPID_PUBLIC_KEY', VALID_VAPID_KEY);

    const unsubscribeSpy = vi.fn().mockResolvedValue(true);
    const mockSub = {
      endpoint: 'https://push.example/device-1',
      toJSON: () => ({
        endpoint: 'https://push.example/device-1',
        keys: { p256dh: 'p256dh-val', auth: 'auth-val' },
      }),
      unsubscribe: unsubscribeSpy,
    } as unknown as PushSubscription;

    const getSubscription = vi.fn().mockResolvedValue(null);
    const subscribe = vi.fn().mockResolvedValue(mockSub);

    Object.defineProperty(globalThis, 'Notification', {
      configurable: true,
      writable: true,
      value: {
        permission: 'default' as NotificationPermission,
        requestPermission: vi.fn().mockResolvedValue('granted'),
      },
    });
    Object.defineProperty(globalThis, 'PushManager', {
      configurable: true,
      writable: true,
      value: function PushManager() {},
    });
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        ready: Promise.resolve({
          pushManager: { getSubscription, subscribe },
        }),
      },
    });

    const upsertPushSpy = vi.fn().mockResolvedValue({ error: null });
    const deleteEqPushSpy = vi.fn().mockResolvedValue({ error: null });
    vi.mocked(db.from).mockImplementation((table: string) => {
      if (table === 'push_subscriptions') {
        return {
          upsert: upsertPushSpy,
          delete: vi.fn(() => ({ eq: deleteEqPushSpy })),
        } as never;
      }
      return { update: mocks.updateSpy } as never;
    });

    render(
      <MemoryRouter>
        <ProfilePage />
      </MemoryRouter>
    );

    const enableBtn = await screen.findByRole('button', { name: 'Enable push on this device' });
    await user.click(enableBtn);

    expect(await screen.findByText('Push notifications enabled on this device.')).toBeTruthy();
    expect(upsertPushSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: 'current-user',
        endpoint: 'https://push.example/device-1',
      }),
      { onConflict: 'endpoint' }
    );

    getSubscription.mockResolvedValue(mockSub);
    const disableBtn = screen.getByRole('button', { name: 'Disable push on this device' });
    await user.click(disableBtn);

    expect(await screen.findByText('Push notifications disabled on this device.')).toBeTruthy();
    expect(deleteEqPushSpy).toHaveBeenCalledWith('endpoint', 'https://push.example/device-1');
    expect(unsubscribeSpy).toHaveBeenCalledOnce();
  });

  it('10. Discovers VAPID key dynamically on mount and sends test push alert when enabled', async () => {
    const user = userEvent.setup();
    vi.stubEnv('VITE_VAPID_PUBLIC_KEY', '');
    vi.stubEnv('VITE_SUPABASE_URL', 'https://demo-project.supabase.co');

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({ publicKey: VALID_VAPID_KEY }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const mockSub = {
      endpoint: 'https://push.example/dynamic-device',
      toJSON: () => ({
        endpoint: 'https://push.example/dynamic-device',
        keys: { p256dh: 'p256dh-val', auth: 'auth-val' },
      }),
      unsubscribe: vi.fn().mockResolvedValue(true),
    } as unknown as PushSubscription;

    Object.defineProperty(globalThis, 'Notification', {
      configurable: true,
      writable: true,
      value: {
        permission: 'granted' as NotificationPermission,
        requestPermission: vi.fn().mockResolvedValue('granted'),
      },
    });
    Object.defineProperty(globalThis, 'PushManager', {
      configurable: true,
      writable: true,
      value: function PushManager() {},
    });
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        ready: Promise.resolve({
          pushManager: {
            getSubscription: vi.fn().mockResolvedValue(mockSub),
            subscribe: vi.fn(),
          },
        }),
      },
    });

    mocks.functionsInvoke.mockResolvedValueOnce({
      data: { ok: true, sent: 1, message: 'Test alert sent to 1 device.' },
      error: null,
    });

    render(
      <MemoryRouter>
        <ProfilePage />
      </MemoryRouter>
    );

    const testAlertBtn = await screen.findByRole('button', { name: 'Send test alert' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://demo-project.supabase.co/functions/v1/send-web-push',
      expect.objectContaining({ method: 'GET' })
    );
    expect(screen.getByText('Active')).toBeTruthy();

    await user.click(testAlertBtn);

    expect(mocks.functionsInvoke).toHaveBeenCalledWith('send-web-push', {
      method: 'POST',
      body: { mode: 'test' },
    });
    expect(await screen.findByText('Test alert sent to 1 device.')).toBeTruthy();
  });
});
