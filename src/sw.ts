import { clientsClaim } from 'workbox-core';
import {
  cleanupOutdatedCaches,
  createHandlerBoundToURL,
  precacheAndRoute,
} from 'workbox-precaching';
import type { PrecacheEntry } from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';

export interface PushNotificationPayload {
  title: string;
  body: string;
  url: string;
  tag?: string;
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
  data?: Record<string, unknown>;
}

interface SwWindowClient {
  readonly url: string;
  focus(): Promise<SwWindowClient>;
  navigate?(url: string): Promise<SwWindowClient | null>;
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
}

declare const self: SwGlobal;

const DEFAULT_TITLE = 'Fall Split';
const DEFAULT_BODY = 'You have a new update.';
const DEFAULT_URL = '/notifications';
const NOTIFICATION_ICON = '/icons/icon-192x192.png';
const NOTIFICATION_BADGE = '/icons/icon-72x72.png';

function nonEmptyString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback;
}

/**
 * Validates that a notification target URL is a relative same-origin path.
 * Rejects external origins, protocol-relative URLs, and invalid values.
 */
export function resolveNotificationUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string') {
    return DEFAULT_URL;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
    return DEFAULT_URL;
  }
  return trimmed;
}

/**
 * Parses a raw Web Push payload string into normalized notification fields.
 */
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
    title: nonEmptyString(record.title, DEFAULT_TITLE),
    body: nonEmptyString(record.body, DEFAULT_BODY),
    url: resolveNotificationUrl(record.url),
  };

  if (typeof record.tag === 'string' && record.tag.trim().length > 0) {
    payload.tag = record.tag.trim();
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

function extractNotificationUrl(data: unknown): string {
  const rawUrl = data && typeof data === 'object' ? (data as { url?: unknown }).url : undefined;
  return resolveNotificationUrl(rawUrl);
}

function isSameOriginClient(clientUrl: string, origin: string): boolean {
  try {
    return new URL(clientUrl).origin === origin;
  } catch {
    return false;
  }
}

async function focusOrOpenWindow(targetUrl: string): Promise<void> {
  const windowClients = await self.clients.matchAll({
    type: 'window',
    includeUncontrolled: true,
  });
  const existingClient = windowClients.find((client) =>
    isSameOriginClient(client.url, self.location.origin)
  );

  if (existingClient) {
    await existingClient.focus();
    if (typeof existingClient.navigate === 'function') {
      await existingClient.navigate(targetUrl);
    }
    return;
  }

  await self.clients.openWindow(targetUrl);
}

if (typeof self !== 'undefined' && 'addEventListener' in self && 'clients' in self) {
  cleanupOutdatedCaches();
  precacheAndRoute(self.__WB_MANIFEST ?? []);

  registerRoute(
    new NavigationRoute(createHandlerBoundToURL('/index.html'), {
      denylist: [/^\/api/, /^\/rest/],
    })
  );

  self.addEventListener('install', (event) => {
    event.waitUntil(self.skipWaiting());
  });

  clientsClaim();

  self.addEventListener('push', (event) => {
    const payload = parsePushPayload(readPushEventText(event));
    const options: SwNotificationOptions = {
      body: payload.body,
      icon: NOTIFICATION_ICON,
      badge: NOTIFICATION_BADGE,
      data: { url: payload.url },
      ...(payload.tag ? { tag: payload.tag } : {}),
    };

    event.waitUntil(self.registration.showNotification(payload.title, options));
  });

  self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    const targetUrl = extractNotificationUrl(event.notification.data);
    event.waitUntil(focusOrOpenWindow(targetUrl));
  });
}
