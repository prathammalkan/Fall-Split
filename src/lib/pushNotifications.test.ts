import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockUpsert = vi.fn();
const mockDeleteEq = vi.fn();
const mockDelete = vi.fn(() => ({ eq: mockDeleteEq }));
const mockFrom = vi.fn(() => ({
  upsert: mockUpsert,
  delete: mockDelete,
}));
const mockGetUser = vi.fn();

vi.mock('./supabase', () => ({
  db: {
    from: (...args: unknown[]) => mockFrom(...(args as [])),
  },
  supabase: {
    auth: {
      getUser: (...args: unknown[]) => mockGetUser(...(args as [])),
    },
  },
}));

import {
  getNotificationPermissionState,
  isPushSupported,
  isWebPushConfigured,
  subscribeBrowserPush,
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
    mockUpsert.mockResolvedValue({ error: null });
    mockDeleteEq.mockResolvedValue({ error: null });
    mockGetUser.mockResolvedValue({ data: { user: { id: 'user-123' } }, error: null });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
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
});
