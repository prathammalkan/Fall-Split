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

  it('rejects external URLs, protocol-relative URLs, and invalid values', () => {
    expect(resolveNotificationUrl('https://evil.com')).toBe('/notifications');
    expect(resolveNotificationUrl('http://evil.com/phish')).toBe('/notifications');
    expect(resolveNotificationUrl('//evil.com')).toBe('/notifications');
    expect(resolveNotificationUrl('//evil.com/path')).toBe('/notifications');
    expect(resolveNotificationUrl('/\\evil.com')).toBe('/notifications');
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
  it('parses valid JSON payload with title, body, url, and optional tag', () => {
    const raw = JSON.stringify({
      title: 'New expense',
      body: 'Alex added Dinner ($24.00)',
      url: '/groups/trip-1',
      tag: 'expense-42',
    });

    expect(parsePushPayload(raw)).toEqual({
      title: 'New expense',
      body: 'Alex added Dinner ($24.00)',
      url: '/groups/trip-1',
      tag: 'expense-42',
    });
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
      focus: ReturnType<typeof vi.fn>;
      navigate: ReturnType<typeof vi.fn>;
    }>;
  }) {
    vi.resetModules();

    const listeners = new Map<string, (event: unknown) => void>();
    const showNotification = vi.fn().mockResolvedValue(undefined);
    const matchAll = vi.fn().mockResolvedValue(options?.matchedClients ?? []);
    const openWindow = vi.fn().mockResolvedValue(null);
    const skipWaiting = vi.fn().mockResolvedValue(undefined);
    const cleanupOutdatedCaches = vi.fn();
    const precacheAndRoute = vi.fn();
    const createHandlerBoundToURL = vi.fn().mockReturnValue(vi.fn());
    const registerRoute = vi.fn();
    const clientsClaim = vi.fn();

    vi.doMock('workbox-core', () => ({ clientsClaim }));
    vi.doMock('workbox-precaching', () => ({
      cleanupOutdatedCaches,
      precacheAndRoute,
      createHandlerBoundToURL,
    }));
    vi.doMock('workbox-routing', () => ({
      NavigationRoute: class MockNavigationRoute {
        handler: unknown;
        options: unknown;
        constructor(handler: unknown, opts: unknown) {
          this.handler = handler;
          this.options = opts;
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
      value: { showNotification },
    });
    Object.defineProperty(globalThis, 'skipWaiting', {
      configurable: true,
      value: skipWaiting,
    });

    await import('./sw');

    return {
      listeners,
      showNotification,
      matchAll,
      openWindow,
      skipWaiting,
      cleanupOutdatedCaches,
      precacheAndRoute,
      createHandlerBoundToURL,
      registerRoute,
      clientsClaim,
    };
  }

  it('wires Workbox precaching, SPA navigation fallback, and push notifications', async () => {
    const swMocks = await loadSwWithMocks();

    expect(swMocks.cleanupOutdatedCaches).toHaveBeenCalledTimes(1);
    expect(swMocks.precacheAndRoute).toHaveBeenCalledWith([]);
    expect(swMocks.createHandlerBoundToURL).toHaveBeenCalledWith('/index.html');
    expect(swMocks.registerRoute).toHaveBeenCalledTimes(1);
    expect(swMocks.clientsClaim).toHaveBeenCalledTimes(1);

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
});
