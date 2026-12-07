import { serve } from 'https://deno.land/std@0.208.0/http/server.ts';
import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import {
  base64UrlEncode,
  computePushUrl,
  createVapidJwt,
  encryptWebPushPayload,
} from './crypto.ts';

/**
 * send-web-push Edge Function
 *
 * Delivers RFC 8291 (aes128gcm) + RFC 8292 (VAPID ES256) Web Push notifications.
 *
 * Endpoints:
 *   - GET:  Returns public VAPID availability (`{ configured, publicKey }`), zero private data.
 *   - POST: Authenticates via `X-Push-Webhook-Secret` (constant-time) OR user Bearer JWT.
 *           - `{ mode: 'test' }` (authenticated user): sends a test push strictly to caller's subscriptions.
 *           - `{ notificationId }` or `{ record }` (webhook secret): checks notification_preferences,
 *             encrypts payload, sends to all recipient push_subscriptions, and prunes 404/410 endpoints.
 *
 * Security: Uses SERVICE_ROLE_KEY server-side only; never exposed to clients.
 */

const BASE_SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
};

const DEFAULT_VAPID_SUBJECT = 'mailto:notifications@fallsplit.app';
const MAX_REQUEST_BODY_BYTES = 16384;
const PUSH_FETCH_TIMEOUT_MS = 5000;
const MAX_SUBSCRIPTIONS_PER_USER = 10;
const TEST_PUSH_COOLDOWN_MS = 5000;

const testPushLastSentAt = new Map<string, number>();

interface PushSubscriptionRow {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

interface NotificationRow {
  id: string;
  user_id: string;
  type: string;
  title: string;
  body: string;
  data: unknown;
}

interface NotificationPreferencesRow {
  push_enabled: boolean;
  expense_notifications: boolean;
  settlement_notifications: boolean;
  friend_notifications: boolean;
  reminder_enabled: boolean;
}

interface NativePushTokenRow {
  id: string;
  platform: 'android' | 'ios';
  token: string;
}

interface FcmServiceAccount {
  client_email: string;
  private_key: string;
  project_id: string;
}

function getFcmConfig(): FcmServiceAccount | null {
  const raw = Deno.env.get('FCM_SERVICE_ACCOUNT_JSON')?.trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<FcmServiceAccount>;
    if (
      typeof parsed.client_email === 'string' &&
      typeof parsed.private_key === 'string' &&
      typeof parsed.project_id === 'string' &&
      parsed.client_email &&
      parsed.private_key &&
      parsed.project_id
    ) {
      return {
        client_email: parsed.client_email,
        private_key: parsed.private_key,
        project_id: parsed.project_id,
      };
    }
  } catch {
    console.error('Invalid FCM_SERVICE_ACCOUNT_JSON secret');
  }
  return null;
}

async function getFcmAccessToken(sa: FcmServiceAccount): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  const headerB64 = base64UrlEncode(enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claimB64 = base64UrlEncode(
    enc.encode(
      JSON.stringify({
        iss: sa.client_email,
        scope: 'https://www.googleapis.com/auth/firebase.messaging',
        aud: 'https://oauth2.googleapis.com/token',
        iat: nowSec,
        exp: nowSec + 3600,
      })
    )
  );
  const signingInput = `${headerB64}.${claimB64}`;
  const pem = sa.private_key
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s+/g, '');
  const binaryKey = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8',
    binaryKey.buffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', cryptoKey, enc.encode(signingInput));
  const assertion = `${signingInput}.${base64UrlEncode(sig)}`;

  const tokenResp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
    signal: AbortSignal.timeout(PUSH_FETCH_TIMEOUT_MS),
  });
  const tokenJson = (await tokenResp.json()) as { access_token?: string };
  if (!tokenResp.ok || !tokenJson.access_token) {
    throw new Error(`Failed to obtain FCM access token (${tokenResp.status})`);
  }
  return tokenJson.access_token;
}

