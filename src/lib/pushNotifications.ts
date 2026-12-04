/**
 * On-device Web Push subscription management.
 * Handles feature detection, VAPID key decoding, Notification permissions,
 * and syncing browser push subscriptions to public.push_subscriptions via `db`.
 */

import { db, supabase } from './supabase';

export type PushPermissionState = NotificationPermission | 'unsupported';

export type PushActionStatus =
  | 'subscribed'
  | 'unsubscribed'
  | 'unsupported'
  | 'denied'
  | 'unconfigured'
  | 'unauthenticated'
  | 'not-subscribed'
  | 'error';

export interface PushActionResult {
  ok: boolean;
  status: PushActionStatus;
  message: string;
  endpoint?: string;
}

export interface SubscribePushOptions {
  userId?: string;
  vapidPublicKey?: string;
}

const PLACEHOLDER_VAPID_KEYS = new Set(['your-vapid-public-key', 'changeme', 'placeholder']);
const BASE64URL_RE = /^[A-Za-z0-9_-]+=*$/;

function getConfiguredVapidKey(override?: string): string {
  const raw =
    override ??
    ((import.meta.env as Record<string, unknown> | undefined)?.['VITE_VAPID_PUBLIC_KEY'] as
      string | undefined) ??
    '';
  return typeof raw === 'string' ? raw.trim() : '';
}

/**
 * Convert a base64url-encoded VAPID public key string into a Uint8Array backed by ArrayBuffer.
 */
export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const trimmed = base64String.trim();
  if (!trimmed || !BASE64URL_RE.test(trimmed)) {
    throw new Error('Invalid base64url VAPID public key');
  }

  const unpadded = trimmed.replace(/=+$/, '');
  const padding = '='.repeat((4 - (unpadded.length % 4)) % 4);
  const base64 = (unpadded + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);

  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i++) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function arrayBufferToBase64Url(buffer: ArrayBuffer | null | undefined): string {
  if (!buffer) return '';
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Check whether the current browser supports Web Push notifications.
 */
export function isPushSupported(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return false;
  }
  return 'Notification' in window && 'serviceWorker' in navigator && 'PushManager' in window;
}

/**
 * Return the current Notification permission state, or 'unsupported' if unavailable.
 */
export function getNotificationPermissionState(): PushPermissionState {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return 'unsupported';
  }
  return Notification.permission;
}

/**
 * Check whether a non-placeholder, valid base64url VAPID public key is configured.
 */
export function isWebPushConfigured(vapidPublicKey?: string): boolean {
  const key = getConfiguredVapidKey(vapidPublicKey);
  if (!key || PLACEHOLDER_VAPID_KEYS.has(key.toLowerCase())) {
    return false;
  }
  try {
    const decoded = urlBase64ToUint8Array(key);
    return decoded.byteLength > 0;
  } catch {
    return false;
  }
}

async function resolveAuthenticatedUserId(explicitUserId?: string): Promise<string | null> {
  if (explicitUserId && explicitUserId.trim() !== '') {
    return explicitUserId.trim();
  }
  const authClient = db?.auth ?? supabase?.auth;
  if (!authClient || typeof authClient.getUser !== 'function') {
    return null;
  }
  const { data, error } = await authClient.getUser();
  if (error || !data?.user?.id) {
    return null;
  }
  return data.user.id;
}

function extractSubscriptionKeys(subscription: PushSubscription): {
  p256dh: string;
  auth: string;
} {
  const json = typeof subscription.toJSON === 'function' ? subscription.toJSON() : undefined;
  const p256dh =
    json?.keys?.p256dh ??
    (typeof subscription.getKey === 'function'
      ? arrayBufferToBase64Url(subscription.getKey('p256dh'))
      : '');
  const auth =
    json?.keys?.auth ??
    (typeof subscription.getKey === 'function'
      ? arrayBufferToBase64Url(subscription.getKey('auth'))
      : '');
  return { p256dh, auth };
}

/**
 * Request notification permission if needed, subscribe via PushManager,
 * and persist the subscription in public.push_subscriptions.
 * Never throws; always returns a structured status object.
 */
