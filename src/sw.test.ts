import { afterEach, describe, expect, it, vi } from 'vitest';
import { parsePushPayload, resolveNotificationUrl } from './sw';

describe('resolveNotificationUrl', () => {
  it('accepts valid relative same-origin paths', () => {
    expect(resolveNotificationUrl('/')).toBe('/');
    expect(resolveNotificationUrl('/notifications')).toBe('/notifications');
    expect(resolveNotificationUrl('/groups/123?tab=balances#summary')).toBe(
      '/groups/123?tab=balances#summary'
    );
    expect(resolveNotificationUrl('  /friends  ')).toBe('/friends');
  });

  it('rejects external URLs, protocol-relative URLs, backslashes, control chars, whitespace, schemes, and invalid values', () => {
    expect(resolveNotificationUrl('https://evil.com')).toBe('/notifications');
    expect(resolveNotificationUrl('http://evil.com/phish')).toBe('/notifications');
    expect(resolveNotificationUrl('//evil.com')).toBe('/notifications');
    expect(resolveNotificationUrl('//evil.com/path')).toBe('/notifications');
    expect(resolveNotificationUrl('/\\evil.com')).toBe('/notifications');
    expect(resolveNotificationUrl('/groups\\123')).toBe('/notifications');
    expect(resolveNotificationUrl('/groups\n123')).toBe('/notifications');
    expect(resolveNotificationUrl('/groups\x00123')).toBe('/notifications');
    expect(resolveNotificationUrl('/groups 123')).toBe('/notifications');
    expect(resolveNotificationUrl('/javascript:alert(1)')).toBe('/notifications');
    expect(resolveNotificationUrl('javascript:alert(1)')).toBe('/notifications');
    expect(resolveNotificationUrl('')).toBe('/notifications');
    expect(resolveNotificationUrl('   ')).toBe('/notifications');
    expect(resolveNotificationUrl(null)).toBe('/notifications');
    expect(resolveNotificationUrl(undefined)).toBe('/notifications');
    expect(resolveNotificationUrl(42)).toBe('/notifications');
    expect(resolveNotificationUrl({ url: '/friends' })).toBe('/notifications');
  });
});

describe('parsePushPayload', () => {
  it('parses valid JSON payload with title, body, url, optional tag, notificationId, and type', () => {
    const raw = JSON.stringify({
      title: 'New expense',
      body: 'Alex added Dinner ($24.00)',
      url: '/groups/trip-1',
      tag: 'expense-42',
      notificationId: 'notif-9',
      type: 'expense_created',
      unreadCount: 3,
    });

    expect(parsePushPayload(raw)).toEqual({
      title: 'New expense',
      body: 'Alex added Dinner ($24.00)',
      url: '/groups/trip-1',
      tag: 'expense-42',
      notificationId: 'notif-9',
      type: 'expense_created',
      unreadCount: 3,
    });
  });

  it('clamps overly long title, body, and tag strings', () => {
    const raw = JSON.stringify({
      title: 'T'.repeat(200),
      body: 'B'.repeat(450),
      url: '/activity',
      tag: 'G'.repeat(100),
    });
    const parsed = parsePushPayload(raw);
    expect(parsed.title).toHaveLength(120);
    expect(parsed.body).toHaveLength(300);
    expect(parsed.tag).toHaveLength(64);
  });

  it('returns fallback payload for empty, null, undefined, or malformed input', () => {
    const fallback = {
      title: 'Fall Split',
      body: 'You have a new update.',
      url: '/notifications',
    };

    expect(parsePushPayload(null)).toEqual(fallback);
    expect(parsePushPayload(undefined)).toEqual(fallback);
    expect(parsePushPayload('')).toEqual(fallback);
    expect(parsePushPayload('   ')).toEqual(fallback);
    expect(parsePushPayload('not-json')).toEqual(fallback);
    expect(parsePushPayload('[]')).toEqual(fallback);
    expect(parsePushPayload('null')).toEqual(fallback);
  });

  it('fills missing fields with defaults and sanitizes unsafe URLs', () => {
    const raw = JSON.stringify({
      title: 'Settlement received',
      body: '',
      url: 'https://evil.com/steal',
      tag: '   ',
    });

    expect(parsePushPayload(raw)).toEqual({
      title: 'Settlement received',
      body: 'You have a new update.',
      url: '/notifications',
    });
  });
});