interface PushMessagePayload {
  title: string;
  body: string;
  url: string;
  tag: string;
  type?: string;
  notificationId?: string;
  unreadCount?: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const DEFAULT_ALLOWED_ORIGINS = [
  'https://fall-split.vercel.app',
  'https://app.fallsplit.internal',
  'capacitor://app.fallsplit.internal',
];
const LOCAL_DEV_ALLOWED_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:4173'];

/**
 * Validate Web Push subscription endpoint URLs to block SSRF into loopback,
 * private networks, link-local metadata endpoints, non-443 ports, and userinfo.
 */
function isSafePushEndpoint(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }

  if (url.protocol !== 'https:') return false;
  if (url.username !== '' || url.password !== '') return false;
  if (url.port !== '' && url.port !== '443') return false;

  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) return false;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return false;
  }

  // Reject IPv6 literals ([::1], [fe80:...], [fc..]/[fd..], [::ffff:...], etc.)
  if (host.startsWith('[') || host.includes(':')) {
    return false;
  }

  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    const c = Number(ipv4Match[3]);
    const d = Number(ipv4Match[4]);
    if (a > 255 || b > 255 || c > 255 || d > 255) return false;
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 192 && b === 0 && c === 0) ||
      (a === 192 && b === 0 && c === 2) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113) ||
      a >= 224
    ) {
      return false;
    }
  } else if (!host.includes('.')) {
    return false;
  }

  return true;
}

function resolveCorsHeaders(req: Request): Record<string, string> | null {
  const origin = req.headers.get('Origin');
  if (!origin) {
    // Allow server-to-server webhook/trigger invocations without an Origin header,
    // except CORS preflight requests which must present an allowed Origin.
    return req.method === 'OPTIONS' ? null : { ...BASE_SECURITY_HEADERS };
  }

  const configured = Deno.env.get('ALLOWED_ORIGINS') ?? '';
  const extraOrigins = configured
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  const isHostedDeployment = Boolean(Deno.env.get('DENO_DEPLOYMENT_ID'));
  const allowed = new Set([
    ...DEFAULT_ALLOWED_ORIGINS,
    ...(isHostedDeployment ? [] : LOCAL_DEV_ALLOWED_ORIGINS),
    ...extraOrigins,
  ]);
  if (!allowed.has(origin)) {
    return null;
  }

  return {
    ...BASE_SECURITY_HEADERS,
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers':
      'authorization, x-client-info, apikey, content-type, x-push-webhook-secret',
    Vary: 'Origin',
  };
}

function jsonResponse(
  body: Record<string, unknown>,
  status: number,
  headers: Record<string, string>
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, 'Content-Type': 'application/json' },
  });
}

function constantTimeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  const maxLen = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

function getVapidConfig(): {
  vapidPublic: string;
  vapidPrivateJwk: string;
  vapidSubject: string;
  configured: boolean;
} {
  const vapidPublic = Deno.env.get('VAPID_PUBLIC_KEY')?.trim() ?? '';
  const vapidPrivateJwk = Deno.env.get('VAPID_PRIVATE_JWK')?.trim() ?? '';
  const vapidSubject = Deno.env.get('VAPID_SUBJECT')?.trim() || DEFAULT_VAPID_SUBJECT;
  return {
    vapidPublic,
    vapidPrivateJwk,
    vapidSubject,
    configured: Boolean(vapidPublic && vapidPrivateJwk),
  };
}

function isNotificationAllowedByPreferences(
  prefs: NotificationPreferencesRow | null,
  type: string
): { allowed: boolean; reason?: string } {
  if (!prefs) {
    return { allowed: true };
  }
  if (!prefs.push_enabled) {
    return { allowed: false, reason: 'push_disabled' };
  }

  switch (type) {
    case 'expense_added':
    case 'expense_updated':
    case 'expense_deleted':
      return prefs.expense_notifications
        ? { allowed: true }
        : { allowed: false, reason: 'expense_notifications_disabled' };

    case 'settlement_proposed':
    case 'settlement_confirmed':
    case 'settlement_rejected':
      return prefs.settlement_notifications
        ? { allowed: true }
        : { allowed: false, reason: 'settlement_notifications_disabled' };

    case 'friend_request':
    case 'friend_accepted':
    case 'group_invitation':
    case 'group_member_added':
    case 'group_member_removed':
      return prefs.friend_notifications
        ? { allowed: true }
        : { allowed: false, reason: 'friend_notifications_disabled' };

    case 'debt_reminder':
    case 'balance_summary':
      return prefs.reminder_enabled
        ? { allowed: true }
        : { allowed: false, reason: 'reminder_disabled' };

    default:
      return { allowed: true };
  }
}

