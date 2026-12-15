import { CacheableResponsePlugin } from 'workbox-cacheable-response';
import { clientsClaim } from 'workbox-core';
import { ExpirationPlugin } from 'workbox-expiration';
import {
  cleanupOutdatedCaches,
  createHandlerBoundToURL,
  precacheAndRoute,
} from 'workbox-precaching';
import type { PrecacheEntry } from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { CacheFirst, StaleWhileRevalidate } from 'workbox-strategies';

export interface PushNotificationPayload {
  title: string;
  body: string;
  url: string;
  tag?: string;
  notificationId?: string;
  type?: string;
  unreadCount?: number;
}

interface SwExtendableEvent extends Event {
  waitUntil(promise: Promise<unknown>): void;
}

interface SwPushMessageData {
  text(): string;
}

interface SwPushEvent extends SwExtendableEvent {
  readonly data: SwPushMessageData | null;
}

interface SwPushSubscriptionChangeEvent extends SwExtendableEvent {
  readonly oldSubscription?: PushSubscription | null;
  readonly newSubscription?: PushSubscription | null;
}

interface SwNotification {
  readonly data: unknown;
  close(): void;
}

interface SwNotificationEvent extends SwExtendableEvent {
  readonly notification: SwNotification;
}

interface SwNotificationOptions {
  body?: string;
  icon?: string;
  badge?: string;
  tag?: string;
  renotify?: boolean;
  data?: Record<string, unknown>;
}

interface SwWindowClient {
  readonly url: string;
  readonly visibilityState?: DocumentVisibilityState;
  readonly focused?: boolean;
  focus(): Promise<SwWindowClient | void>;
  navigate?(url: string): Promise<SwWindowClient | null>;
  postMessage?(message: unknown): void;
}

interface SwClients {
  matchAll(options?: {
    type?: 'window' | 'worker' | 'sharedworker' | 'all';
    includeUncontrolled?: boolean;
  }): Promise<SwWindowClient[]>;
  openWindow(url: string): Promise<SwWindowClient | null>;
}

interface SwRegistration {
  showNotification(title: string, options?: SwNotificationOptions): Promise<void>;
  setAppBadge?(contents?: number): Promise<void>;
  clearAppBadge?(): Promise<void>;
  pushManager?: {
    subscribe(options: PushSubscriptionOptionsInit): Promise<PushSubscription>;
  };
}

interface SwGlobal {
  __WB_MANIFEST?: Array<PrecacheEntry | string>;
  readonly clients: SwClients;
  readonly location: { readonly origin: string };
  readonly registration: SwRegistration;
  skipWaiting(): Promise<void>;
  addEventListener(type: 'install', listener: (event: SwExtendableEvent) => void): void;
  addEventListener(type: 'push', listener: (event: SwPushEvent) => void): void;
  addEventListener(type: 'notificationclick', listener: (event: SwNotificationEvent) => void): void;
  addEventListener(
    type: 'pushsubscriptionchange',
    listener: (event: SwPushSubscriptionChangeEvent) => void
  ): void;
}

declare const self: SwGlobal;

const DEFAULT_TITLE = 'Fall Split';
const DEFAULT_BODY = 'You have a new update.';
const DEFAULT_URL = '/notifications';
const NOTIFICATION_ICON = '/icons/icon-192x192.png';
const NOTIFICATION_BADGE = '/icons/icon-72x72.png';
const MAX_TITLE_LEN = 120;
const MAX_BODY_LEN = 300;
const MAX_TAG_LEN = 64;

function nonEmptyString(value: unknown, fallback: string, maxLength?: number): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (trimmed.length === 0) return fallback;
  return maxLength ? trimmed.slice(0, maxLength) : trimmed;
}

/**
 * Validates that a notification target URL is a relative same-origin path.
 * Rejects external origins, protocol-relative URLs, backslashes, control chars,
 * embedded whitespace, scheme patterns, and invalid values.
 */
export function resolveNotificationUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string') {
    return DEFAULT_URL;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
    return DEFAULT_URL;
  }
  if (trimmed.includes('\\')) {
    return DEFAULT_URL;
  }
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 32 || code === 127) {
      return DEFAULT_URL;
    }
  }
  if (/\s/.test(trimmed)) {
    return DEFAULT_URL;
  }
  if (/^\/[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return DEFAULT_URL;
  }
  return trimmed;
}

