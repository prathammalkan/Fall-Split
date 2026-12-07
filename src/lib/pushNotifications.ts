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

let cachedVapidPublicKey: string | null = null;
let pendingVapidPromise: Promise<string | null> | null = null;

function getEnvString(key: string): string {
  const raw = (import.meta.env as Record<string, unknown> | undefined)?.[key];
  return typeof raw === 'string' ? raw.trim() : '';
}

function isPlaceholderOrEmpty(key: string): boolean {
  return !key || PLACEHOLDER_VAPID_KEYS.has(key.toLowerCase());
}

function isValidVapidKey(key: string): boolean {
  const trimmed = key.trim();
  if (isPlaceholderOrEmpty(trimmed)) {
    return false;
  }
  try {
    const decoded = urlBase64ToUint8Array(trimmed);
    return decoded.byteLength > 0;
  } catch {
    return false;
  }
}

/**
 * Clear the in-memory VAPID public key cache (primarily for unit tests).
 */
export function resetVapidKeyCache(): void {
  cachedVapidPublicKey = null;
  pendingVapidPromise = null;
}

/**
 * Resolve the VAPID public key from `VITE_VAPID_PUBLIC_KEY` or dynamically
 * from `GET ${VITE_SUPABASE_URL}/functions/v1/send-web-push`, caching a valid
 * resolved key in memory for the current runtime session.
 */