async function deliverToSubscriptions(params: {
  adminClient: SupabaseClient;
  userId: string;
  message: PushMessagePayload;
  vapidPublic: string;
  vapidPrivateJwk: JsonWebKey;
  vapidSubject: string;
}): Promise<{
  sent: number;
  failed: number;
  removed: number;
  total: number;
  nativePendingSetup: number;
}> {
  const { adminClient, userId, message, vapidPublic, vapidPrivateJwk, vapidSubject } = params;

  const [{ data: subscriptions, error: subError }, { data: nativeTokens, error: nativeError }] =
    await Promise.all([
      adminClient
        .from('push_subscriptions')
        .select('id, endpoint, p256dh, auth')
        .eq('user_id', userId)
        .order('last_used_at', { ascending: false, nullsFirst: false })
        .limit(MAX_SUBSCRIPTIONS_PER_USER),
      adminClient
        .from('native_push_tokens')
        .select('id, platform, token')
        .eq('user_id', userId)
        .order('last_used_at', { ascending: false, nullsFirst: false })
        .limit(MAX_SUBSCRIPTIONS_PER_USER),
    ]);

  if (subError) {
    throw new Error(`Failed to fetch push subscriptions: ${subError.message}`);
  }
  if (nativeError) {
    console.error('Failed to fetch native push tokens:', nativeError.message);
  }

  const rows = ((subscriptions ?? []) as PushSubscriptionRow[]).slice(0, MAX_SUBSCRIPTIONS_PER_USER);
  const nativeRows = ((nativeTokens ?? []) as NativePushTokenRow[]).slice(
    0,
    MAX_SUBSCRIPTIONS_PER_USER
  );

  const fcmConfig = nativeRows.length > 0 ? getFcmConfig() : null;
  const fcmNativeRows = fcmConfig ? nativeRows.filter((row) => row.platform === 'android') : [];
  const nativePendingSetup = fcmConfig ? 0 : nativeRows.length;

  if (rows.length === 0 && fcmNativeRows.length === 0) {
    return { sent: 0, failed: 0, removed: 0, total: 0, nativePendingSetup };
  }

  const payloadText = JSON.stringify(message);
  let sent = 0;
  let failed = 0;
  let removed = 0;

  let fcmAccessToken: string | null = null;
  if (fcmConfig && fcmNativeRows.length > 0) {
    try {
      fcmAccessToken = await getFcmAccessToken(fcmConfig);
    } catch (err) {
      console.error('FCM auth failed:', err instanceof Error ? err.message : String(err));
      failed += fcmNativeRows.length;
    }
  }

  await Promise.all([
    ...rows.map(async (sub) => {
      try {
        if (!isSafePushEndpoint(sub.endpoint)) {
          failed++;
          return;
        }
        const endpointUrl = new URL(sub.endpoint);

        const [jwt, encryptedBody] = await Promise.all([
          createVapidJwt({
            audience: endpointUrl.origin,
            subject: vapidSubject,
            privateJwk: vapidPrivateJwk,
          }),
          encryptWebPushPayload({
            payloadText,
            p256dhBase64Url: sub.p256dh,
            authBase64Url: sub.auth,
          }),
        ]);

        const pushResponse = await fetch(sub.endpoint, {
          method: 'POST',
          headers: {
            Authorization: `vapid t=${jwt}, k=${vapidPublic}`,
            'Content-Type': 'application/octet-stream',
            'Content-Encoding': 'aes128gcm',
            TTL: '86400',
            Urgency: 'high',
          },
          body: encryptedBody,
          redirect: 'error',
          signal: AbortSignal.timeout(PUSH_FETCH_TIMEOUT_MS),
        });
        await pushResponse.body?.cancel().catch(() => {});

        if (pushResponse.status === 404 || pushResponse.status === 410) {
          const { error: deleteError } = await adminClient
            .from('push_subscriptions')
            .delete()
            .eq('id', sub.id);
          if (deleteError) {
            console.error('Failed to prune expired push subscription', sub.id, deleteError.message);
          } else {
            removed++;
          }
          return;
        }

        if (pushResponse.ok) {
          sent++;
          await adminClient
            .from('push_subscriptions')
            .update({ last_used_at: new Date().toISOString() })
            .eq('id', sub.id);
        } else {
          failed++;
          console.error('Push service returned non-OK status', pushResponse.status, 'for sub', sub.id);
        }
      } catch (err) {
        failed++;
        console.error(
          'Push delivery error for subscription',
          sub.id,
          err instanceof Error ? err.message : String(err)
        );
      }
    }),
    ...fcmNativeRows.map(async (nativeRow) => {
      if (!fcmAccessToken || !fcmConfig) return;
      try {
        const fcmResp = await fetch(
          `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(fcmConfig.project_id)}/messages:send`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${fcmAccessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              message: {
                token: nativeRow.token,
                notification: {
                  title: message.title,
                  body: message.body,
                },
                data: {
                  url: message.url,
                  type: message.type ?? 'notification',
                  ...(message.notificationId ? { notificationId: message.notificationId } : {}),
                },
                android: {
                  priority: 'high',
                  notification: {
                    tag: message.tag,
                  },
                },
              },
            }),
            signal: AbortSignal.timeout(PUSH_FETCH_TIMEOUT_MS),
          }
        );
        const bodyText = await fcmResp.text().catch(() => '');
        if (fcmResp.ok) {
          sent++;
          await adminClient
            .from('native_push_tokens')
            .update({ last_used_at: new Date().toISOString() })
            .eq('id', nativeRow.id);
        } else if (
          fcmResp.status === 404 ||
          fcmResp.status === 410 ||
          bodyText.includes('UNREGISTERED')
        ) {
          const { error: delErr } = await adminClient
            .from('native_push_tokens')
            .delete()
            .eq('id', nativeRow.id);
          if (!delErr) removed++;
        } else {
          failed++;
          console.error('FCM delivery non-OK status:', fcmResp.status, bodyText);
        }
      } catch (err) {
        failed++;
        console.error(
          'FCM delivery error for native token',
          nativeRow.id,
          err instanceof Error ? err.message : String(err)
        );
      }
    }),
  ]);

  return {
    sent,
    failed,
    removed,
    total: rows.length + fcmNativeRows.length,
    nativePendingSetup,
  };
}

