import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockUpsert = vi.fn();
const mockDeleteEq = vi.fn();
const mockDelete = vi.fn(() => ({ eq: mockDeleteEq }));
const mockFrom = vi.fn(() => ({
  upsert: mockUpsert,
  delete: mockDelete,
}));
const mockGetUser = vi.fn();
const mockFunctionsInvoke = vi.fn();

vi.mock('./supabase', () => ({
  db: {
    from: (...args: unknown[]) => mockFrom(...(args as [])),
  },
  supabase: {
    auth: {
      getUser: (...args: unknown[]) => mockGetUser(...(args as [])),
    },
    functions: {
      invoke: (...args: unknown[]) => mockFunctionsInvoke(...(args as [])),
    },
  },
}));

import {
  getNotificationPermissionState,
  isPushSupported,
  isWebPushConfigured,
  resetVapidKeyCache,
  resolveVapidPublicKey,
  sendTestPushNotification,
  subscribeBrowserPush,
  syncAppBadge,
  unsubscribeBrowserPush,
  urlBase64ToUint8Array,
} from './pushNotifications';

const VALID_VAPID_KEY =
  'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U';

describe('pushNotifications', () => {
  const originalNotification = globalThis.Notification;
  const originalPushManager = (globalThis as Record<string, unknown>)['PushManager'];
  const originalServiceWorker = navigator.serviceWorker;

  function setupPushBrowser(options?: {
    permission?: NotificationPermission;
    requestResult?: NotificationPermission;
    existingSubscription?: PushSubscription | null;
    newSubscription?: PushSubscription;
    subscribeError?: Error;
  }) {
    const permission = options?.permission ?? 'default';
    const requestPermission = vi.fn().mockResolvedValue(options?.requestResult ?? 'granted');

    Object.defineProperty(globalThis, 'Notification', {
      configurable: true,
      writable: true,
      value: {
        permission,
        requestPermission,
      },
    });

    Object.defineProperty(globalThis, 'PushManager', {
      configurable: true,
      writable: true,
      value: function PushManager() {},
    });

    const getSubscription = vi.fn().mockResolvedValue(options?.existingSubscription ?? null);
    const subscribe = options?.subscribeError
      ? vi.fn().mockRejectedValue(options.subscribeError)
      : vi.fn().mockResolvedValue(options?.newSubscription);

    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        ready: Promise.resolve({
          pushManager: {
            getSubscription,
            subscribe,
          },
        }),
      },
    });

    return { requestPermission, getSubscription, subscribe };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    resetVapidKeyCache();
    vi.stubEnv('VITE_SUPABASE_URL', '');
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', '');
    mockUpsert.mockResolvedValue({ error: null });
    mockDeleteEq.mockResolvedValue({ error: null });
    mockGetUser.mockResolvedValue({ data: { user: { id: 'user-123' } }, error: null });
    mockFunctionsInvoke.mockResolvedValue({ data: { ok: true, sent: 1 }, error: null });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    resetVapidKeyCache();
    Object.defineProperty(globalThis, 'Notification', {
      configurable: true,
      writable: true,
      value: originalNotification,
    });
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

  it('detects browser push support and permission state cleanly', () => {
    // @ts-expect-error testing missing Notification
    delete globalThis.Notification;
    expect(isPushSupported()).toBe(false);
    expect(getNotificationPermissionState()).toBe('unsupported');

    setupPushBrowser({ permission: 'granted' });
    expect(isPushSupported()).toBe(true);
    expect(getNotificationPermissionState()).toBe('granted');
  });

  it('validates VITE_VAPID_PUBLIC_KEY configuration and decodes base64url keys', () => {
    vi.stubEnv('VITE_VAPID_PUBLIC_KEY', '');
    expect(isWebPushConfigured()).toBe(false);

    vi.stubEnv('VITE_VAPID_PUBLIC_KEY', 'your-vapid-public-key');
    expect(isWebPushConfigured()).toBe(false);

    vi.stubEnv('VITE_VAPID_PUBLIC_KEY', 'not valid spaces!');
    expect(isWebPushConfigured()).toBe(false);

    vi.stubEnv('VITE_VAPID_PUBLIC_KEY', VALID_VAPID_KEY);
    expect(isWebPushConfigured()).toBe(true);

    const bytes = urlBase64ToUint8Array(VALID_VAPID_KEY);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes.byteLength).toBe(65);
    expect(bytes[0]).toBe(0x04);
  });

  it('returns non-throwing status when unsupported, unconfigured, or denied', async () => {
    // @ts-expect-error testing missing Notification
    delete globalThis.Notification;
    await expect(subscribeBrowserPush()).resolves.toMatchObject({
      ok: false,
      status: 'unsupported',
    });

    setupPushBrowser({ permission: 'default' });
    vi.stubEnv('VITE_VAPID_PUBLIC_KEY', '');
    await expect(subscribeBrowserPush()).resolves.toMatchObject({
      ok: false,
      status: 'unconfigured',
    });

    vi.stubEnv('VITE_VAPID_PUBLIC_KEY', VALID_VAPID_KEY);
    setupPushBrowser({ permission: 'denied' });
    await expect(subscribeBrowserPush()).resolves.toMatchObject({
      ok: false,
      status: 'denied',
    });

    setupPushBrowser({ permission: 'default', requestResult: 'denied' });
    await expect(subscribeBrowserPush()).resolves.toMatchObject({
      ok: false,
      status: 'denied',
    });
  });

  it('subscribes via PushManager with Uint8Array key and saves to public.push_subscriptions via db', async () => {
    vi.stubEnv('VITE_VAPID_PUBLIC_KEY', VALID_VAPID_KEY);
    const mockSub = {
      endpoint: 'https://fcm.googleapis.com/fcm/send/sub-1',
      toJSON: () => ({
        endpoint: 'https://fcm.googleapis.com/fcm/send/sub-1',
        keys: {
          p256dh: 'p256dh-key-val',
          auth: 'auth-key-val',
        },
      }),
      unsubscribe: vi.fn().mockResolvedValue(true),
    } as unknown as PushSubscription;

    const { requestPermission, subscribe } = setupPushBrowser({
      permission: 'default',
      requestResult: 'granted',
      existingSubscription: null,
      newSubscription: mockSub,
    });

    const result = await subscribeBrowserPush();

    expect(result).toMatchObject({
      ok: true,
      status: 'subscribed',
      endpoint: 'https://fcm.googleapis.com/fcm/send/sub-1',
    });
    expect(requestPermission).toHaveBeenCalledOnce();
    expect(subscribe).toHaveBeenCalledWith({
      userVisibleOnly: true,
      applicationServerKey: expect.any(Uint8Array),
    });
    expect(mockFrom).toHaveBeenCalledWith('push_subscriptions');
    expect(mockUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: 'user-123',
        endpoint: 'https://fcm.googleapis.com/fcm/send/sub-1',
        p256dh: 'p256dh-key-val',
        auth: 'auth-key-val',
        user_agent: expect.any(String),
      }),
      { onConflict: 'endpoint' }
    );
  });

  it('returns non-throwing error result when database upsert fails', async () => {
    vi.stubEnv('VITE_VAPID_PUBLIC_KEY', VALID_VAPID_KEY);
    mockUpsert.mockResolvedValue({ error: { message: 'RLS violation' } });
    const mockSub = {
      endpoint: 'https://push.example/1',
      toJSON: () => ({
        keys: { p256dh: 'k1', auth: 'k2' },
      }),
    } as unknown as PushSubscription;

    setupPushBrowser({
      permission: 'granted',
      existingSubscription: mockSub,
    });

    const result = await subscribeBrowserPush();
    expect(result).toEqual({
      ok: false,
      status: 'error',
      message: 'RLS violation',
    });
  });

  it('unsubscribes and deletes row from public.push_subscriptions via db', async () => {
    const unsubscribeSpy = vi.fn().mockResolvedValue(true);
    const mockSub = {
      endpoint: 'https://push.example/to-remove',
      unsubscribe: unsubscribeSpy,
    } as unknown as PushSubscription;

    setupPushBrowser({
      permission: 'granted',
      existingSubscription: mockSub,
    });

    const result = await unsubscribeBrowserPush();

    expect(result).toMatchObject({
      ok: true,
      status: 'unsubscribed',
      endpoint: 'https://push.example/to-remove',
    });
    expect(mockFrom).toHaveBeenCalledWith('push_subscriptions');
    expect(mockDelete).toHaveBeenCalledOnce();
    expect(mockDeleteEq).toHaveBeenCalledWith('endpoint', 'https://push.example/to-remove');
    expect(unsubscribeSpy).toHaveBeenCalledOnce();
  });

  it('returns not-subscribed when no active subscription exists during unsubscribe', async () => {
    setupPushBrowser({ permission: 'granted', existingSubscription: null });
    const result = await unsubscribeBrowserPush();
    expect(result).toMatchObject({
      ok: true,
      status: 'not-subscribed',
    });
    expect(mockFrom).not.toHaveBeenCalled();
  });

  it('dynamically resolves VAPID key via GET send-web-push, caches it, and auto-subscribes', async () => {
    vi.stubEnv('VITE_VAPID_PUBLIC_KEY', '');
    vi.stubEnv('VITE_SUPABASE_URL', 'https://demo-project.supabase.co/');

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({ publicKey: VALID_VAPID_KEY }),
    });
    vi.stubGlobal('fetch', fetchMock);

    expect(isWebPushConfigured()).toBe(false);

    const firstKey = await resolveVapidPublicKey();
    const secondKey = await resolveVapidPublicKey();

    expect(firstKey).toBe(VALID_VAPID_KEY);
    expect(secondKey).toBe(VALID_VAPID_KEY);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://demo-project.supabase.co/functions/v1/send-web-push',
      expect.objectContaining({
        method: 'GET',
        signal: expect.any(AbortSignal),
      })
    );
    expect(isWebPushConfigured()).toBe(true);

    const mockSub = {
      endpoint: 'https://fcm.googleapis.com/fcm/send/dynamic-sub',
      toJSON: () => ({
        endpoint: 'https://fcm.googleapis.com/fcm/send/dynamic-sub',
        keys: { p256dh: 'p256dh-dyn', auth: 'auth-dyn' },
      }),
    } as unknown as PushSubscription;

    setupPushBrowser({
      permission: 'granted',
      existingSubscription: null,
      newSubscription: mockSub,
    });

    const subResult = await subscribeBrowserPush('user-999');
    expect(subResult).toMatchObject({
      ok: true,
      status: 'subscribed',
      endpoint: 'https://fcm.googleapis.com/fcm/send/dynamic-sub',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mockUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: 'user-999',
        endpoint: 'https://fcm.googleapis.com/fcm/send/dynamic-sub',
      }),
      { onConflict: 'endpoint' }
    );
  });

  it('returns null from resolveVapidPublicKey safely when fallback fetch fails', async () => {
    vi.stubEnv('VITE_VAPID_PUBLIC_KEY', '');
    vi.stubEnv('VITE_SUPABASE_URL', 'https://demo-project.supabase.co');

    const fetchMock = vi.fn().mockRejectedValue(new Error('Network down'));
    vi.stubGlobal('fetch', fetchMock);

    await expect(resolveVapidPublicKey()).resolves.toBeNull();
    expect(isWebPushConfigured()).toBe(false);
  });

  it('sends test push notification via send-web-push and maps errors cleanly', async () => {
    mockFunctionsInvoke.mockResolvedValueOnce({
      data: { ok: true, sent: 1, message: 'Test push delivered.' },
      error: null,
    });

    const okResult = await sendTestPushNotification();
    expect(okResult).toEqual({
      ok: true,
      message: 'Test push delivered.',
    });
    expect(mockFunctionsInvoke).toHaveBeenCalledWith('send-web-push', {
      method: 'POST',
      body: { mode: 'test' },
    });

    mockFunctionsInvoke.mockResolvedValueOnce({
      data: null,
      error: { message: 'Edge Function returned a non-2xx status code: 401 Unauthorized' },
    });
    await expect(sendTestPushNotification()).resolves.toEqual({
      ok: false,
      message: 'Please sign in again before sending a test alert.',
    });

    mockFunctionsInvoke.mockResolvedValueOnce({
      data: { sent: 0 },
      error: null,
    });
    await expect(sendTestPushNotification()).resolves.toEqual({
      ok: false,
      message: 'No active push subscription found for your account.',
    });

    mockFunctionsInvoke.mockRejectedValueOnce(new Error('Failed to fetch'));
    await expect(sendTestPushNotification()).resolves.toEqual({
      ok: false,
      message:
        'Could not reach the push notification service. Check your connection and try again.',
    });
  });

  it('still unsubscribes browser subscription and returns error when backend delete fails', async () => {
    mockDeleteEq.mockResolvedValueOnce({ error: { message: 'Backend delete failed' } });
    const unsubscribeSpy = vi.fn().mockResolvedValue(true);
    const mockSub = {
      endpoint: 'https://push.example/backend-error',
      unsubscribe: unsubscribeSpy,
    } as unknown as PushSubscription;

    setupPushBrowser({
      permission: 'granted',
      existingSubscription: mockSub,
    });

    const result = await unsubscribeBrowserPush();
    expect(unsubscribeSpy).toHaveBeenCalledOnce();
    expect(result).toEqual({
      ok: false,
      status: 'error',
      message: 'Backend delete failed',
    });
  });

  it('updates and clears the app badge safely via syncAppBadge', async () => {
    const setAppBadge = vi.fn().mockResolvedValue(undefined);
    const clearAppBadge = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'setAppBadge', {
      configurable: true,
      value: setAppBadge,
    });
    Object.defineProperty(navigator, 'clearAppBadge', {
      configurable: true,
      value: clearAppBadge,
    });

    try {
      await syncAppBadge(4);
      expect(setAppBadge).toHaveBeenCalledWith(4);

      await syncAppBadge(0);
      expect(clearAppBadge).toHaveBeenCalledTimes(1);
    } finally {
      Reflect.deleteProperty(navigator, 'setAppBadge');
      Reflect.deleteProperty(navigator, 'clearAppBadge');
    }
  });

  it('invokes Notification.requestPermission synchronously before dynamic VAPID fetch resolves (iOS Safari activation guard)', async () => {
    vi.stubEnv('VITE_VAPID_PUBLIC_KEY', '');
    vi.stubEnv('VITE_SUPABASE_URL', 'https://demo-project.supabase.co');

    const callOrder: string[] = [];
    let resolveFetch!: (val: unknown) => void;
    const fetchMock = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          callOrder.push('fetchStarted');
          resolveFetch = resolve;
        })
    );
    vi.stubGlobal('fetch', fetchMock);

    const mockSub = {
      endpoint: 'https://web.push.apple.com/sub-ios-1',
      toJSON: () => ({
        endpoint: 'https://web.push.apple.com/sub-ios-1',
        keys: { p256dh: 'p256dh-ios', auth: 'auth-ios' },
      }),
    } as unknown as PushSubscription;

    setupPushBrowser({
      permission: 'default',
      existingSubscription: null,
      newSubscription: mockSub,
    });
    Notification.requestPermission = vi.fn().mockImplementation(async () => {
      callOrder.push('requestPermissionCalled');
      resolveFetch({
        ok: true,
        json: async () => ({ publicKey: VALID_VAPID_KEY }),
      });
      return 'granted';
    }) as unknown as typeof Notification.requestPermission;

    const result = await subscribeBrowserPush('user-ios');
    expect(result).toMatchObject({
      ok: true,
      status: 'subscribed',
      endpoint: 'https://web.push.apple.com/sub-ios-1',
    });
    expect(callOrder.indexOf('requestPermissionCalled')).toBeGreaterThan(-1);
    expect(callOrder).toEqual(['fetchStarted', 'requestPermissionCalled']);
  });
});