export async function resolveVapidPublicKey(): Promise<string | null> {
  const envKey = getEnvString('VITE_VAPID_PUBLIC_KEY');
  if (isValidVapidKey(envKey)) {
    return envKey;
  }
  if (!isPlaceholderOrEmpty(envKey)) {
    return null;
  }
  if (cachedVapidPublicKey !== null) {
    return cachedVapidPublicKey;
  }
  if (pendingVapidPromise !== null) {
    return pendingVapidPromise;
  }

  const supabaseUrl = getEnvString('VITE_SUPABASE_URL').replace(/\/+$/, '');
  if (!supabaseUrl || typeof fetch !== 'function') {
    return null;
  }

  const anonKey = getEnvString('VITE_SUPABASE_ANON_KEY');
  const endpoint = `${supabaseUrl}/functions/v1/send-web-push`;

  pendingVapidPromise = (async () => {
    try {
      const signal =
        typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(6000)
          : undefined;
      const response = await fetch(endpoint, {
        method: 'GET',
        ...(signal ? { signal } : {}),
        ...(anonKey
          ? {
              headers: {
                apikey: anonKey,
                Authorization: `Bearer ${anonKey}`,
              },
            }
          : {}),
      });
      if (!response?.ok) {
        return null;
      }
      const payload = (await response.json()) as { publicKey?: unknown } | null;
      const publicKey = typeof payload?.publicKey === 'string' ? payload.publicKey.trim() : '';
      if (!isValidVapidKey(publicKey)) {
        return null;
      }
      cachedVapidPublicKey = publicKey;
      return publicKey;
    } catch {
      return null;
    } finally {
      pendingVapidPromise = null;
    }
  })();

  return pendingVapidPromise;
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

function subscriptionKeyMatches(subscription: PushSubscription, vapidKey: string): boolean {
  const existingKeyBuffer = subscription.options?.applicationServerKey;
  if (!existingKeyBuffer) return true;
  try {
    const existingBase64Url = arrayBufferToBase64Url(existingKeyBuffer);
    const normalizedTarget = arrayBufferToBase64Url(urlBase64ToUint8Array(vapidKey).buffer);
    return !existingBase64Url || existingBase64Url === normalizedTarget;
  } catch {
    return true;
  }
}

async function persistPushSubscription(
  userId: string,
  subscription: PushSubscription
): Promise<{
  ok: boolean;
  message: string;
  endpoint?: string;
}> {
  const endpoint = subscription?.endpoint ?? '';
  const { p256dh, auth } = extractSubscriptionKeys(subscription);
  if (!endpoint || !p256dh || !auth) {
    return {
      ok: false,
      message: 'Browser returned an incomplete push subscription.',
    };
  }

  if (!db) {
    return {
      ok: false,
      message: 'Database client is unavailable to save push subscription.',
    };
  }

  const userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : null;
  let upsertError: { message?: string } | null;
  if (typeof db.rpc === 'function') {
    const res = await db.rpc('upsert_push_subscription', {
      p_endpoint: endpoint,
      p_p256dh: p256dh,
      p_auth: auth,
      p_user_agent: userAgent,
    });
    upsertError = res.error;
  } else if (typeof db.from === 'function') {
    const res = await db.from('push_subscriptions').upsert(
      {
        user_id: userId,
        endpoint,
        p256dh,
        auth,
        user_agent: userAgent,
        last_used_at: new Date().toISOString(),
      },
      { onConflict: 'endpoint' }
    );
    upsertError = res.error;
  } else {
    return {
      ok: false,
      message: 'Database client is unavailable to save push subscription.',
    };
  }

  if (upsertError) {
    return {
      ok: false,
      message: upsertError.message || 'Failed to save push subscription.',
    };
  }

  return {
    ok: true,
    message: 'Push notifications enabled on this device.',
    endpoint,
  };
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
 * Check whether a non-placeholder, valid base64url VAPID public key is configured
 * via environment variable, resolved runtime cache, or explicit override.
 */
export function isWebPushConfigured(vapidPublicKey?: string): boolean {
  if (vapidPublicKey !== undefined) {
    return isValidVapidKey(vapidPublicKey);
  }
  const envKey = getEnvString('VITE_VAPID_PUBLIC_KEY');
  if (isValidVapidKey(envKey)) {
    return true;
  }
  if (isPlaceholderOrEmpty(envKey) && cachedVapidPublicKey !== null) {
    return isValidVapidKey(cachedVapidPublicKey);
  }
  return false;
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

    if (normalizedOptions.vapidPublicKey !== undefined) {
      if (!isWebPushConfigured(normalizedOptions.vapidPublicKey.trim())) {
        return {
          ok: false,
          status: 'unconfigured',
          message: 'Web push notifications are not configured yet.',
        };
      }
    } else if (!isWebPushConfigured() && !getEnvString('VITE_SUPABASE_URL')) {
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

    // Start any dynamic VAPID resolution in parallel, then trigger requestPermission()
    // immediately before any `await` so iOS 16.4+ / Safari preserves the tap activation token.
    const vapidPromise =
      normalizedOptions.vapidPublicKey !== undefined
        ? Promise.resolve(normalizedOptions.vapidPublicKey.trim())
        : resolveVapidPublicKey();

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

    const vapidKey = (await vapidPromise) ?? '';
    if (!isWebPushConfigured(vapidKey)) {
      return {
        ok: false,
        status: 'unconfigured',
        message: 'Web push notifications are not configured yet.',
      };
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
    if (subscription && !subscriptionKeyMatches(subscription, vapidKey)) {
      await subscription.unsubscribe().catch(() => {});
      subscription = null;
    }
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidKey),
      });
    }

    const persisted = await persistPushSubscription(userId, subscription);
    if (!persisted.ok) {
      return {
        ok: false,
        status: 'error',
        message: persisted.message,
      };
    }

    return {
      ok: true,
      status: 'subscribed',
      message: persisted.message,
      endpoint: persisted.endpoint,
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
export async function unsubscribeBrowserPush(options?: {
  skipRemoteDelete?: boolean;
}): Promise<PushActionResult> {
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
    let backendError: string | null = null;

    if (!options?.skipRemoteDelete && db && endpoint) {
      if (typeof db.rpc === 'function') {
        const { error: deleteError } = await db.rpc('delete_push_subscription', {
          p_endpoint: endpoint,
        });
        if (deleteError) {
          backendError = deleteError.message || 'Failed to remove push subscription.';
        }
      } else if (typeof db.from === 'function') {
        const { error: deleteError } = await db
          .from('push_subscriptions')
          .delete()
          .eq('endpoint', endpoint);
        if (deleteError) {
          backendError = deleteError.message || 'Failed to remove push subscription.';
        }
      }
    }

    const unsubscribed = await subscription.unsubscribe();

    if (backendError) {
      return {
        ok: false,
        status: 'error',
        message: backendError,
      };
    }

    if (unsubscribed === false) {
      return {
        ok: false,
        status: 'error',
        message: 'Failed to unsubscribe from browser push notifications.',
      };
    }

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

function toFriendlyPushTestError(rawMessage: string): string {
  const lower = rawMessage.toLowerCase();
  if (
    lower.includes('401') ||
    lower.includes('unauthorized') ||
    lower.includes('jwt') ||
    lower.includes('unauthenticated') ||
    lower.includes('sign in')
  ) {
    return 'Please sign in again before sending a test alert.';
  }
  if (lower.includes('503') || lower.includes('not configured') || lower.includes('vapid')) {
    return 'Web push notifications are not configured on the server yet.';
  }
  if (
    lower.includes('404') ||
    lower.includes('no active') ||
    lower.includes('no push subscription') ||
    lower.includes('subscription')
  ) {
    return 'No active push subscription found on this device. Enable push first.';
  }
  if (
    lower.includes('failed to send a request') ||
    lower.includes('network') ||
    lower.includes('fetch') ||
    lower.includes('abort')
  ) {
    return 'Could not reach the push notification service. Check your connection and try again.';
  }
  return rawMessage.trim() || 'Could not send a test notification. Please try again.';
}

async function extractInvokeErrorMessage(error: unknown): Promise<string> {
  let message =
    error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
      ? error.message
      : '';

  const context =
    error && typeof error === 'object' && 'context' in error
      ? (error as { context?: unknown }).context
      : undefined;

  if (
    context &&
    typeof context === 'object' &&
    'json' in context &&
    typeof context.json === 'function'
  ) {
    try {
      const body = (await (context as { json: () => Promise<unknown> }).json()) as Record<
        string,
        unknown
      > | null;
      const bodyMsg =
        typeof body?.['error'] === 'string'
          ? body['error']
          : typeof body?.['message'] === 'string'
            ? body['message']
            : '';
      if (bodyMsg.trim()) {
        message = bodyMsg.trim();
      }
    } catch {
      // Ignore non-JSON error responses
    }
  }

  return toFriendlyPushTestError(message);
}

/**
 * Silently ensure an already-granted browser push subscription uses the current VAPID key
 * and is registered for the current signed-in user in `public.push_subscriptions`.
 * Safe no-op when permission is not granted or no browser subscription exists.
 */
export async function syncExistingPushSubscription(
  options?: string | SubscribePushOptions
): Promise<boolean> {
  try {
    if (!isPushSupported() || getNotificationPermissionState() !== 'granted') {
      return false;
    }

    const normalizedOptions: SubscribePushOptions =
      typeof options === 'string' ? { userId: options } : (options ?? {});
    const userId = await resolveAuthenticatedUserId(normalizedOptions.userId);
    if (!userId) {
      return false;
    }

    const registration = await navigator.serviceWorker.ready;
    let subscription = await registration?.pushManager?.getSubscription();
    if (!subscription) {
      return false;
    }

    const vapidKey =
      normalizedOptions.vapidPublicKey !== undefined
        ? normalizedOptions.vapidPublicKey.trim()
        : ((await resolveVapidPublicKey()) ?? '');
    if (isWebPushConfigured(vapidKey) && !subscriptionKeyMatches(subscription, vapidKey)) {
      await subscription.unsubscribe().catch(() => {});
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidKey),
      });
    }

    const persisted = await persistPushSubscription(userId, subscription);
    return persisted.ok;
  } catch {
    return false;
  }
}