/** Parses a raw Web Push payload string into normalized, bounded notification fields. */
export function parsePushPayload(rawText: string | null | undefined): PushNotificationPayload {
  const fallback: PushNotificationPayload = {
    title: DEFAULT_TITLE,
    body: DEFAULT_BODY,
    url: DEFAULT_URL,
  };

  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    return fallback;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return fallback;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return fallback;
  }

  const record = parsed as Record<string, unknown>;
  const payload: PushNotificationPayload = {
    title: nonEmptyString(record.title, DEFAULT_TITLE, MAX_TITLE_LEN),
    body: nonEmptyString(record.body, DEFAULT_BODY, MAX_BODY_LEN),
    url: resolveNotificationUrl(record.url),
  };

  if (typeof record.tag === 'string' && record.tag.trim().length > 0) {
    payload.tag = record.tag.trim().slice(0, MAX_TAG_LEN);
  }
  if (typeof record.notificationId === 'string' && record.notificationId.trim().length > 0) {
    payload.notificationId = record.notificationId.trim().slice(0, MAX_TAG_LEN);
  }
  if (typeof record.type === 'string' && record.type.trim().length > 0) {
    payload.type = record.type.trim().slice(0, MAX_TAG_LEN);
  }
  if (
    typeof record.unreadCount === 'number' &&
    Number.isInteger(record.unreadCount) &&
    record.unreadCount >= 0
  ) {
    payload.unreadCount = record.unreadCount;
  }

  return payload;
}

function readPushEventText(event: SwPushEvent): string | null {
  try {
    return event.data?.text() ?? null;
  } catch {
    return null;
  }
}

function extractNotificationMeta(data: unknown): {
  url: string;
  notificationId?: string;
  notificationType?: string;
} {
  if (!data || typeof data !== 'object') {
    return { url: DEFAULT_URL };
  }
  const record = data as Record<string, unknown>;
  const url = resolveNotificationUrl(record.url);
  const notificationId =
    typeof record.notificationId === 'string' && record.notificationId.trim().length > 0
      ? record.notificationId.trim()
      : undefined;
  const notificationType =
    typeof record.type === 'string' && record.type.trim().length > 0
      ? record.type.trim()
      : undefined;
  return { url, notificationId, notificationType };
}

function isSameOriginClient(clientUrl: string, origin: string): boolean {
  try {
    return new URL(clientUrl).origin === origin;
  } catch {
    return false;
  }
}

async function getSameOriginWindowClients(): Promise<SwWindowClient[]> {
  const windowClients = await self.clients.matchAll({
    type: 'window',
    includeUncontrolled: true,
  });
  return windowClients.filter((client) => isSameOriginClient(client.url, self.location.origin));
}

async function updateBadgeFromPush(payload: PushNotificationPayload): Promise<void> {
  try {
    if (typeof payload.unreadCount === 'number') {
      if (payload.unreadCount > 0 && typeof self.registration?.setAppBadge === 'function') {
        await self.registration.setAppBadge(payload.unreadCount);
      } else if (
        payload.unreadCount === 0 &&
        typeof self.registration?.clearAppBadge === 'function'
      ) {
        await self.registration.clearAppBadge();
      }
      return;
    }

    if (payload.type !== 'test_push' && typeof self.registration?.setAppBadge === 'function') {
      await self.registration.setAppBadge();
    }
  } catch {
    // Badge API is best-effort progressive enhancement
  }
}

async function handlePushEvent(payload: PushNotificationPayload): Promise<void> {
  const sameOriginClients = await getSameOriginWindowClients();
  for (const client of sameOriginClients) {
    if (typeof client.postMessage === 'function') {
      client.postMessage({ type: 'PUSH_RECEIVED', payload });
    }
  }

  await updateBadgeFromPush(payload);

  const hasFocusedVisibleClient = sameOriginClients.some(
    (client) => client.visibilityState === 'visible' && client.focused === true
  );
  if (hasFocusedVisibleClient && payload.type !== 'test_push') {
    return;
  }

  const data: Record<string, unknown> = {
    url: payload.url,
    ...(payload.notificationId ? { notificationId: payload.notificationId } : {}),
    ...(payload.type ? { type: payload.type } : {}),
  };

  const options: SwNotificationOptions = {
    body: payload.body,
    icon: NOTIFICATION_ICON,
    badge: NOTIFICATION_BADGE,
    data,
    ...(payload.tag ? { tag: payload.tag } : {}),
    ...(payload.tag && payload.type === 'test_push' ? { renotify: true } : {}),
  };

  await self.registration.showNotification(payload.title, options);
}