serve(async (req: Request) => {
  const responseHeaders = resolveCorsHeaders(req);
  if (!responseHeaders) {
    return jsonResponse({ error: 'Origin not allowed' }, 403, BASE_SECURITY_HEADERS);
  }

  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: responseHeaders });
  }

  if (req.method === 'GET') {
    const { vapidPublic, configured } = getVapidConfig();
    return jsonResponse(
      {
        configured,
        publicKey: vapidPublic || null,
      },
      200,
      responseHeaders
    );
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405, responseHeaders);
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

    // Authenticate either via X-Push-Webhook-Secret or via user Bearer JWT.
    const configuredWebhookSecret = Deno.env.get('PUSH_WEBHOOK_SECRET')?.trim() ?? '';
    const providedWebhookSecret = req.headers.get('X-Push-Webhook-Secret') ?? '';
    const isWebhookAuthenticated =
      configuredWebhookSecret.length > 0 &&
      providedWebhookSecret.length > 0 &&
      constantTimeEqual(providedWebhookSecret, configuredWebhookSecret);

    let authenticatedUserId: string | null = null;

    if (!isWebhookAuthenticated) {
      const authHeader = req.headers.get('Authorization');
      if (!authHeader || !/^Bearer\s+\S+/i.test(authHeader)) {
        return jsonResponse({ error: 'Unauthorized' }, 401, responseHeaders);
      }

      const userClient = createClient(supabaseUrl, supabaseAnonKey, {
        global: { headers: { Authorization: authHeader } },
        auth: { persistSession: false },
      });

      const {
        data: { user },
        error: authError,
      } = await userClient.auth.getUser();
      if (authError || !user) {
        return jsonResponse({ error: 'Unauthorized' }, 401, responseHeaders);
      }
      authenticatedUserId = user.id;
    }

    const contentLengthHeader = req.headers.get('content-length');
    if (contentLengthHeader !== null) {
      const declaredLength = Number(contentLengthHeader);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_REQUEST_BODY_BYTES) {
        return jsonResponse({ error: 'Payload too large' }, 413, responseHeaders);
      }
    }

    const rawText = await req.text();
    if (new TextEncoder().encode(rawText).byteLength > MAX_REQUEST_BODY_BYTES) {
      return jsonResponse({ error: 'Payload too large' }, 413, responseHeaders);
    }

    let rawBody: unknown;
    try {
      rawBody = JSON.parse(rawText);
    } catch {
      return jsonResponse({ error: 'Invalid JSON body' }, 400, responseHeaders);
    }

    if (!isPlainObject(rawBody)) {
      return jsonResponse({ error: 'Request body must be a JSON object' }, 400, responseHeaders);
    }

    const { vapidPublic, vapidPrivateJwk: rawPrivateJwk, vapidSubject, configured } = getVapidConfig();
    if (!configured) {
      return jsonResponse({ error: 'Web Push VAPID keys are not configured' }, 503, responseHeaders);
    }

    let parsedPrivateJwk: JsonWebKey;
    try {
      parsedPrivateJwk = JSON.parse(rawPrivateJwk) as JsonWebKey;
    } catch {
      return jsonResponse({ error: 'Invalid server VAPID_PRIVATE_JWK configuration' }, 500, responseHeaders);
    }

    const adminClient = createClient(supabaseUrl, supabaseServiceKey, {
      auth: { persistSession: false },
    });

    // Mode 1: Authenticated user sending a self-test push notification
    if (rawBody.mode === 'test') {
      if (!authenticatedUserId) {
        return jsonResponse(
          { error: 'User authentication is required for test mode' },
          401,
          responseHeaders
        );
      }

      const { data: callerProfile, error: callerProfileError } = await adminClient
        .from('profiles')
        .select('id, deleted_at')
        .eq('id', authenticatedUserId)
        .maybeSingle();

      if (callerProfileError) {
        return jsonResponse({ error: 'Failed to verify account status' }, 500, responseHeaders);
      }
      if (!callerProfile || callerProfile.deleted_at) {
        return jsonResponse({ error: 'Account is deactivated' }, 403, responseHeaders);
      }

      const nowMs = Date.now();
      const lastSentMs = testPushLastSentAt.get(authenticatedUserId) ?? 0;
      if (nowMs - lastSentMs < TEST_PUSH_COOLDOWN_MS) {
        return jsonResponse(
          { error: 'Please wait a few seconds before sending another test notification' },
          429,
          {
            ...responseHeaders,
            'Retry-After': String(Math.ceil((TEST_PUSH_COOLDOWN_MS - (nowMs - lastSentMs)) / 1000)),
          }
        );
      }
      testPushLastSentAt.set(authenticatedUserId, nowMs);

      const result = await deliverToSubscriptions({
        adminClient,
        userId: authenticatedUserId,
        message: {
          title: 'Fall Split alerts active',
          body: 'You will receive alerts here even when the app is closed.',
          url: '/profile',
          tag: `fall-split-test-${nowMs}`,
          type: 'test_push',
        },
        vapidPublic,
        vapidPrivateJwk: parsedPrivateJwk,
        vapidSubject,
      });

      if (result.total === 0) {
        return jsonResponse(
          {
            ok: false,
            mode: 'test',
            ...result,
            error:
              result.nativePendingSetup > 0
                ? 'Your Android push token is saved. Configure FCM_SERVICE_ACCOUNT_JSON in Supabase Edge Function secrets to deliver native pushes.'
                : 'No active push subscription found for your account. Tap Enable push on this device first.',
          },
          200,
          responseHeaders
        );
      }

      if (result.sent === 0) {
        const failureReason =
          result.removed > 0
            ? 'Your previous push subscription had expired and was cleaned up. Re-enable push on this device and try again.'
            : 'Push service rejected test delivery. Try disabling and re-enabling push on this device.';
        return jsonResponse(
          {
            ok: false,
            mode: 'test',
            ...result,
            error: failureReason,
          },
          200,
          responseHeaders
        );
      }

      return jsonResponse(
        {
          ok: true,
          mode: 'test',
          ...result,
          message:
            result.sent === 1
              ? 'Test alert sent! Check your device notifications.'
              : `Test alert sent to ${result.sent} devices.`,
        },
        200,
        responseHeaders
      );
    }

    // Mode 2: Webhook / trigger notification delivery (strictly requires X-Push-Webhook-Secret)
    if (!isWebhookAuthenticated) {
      return jsonResponse(
        { error: 'Webhook secret required for notification dispatch' },
        403,
        responseHeaders
      );
    }

    const notificationId =
      typeof rawBody.notificationId === 'string'
        ? rawBody.notificationId.trim()
        : isPlainObject(rawBody.record) && typeof rawBody.record.id === 'string'
          ? rawBody.record.id.trim()
          : '';

    if (!notificationId) {
      return jsonResponse(
        { error: 'Expected notificationId or record.id in request body' },
        400,
        responseHeaders
      );
    }

    const { data: notificationData, error: notificationError } = await adminClient
      .from('notifications')
      .select('id, user_id, type, title, body, data')
      .eq('id', notificationId)
      .maybeSingle();

    if (notificationError) {
      console.error('Failed to fetch notification', notificationId, notificationError.message);
      return jsonResponse({ error: 'Failed to load notification' }, 500, responseHeaders);
    }

    const notification = notificationData as NotificationRow | null;
    if (!notification) {
      return jsonResponse({ error: 'Notification not found' }, 404, responseHeaders);
    }

    const { data: prefsData, error: prefsError } = await adminClient
      .from('notification_preferences')
      .select(
        'push_enabled, expense_notifications, settlement_notifications, friend_notifications, reminder_enabled'
      )
      .eq('user_id', notification.user_id)
      .maybeSingle();

    if (prefsError) {
      console.error('Failed to fetch notification preferences', prefsError.message);
      return jsonResponse({ error: 'Failed to load notification preferences' }, 500, responseHeaders);
    }

    const prefCheck = isNotificationAllowedByPreferences(
      prefsData as NotificationPreferencesRow | null,
      notification.type
    );
    if (!prefCheck.allowed) {
      return jsonResponse(
        {
          ok: true,
          skipped: true,
          reason: prefCheck.reason,
          sent: 0,
          failed: 0,
          removed: 0,
          total: 0,
        },
        200,
        responseHeaders
      );
    }

    const pushUrl = computePushUrl(notification.type, notification.data);
    const { count: unreadCount } = await adminClient
      .from('notifications')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', notification.user_id)
      .is('read_at', null);

    const result = await deliverToSubscriptions({
      adminClient,
      userId: notification.user_id,
      message: {
        title: notification.title,
        body: notification.body,
        url: pushUrl,
        tag: `notification-${notification.id}`,
        type: notification.type,
        notificationId: notification.id,
        ...(typeof unreadCount === 'number' && unreadCount >= 0 ? { unreadCount } : {}),
      },
      vapidPublic,
      vapidPrivateJwk: parsedPrivateJwk,
      vapidSubject,
    });

    return jsonResponse({ ok: true, notificationId: notification.id, ...result }, 200, responseHeaders);
  } catch (error) {
    console.error('Unexpected error in send-web-push', error);
    return jsonResponse({ error: 'Internal server error' }, 500, responseHeaders);
  }
});