/**
 * Trigger a test push notification for the signed-in user via the `send-web-push`
 * Supabase Edge Function. Never throws; always returns `{ ok, message }`.
 */
export async function sendTestPushNotification(): Promise<{ ok: boolean; message: string }> {
  try {
    const functionsClient = supabase?.functions ?? db?.functions;
    if (!functionsClient || typeof functionsClient.invoke !== 'function') {
      return {
        ok: false,
        message: 'Push notification service is unavailable right now.',
      };
    }

    const { data, error } = await functionsClient.invoke('send-web-push', {
      method: 'POST',
      body: { mode: 'test' },
    });

    if (error) {
      return {
        ok: false,
        message: await extractInvokeErrorMessage(error),
      };
    }

    if (data && typeof data === 'object') {
      const payload = data as Record<string, unknown>;
      if (payload['ok'] === false || typeof payload['error'] === 'string') {
        const errText =
          typeof payload['error'] === 'string'
            ? payload['error']
            : typeof payload['message'] === 'string'
              ? payload['message']
              : 'Test notification could not be delivered.';
        return {
          ok: false,
          message: toFriendlyPushTestError(errText),
        };
      }
      if (typeof payload['sent'] === 'number' && payload['sent'] === 0) {
        const noSubMsg =
          typeof payload['message'] === 'string' && payload['message'].trim()
            ? payload['message'].trim()
            : 'No active push subscription found for your account.';
        return { ok: false, message: noSubMsg };
      }
      if (typeof payload['message'] === 'string' && payload['message'].trim()) {
        return { ok: true, message: payload['message'].trim() };
      }
    }

    return {
      ok: true,
      message: 'Test alert sent! Check your device notifications.',
    };
  } catch (err) {
    const raw = err instanceof Error ? err.message : '';
    return {
      ok: false,
      message: toFriendlyPushTestError(raw),
    };
  }
}

/**
 * Synchronize the PWA app icon badge with the user's current unread count.
 * Never throws; acts as a safe no-op when the Badging API is unsupported.
 */
export async function syncAppBadge(unreadCount: number): Promise<void> {
  if (typeof navigator === 'undefined') return;
  const nav = navigator as Navigator & {
    setAppBadge?: (contents?: number) => Promise<void>;
    clearAppBadge?: () => Promise<void>;
  };

  try {
    if (Number.isFinite(unreadCount) && unreadCount > 0) {
      if (typeof nav.setAppBadge === 'function') {
        await nav.setAppBadge(Math.floor(unreadCount));
      }
    } else if (typeof nav.clearAppBadge === 'function') {
      await nav.clearAppBadge();
    }
  } catch {
    // Badging API is a progressive enhancement; ignore unsupported/permission errors
  }
}