async function focusOrOpenWindow(
  targetUrl: string,
  notificationId?: string,
  notificationType?: string
): Promise<void> {
  const sameOriginClients = await getSameOriginWindowClients();
  const existingClient = sameOriginClients[0];

  if (existingClient) {
    const focusedResult = await existingClient.focus();
    const targetClient = focusedResult ?? existingClient;
    const messagePayload = {
      type: 'PUSH_NAVIGATE',
      url: targetUrl,
      ...(notificationId ? { notificationId } : {}),
      ...(notificationType ? { notificationType } : {}),
    };
    if (typeof targetClient.postMessage === 'function') {
      targetClient.postMessage(messagePayload);
      return;
    }
    if (typeof existingClient.postMessage === 'function') {
      existingClient.postMessage(messagePayload);
      return;
    }
    if (typeof existingClient.navigate === 'function') {
      await existingClient.navigate(targetUrl);
    }
    return;
  }

  await self.clients.openWindow(targetUrl);
}

async function handlePushSubscriptionChange(event: SwPushSubscriptionChangeEvent): Promise<void> {
  let subscription: PushSubscription | null = event.newSubscription ?? null;
  if (
    !subscription &&
    event.oldSubscription?.options?.applicationServerKey &&
    typeof self.registration?.pushManager?.subscribe === 'function'
  ) {
    try {
      subscription = await self.registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: event.oldSubscription.options.applicationServerKey,
      });
    } catch {
      subscription = null;
    }
  }

  const sameOriginClients = await getSameOriginWindowClients();
  const serialized =
    subscription && typeof subscription.toJSON === 'function' ? subscription.toJSON() : null;
  for (const client of sameOriginClients) {
    if (typeof client.postMessage === 'function') {
      client.postMessage({
        type: 'PUSH_SUBSCRIPTION_CHANGED',
        subscription: serialized,
      });
    }
  }
}

if (typeof self !== 'undefined' && 'addEventListener' in self && 'clients' in self) {
  cleanupOutdatedCaches();
  precacheAndRoute(self.__WB_MANIFEST ?? []);

  registerRoute(
    new NavigationRoute(createHandlerBoundToURL('/index.html'), {
      denylist: [
        /^\/api/,
        /^\/rest/,
        /^\/robots\.txt$/,
        /^\/sitemap\.xml$/,
        /^\/llms\.txt$/,
        /^\/manifest\.webmanifest$/,
        /^\/\.well-known\//,
      ],
    })
  );

  registerRoute(
    ({ request, url }) =>
      request.destination === 'image' &&
      url.origin === self.location.origin &&
      !url.pathname.startsWith('/rest/') &&
      !url.pathname.startsWith('/auth/') &&
      !url.pathname.startsWith('/functions/'),
    new CacheFirst({
      cacheName: 'fall-split-images-v1',
      plugins: [
        new CacheableResponsePlugin({ statuses: [0, 200] }),
        new ExpirationPlugin({ maxEntries: 60, maxAgeSeconds: 30 * 24 * 60 * 60 }),
      ],
    })
  );

  registerRoute(
    ({ request, url }) =>
      (request.destination === 'style' ||
        request.destination === 'script' ||
        request.destination === 'font') &&
      url.origin === self.location.origin,
    new StaleWhileRevalidate({
      cacheName: 'fall-split-assets-v1',
      plugins: [
        new CacheableResponsePlugin({ statuses: [0, 200] }),
        new ExpirationPlugin({ maxEntries: 60, maxAgeSeconds: 14 * 24 * 60 * 60 }),
      ],
    })
  );

  self.addEventListener('install', (event) => {
    event.waitUntil(self.skipWaiting());
  });

  clientsClaim();

  self.addEventListener('push', (event) => {
    const payload = parsePushPayload(readPushEventText(event));
    event.waitUntil(handlePushEvent(payload));
  });

  self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    const { url, notificationId, notificationType } = extractNotificationMeta(
      event.notification.data
    );
    event.waitUntil(focusOrOpenWindow(url, notificationId, notificationType));
  });

  self.addEventListener('pushsubscriptionchange', (event) => {
    event.waitUntil(handlePushSubscriptionChange(event));
  });
}