describe('service worker push and notificationclick listeners', () => {
  const originalClients = Object.getOwnPropertyDescriptor(globalThis, 'clients');
  const originalRegistration = Object.getOwnPropertyDescriptor(globalThis, 'registration');
  const originalSkipWaiting = Object.getOwnPropertyDescriptor(globalThis, 'skipWaiting');

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();

    if (originalClients) {
      Object.defineProperty(globalThis, 'clients', originalClients);
    } else {
      Reflect.deleteProperty(globalThis, 'clients');
    }

    if (originalRegistration) {
      Object.defineProperty(globalThis, 'registration', originalRegistration);
    } else {
      Reflect.deleteProperty(globalThis, 'registration');
    }

    if (originalSkipWaiting) {
      Object.defineProperty(globalThis, 'skipWaiting', originalSkipWaiting);
    } else {
      Reflect.deleteProperty(globalThis, 'skipWaiting');
    }
  });

  async function loadSwWithMocks(options?: {
    matchedClients?: Array<{
      url: string;
      visibilityState?: DocumentVisibilityState;
      focused?: boolean;
      focus: ReturnType<typeof vi.fn>;
      navigate?: ReturnType<typeof vi.fn>;
      postMessage?: ReturnType<typeof vi.fn>;
    }>;
    setAppBadge?: ReturnType<typeof vi.fn>;
    clearAppBadge?: ReturnType<typeof vi.fn>;
    pushManagerSubscribe?: ReturnType<typeof vi.fn>;
  }) {
    vi.resetModules();

    const listeners = new Map<string, (event: unknown) => void>();
    const showNotification = vi.fn().mockResolvedValue(undefined);
    const setAppBadge = options?.setAppBadge ?? vi.fn().mockResolvedValue(undefined);
    const clearAppBadge = options?.clearAppBadge ?? vi.fn().mockResolvedValue(undefined);
    const matchAll = vi.fn().mockResolvedValue(options?.matchedClients ?? []);
    const openWindow = vi.fn().mockResolvedValue(null);
    const skipWaiting = vi.fn().mockResolvedValue(undefined);
    const cleanupOutdatedCaches = vi.fn();
    const precacheAndRoute = vi.fn();
    const createHandlerBoundToURL = vi.fn().mockReturnValue(vi.fn());
    const registerRoute = vi.fn();
    const clientsClaim = vi.fn();
    const capturedRoutes: Array<{ handler: unknown; options: { denylist?: RegExp[] } }> = [];

    vi.doMock('workbox-core', () => ({ clientsClaim }));
    vi.doMock('workbox-precaching', () => ({
      cleanupOutdatedCaches,
      precacheAndRoute,
      createHandlerBoundToURL,
    }));
    vi.doMock('workbox-routing', () => ({
      NavigationRoute: class MockNavigationRoute {
        handler: unknown;
        options: { denylist?: RegExp[] };
        constructor(handler: unknown, opts: { denylist?: RegExp[] }) {
          this.handler = handler;
          this.options = opts;
          capturedRoutes.push({ handler, options: opts });
        }
      },
      registerRoute,
    }));

    vi.spyOn(self, 'addEventListener').mockImplementation(((
      type: string,
      listener: EventListenerOrEventListenerObject
    ) => {
      if (typeof listener === 'function') {
        listeners.set(type, listener as (event: unknown) => void);
      }
    }) as typeof self.addEventListener);

    Object.defineProperty(globalThis, 'clients', {
      configurable: true,
      value: { matchAll, openWindow },
    });
    Object.defineProperty(globalThis, 'registration', {
      configurable: true,
      value: {
        showNotification,
        setAppBadge,
        clearAppBadge,
        ...(options?.pushManagerSubscribe
          ? { pushManager: { subscribe: options.pushManagerSubscribe } }
          : {}),
      },
    });
    Object.defineProperty(globalThis, 'skipWaiting', {
      configurable: true,
      value: skipWaiting,
    });

    await import('./sw');

    return {
      listeners,
      showNotification,
      setAppBadge,
      clearAppBadge,
      matchAll,
      openWindow,
      skipWaiting,
      cleanupOutdatedCaches,
      precacheAndRoute,
      createHandlerBoundToURL,
      registerRoute,
      clientsClaim,
      capturedRoutes,
    };
  }

  it('wires Workbox precaching, SPA navigation fallback, and push notifications', async () => {
    const swMocks = await loadSwWithMocks();

    expect(swMocks.cleanupOutdatedCaches).toHaveBeenCalledTimes(1);
    expect(swMocks.precacheAndRoute).toHaveBeenCalledWith([]);
    expect(swMocks.createHandlerBoundToURL).toHaveBeenCalledWith('/index.html');
    expect(swMocks.registerRoute).toHaveBeenCalledTimes(3);
    const imgMatcher = swMocks.registerRoute.mock.calls[1]?.[0] as
      ((ctx: { request: { destination: string }; url: URL }) => boolean) | undefined;
    if (imgMatcher) {
      expect(
        imgMatcher({
          request: { destination: 'image' },
          url: new URL('/icons/icon-192.png', self.location.origin),
        })
      ).toBe(true);
      expect(
        imgMatcher({
          request: { destination: 'image' },
          url: new URL('/rest/v1/profiles', self.location.origin),
        })
      ).toBe(false);
    }
    expect(swMocks.clientsClaim).toHaveBeenCalledTimes(1);
    const denylist = swMocks.capturedRoutes[0]?.options.denylist ?? [];
    expect(denylist.some((re) => re.test('/robots.txt'))).toBe(true);
    expect(denylist.some((re) => re.test('/sitemap.xml'))).toBe(true);
    expect(denylist.some((re) => re.test('/llms.txt'))).toBe(true);
    expect(denylist.some((re) => re.test('/manifest.webmanifest'))).toBe(true);

    const waitUntilPromises: Promise<unknown>[] = [];
    const installHandler = swMocks.listeners.get('install');
    expect(installHandler).toBeDefined();
    installHandler?.({
      waitUntil: (promise: Promise<unknown>) => waitUntilPromises.push(promise),
    });
    await Promise.all(waitUntilPromises);
    expect(swMocks.skipWaiting).toHaveBeenCalledTimes(1);

    waitUntilPromises.length = 0;
    const pushHandler = swMocks.listeners.get('push');
    expect(pushHandler).toBeDefined();
    pushHandler?.({
      data: {
        text: () =>
          JSON.stringify({
            title: 'Split Request',
            body: 'Sam requested $15.00',
            url: '/activity',
            tag: 'req-1',
          }),
      },
      waitUntil: (promise: Promise<unknown>) => waitUntilPromises.push(promise),
    });
    await Promise.all(waitUntilPromises);

    expect(swMocks.showNotification).toHaveBeenCalledWith('Split Request', {
      body: 'Sam requested $15.00',
      icon: '/icons/icon-192x192.png',
      badge: '/icons/icon-72x72.png',
      tag: 'req-1',
      data: { url: '/activity' },
    });
  });

  it('focuses and navigates an open same-origin window client on notificationclick', async () => {
    const sameOriginClient = {
      url: `${window.location.origin}/friends`,
      focus: vi.fn().mockResolvedValue(undefined),
      navigate: vi.fn().mockResolvedValue(undefined),
    };
    const swMocks = await loadSwWithMocks({
      matchedClients: [sameOriginClient],
    });

    const close = vi.fn();
    const waitUntilPromises: Promise<unknown>[] = [];
    const clickHandler = swMocks.listeners.get('notificationclick');
    expect(clickHandler).toBeDefined();

    clickHandler?.({
      notification: {
        data: { url: '/groups/abc' },
        close,
      },
      waitUntil: (promise: Promise<unknown>) => waitUntilPromises.push(promise),
    });

    await Promise.all(waitUntilPromises);

    expect(close).toHaveBeenCalledTimes(1);
    expect(sameOriginClient.focus).toHaveBeenCalledTimes(1);
    expect(sameOriginClient.navigate).toHaveBeenCalledWith('/groups/abc');
    expect(swMocks.openWindow).not.toHaveBeenCalled();
  });

  it('opens a new window with sanitized fallback URL when no same-origin client is open', async () => {
    const crossOriginClient = {
      url: 'https://other-origin.example/page',
      focus: vi.fn().mockResolvedValue(undefined),
      navigate: vi.fn().mockResolvedValue(undefined),
    };
    const swMocks = await loadSwWithMocks({
      matchedClients: [crossOriginClient],
    });

    const close = vi.fn();
    const waitUntilPromises: Promise<unknown>[] = [];
    const clickHandler = swMocks.listeners.get('notificationclick');

    clickHandler?.({
      notification: {
        data: { url: '//evil.com' },
        close,
      },
      waitUntil: (promise: Promise<unknown>) => waitUntilPromises.push(promise),
    });

    await Promise.all(waitUntilPromises);

    expect(close).toHaveBeenCalledTimes(1);
    expect(crossOriginClient.focus).not.toHaveBeenCalled();
    expect(swMocks.openWindow).toHaveBeenCalledWith('/notifications');
  });

  it('prefers postMessage PUSH_NAVIGATE over full navigate() reload when client supports postMessage', async () => {
    const postMessage = vi.fn();
    const navigate = vi.fn().mockResolvedValue(undefined);
    const sameOriginClient = {
      url: `${window.location.origin}/home`,
      focus: vi.fn().mockResolvedValue(undefined),
      navigate,
      postMessage,
    };
    const swMocks = await loadSwWithMocks({ matchedClients: [sameOriginClient] });

    const close = vi.fn();
    const waitUntilPromises: Promise<unknown>[] = [];
    const clickHandler = swMocks.listeners.get('notificationclick');
    clickHandler?.({
      notification: {
        data: { url: '/expenses/e1', notificationId: 'n-1', type: 'expense_created' },
        close,
      },
      waitUntil: (promise: Promise<unknown>) => waitUntilPromises.push(promise),
    });

    await Promise.all(waitUntilPromises);

    expect(sameOriginClient.focus).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith({
      type: 'PUSH_NAVIGATE',
      url: '/expenses/e1',
      notificationId: 'n-1',
      notificationType: 'expense_created',
    });
    expect(navigate).not.toHaveBeenCalled();
  });

  it('suppresses OS notification for regular pushes when client is focused+visible, but always shows test_push and posts PUSH_RECEIVED', async () => {
    const postMessage = vi.fn();
    const focusedClient = {
      url: `${window.location.origin}/activity`,
      visibilityState: 'visible' as DocumentVisibilityState,
      focused: true,
      focus: vi.fn().mockResolvedValue(undefined),
      postMessage,
    };
    const swMocks = await loadSwWithMocks({ matchedClients: [focusedClient] });
    const pushHandler = swMocks.listeners.get('push');

    const waitUntilPromises: Promise<unknown>[] = [];
    pushHandler?.({
      data: {
        text: () =>
          JSON.stringify({
            title: 'New Expense',
            body: 'Alex added Coffee',
            url: '/activity',
            notificationId: 'n-2',
            type: 'expense_created',
            unreadCount: 2,
          }),
      },
      waitUntil: (promise: Promise<unknown>) => waitUntilPromises.push(promise),
    });
    await Promise.all(waitUntilPromises);

    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'PUSH_RECEIVED',
        payload: expect.objectContaining({ notificationId: 'n-2', type: 'expense_created' }),
      })
    );
    expect(swMocks.showNotification).not.toHaveBeenCalled();
    expect(swMocks.setAppBadge).toHaveBeenCalledWith(2);

    // test_push is NEVER suppressed even when client is focused & visible
    waitUntilPromises.length = 0;
    pushHandler?.({
      data: {
        text: () =>
          JSON.stringify({
            title: 'Test Notification',
            body: 'Push is working',
            url: '/profile',
            type: 'test_push',
          }),
      },
      waitUntil: (promise: Promise<unknown>) => waitUntilPromises.push(promise),
    });
    await Promise.all(waitUntilPromises);

    expect(swMocks.showNotification).toHaveBeenCalledTimes(1);
    expect(swMocks.showNotification).toHaveBeenCalledWith(
      'Test Notification',
      expect.objectContaining({
        body: 'Push is working',
        data: expect.objectContaining({ url: '/profile', type: 'test_push' }),
      })
    );
  });

  it('handles pushsubscriptionchange events cleanly without registration sync listeners', async () => {
    const postMessage = vi.fn();
    const client = {
      url: `${window.location.origin}/`,
      focus: vi.fn().mockResolvedValue(undefined),
      postMessage,
    };
    const newSub = { toJSON: () => ({ endpoint: 'https://push.example/renewed' }) };
    const pushManagerSubscribe = vi.fn().mockResolvedValue(newSub);
    const swMocks = await loadSwWithMocks({
      matchedClients: [client],
      pushManagerSubscribe,
    });

    const waitUntilPromises: Promise<unknown>[] = [];
    const subChangeHandler = swMocks.listeners.get('pushsubscriptionchange');
    subChangeHandler?.({
      oldSubscription: {
        options: { applicationServerKey: new Uint8Array([1, 2, 3]) },
      },
      waitUntil: (promise: Promise<unknown>) => waitUntilPromises.push(promise),
    });
    await Promise.all(waitUntilPromises);

    expect(pushManagerSubscribe).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith({
      type: 'PUSH_SUBSCRIPTION_CHANGED',
      subscription: { endpoint: 'https://push.example/renewed' },
    });
    expect(swMocks.listeners.has('sync')).toBe(false);
  });
});