export async function subscribeBrowserPush(
  options?: string | SubscribePushOptions
): Promise<PushActionResult> {
  try {
    const normalizedOptions: SubscribePushOptions =
      typeof options === 'string' ? { userId: options } : (options ?? {});

    if (!isPushSupported()) {
      return {
        ok: false,
        status: 'unsupported',
        message: 'Push notifications are not supported in this browser.',
      };
    }

    const vapidKey = getConfiguredVapidKey(normalizedOptions.vapidPublicKey);
    if (!isWebPushConfigured(vapidKey)) {
      return {
        ok: false,
        status: 'unconfigured',
        message: 'Web push notifications are not configured yet.',
      };
    }

    const currentPermission = getNotificationPermissionState();
    if (currentPermission === 'denied') {
      return {
        ok: false,
        status: 'denied',
        message: 'Notifications are blocked in your browser settings.',
      };
    }

    if (currentPermission !== 'granted') {
      const requested = await Notification.requestPermission();
      if (requested !== 'granted') {
        return {
          ok: false,
          status: 'denied',
          message:
            requested === 'denied'
              ? 'Notification permission was denied.'
              : 'Notification permission was dismissed.',
        };
      }
    }

    const userId = await resolveAuthenticatedUserId(normalizedOptions.userId);
    if (!userId) {
      return {
        ok: false,
        status: 'unauthenticated',
        message: 'Sign in to enable push notifications on this device.',
      };
    }

    const registration = await navigator.serviceWorker.ready;
    if (!registration?.pushManager) {
      return {
        ok: false,
        status: 'unsupported',
        message: 'Push manager is unavailable for the active service worker.',
      };
    }

    let subscription = await registration.pushManager.getSubscription();
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidKey),
      });
    }

    const endpoint = subscription?.endpoint ?? '';
    const { p256dh, auth } = extractSubscriptionKeys(subscription);
    if (!endpoint || !p256dh || !auth) {
      return {
        ok: false,
        status: 'error',
        message: 'Browser returned an incomplete push subscription.',
      };
    }

    if (!db || typeof db.from !== 'function') {
      return {
        ok: false,
        status: 'error',
        message: 'Database client is unavailable to save push subscription.',
      };
    }

    const { error: upsertError } = await db.from('push_subscriptions').upsert(
      {
        user_id: userId,
        endpoint,
        p256dh,
        auth,
        user_agent: typeof navigator !== 'undefined' ? navigator.userAgent : null,
        last_used_at: new Date().toISOString(),
      },
      { onConflict: 'endpoint' }
    );

    if (upsertError) {
      return {
        ok: false,
        status: 'error',
        message: upsertError.message || 'Failed to save push subscription.',
      };
    }

    return {
      ok: true,
      status: 'subscribed',
      message: 'Push notifications enabled on this device.',
      endpoint,
    };
  } catch (err) {
    return {
      ok: false,
      status: 'error',
      message: err instanceof Error ? err.message : 'Failed to enable push notifications.',
    };
  }
}

/**
 * Unsubscribe the active browser push subscription and remove it from public.push_subscriptions.
 * Never throws; always returns a structured status object.
 */
export async function unsubscribeBrowserPush(): Promise<PushActionResult> {
  try {
    if (!isPushSupported()) {
      return {
        ok: false,
        status: 'unsupported',
        message: 'Push notifications are not supported in this browser.',
      };
    }

    const registration = await navigator.serviceWorker.ready;
    if (!registration?.pushManager) {
      return {
        ok: false,
        status: 'unsupported',
        message: 'Push manager is unavailable for the active service worker.',
      };
    }

    const subscription = await registration.pushManager.getSubscription();
    if (!subscription) {
      return {
        ok: true,
        status: 'not-subscribed',
        message: 'No active push subscription found on this device.',
      };
    }

    const endpoint = subscription.endpoint;

    if (db && typeof db.from === 'function' && endpoint) {
      const { error: deleteError } = await db
        .from('push_subscriptions')
        .delete()
        .eq('endpoint', endpoint);

      if (deleteError) {
        return {
          ok: false,
          status: 'error',
          message: deleteError.message || 'Failed to remove push subscription.',
        };
      }
    }

    await subscription.unsubscribe();

    return {
      ok: true,
      status: 'unsubscribed',
      message: 'Push notifications disabled on this device.',
      endpoint,
    };
  } catch (err) {
    return {
      ok: false,
      status: 'error',
      message: err instanceof Error ? err.message : 'Failed to disable push notifications.',
    };
  }
}
