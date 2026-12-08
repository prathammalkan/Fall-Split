import { App } from '@capacitor/app';
import { Browser } from '@capacitor/browser';
import { Keyboard } from '@capacitor/keyboard';
import { PushNotifications } from '@capacitor/push-notifications';
import { SplashScreen } from '@capacitor/splash-screen';
import { StatusBar, Style } from '@capacitor/status-bar';
import { supabase, db } from '../supabase';
import { isSafeRedirect, sanitizeRedirect } from '../safeRedirect';
import {
  getAppPlatform,
  getPublicAppOrigin,
  isAndroidNative,
  isNativePlatform,
  NATIVE_AUTH_CALLBACK_URL,
  NATIVE_CUSTOM_SCHEME,
} from './env';
import {
  ensureNativeNotificationChannel,
  isNativePushConfigured,
  requestDevicePermission,
} from './permissions';

const NATIVE_PUSH_TOKEN_KEY = 'fs_native_push_token';
const NATIVE_OS_ALERTS_KEY = 'fs_native_os_alerts_enabled';
let initialized = false;
let currentDeepLinkNavigator: ((path: string) => void) | null = null;
let pendingDeepLinkPath: string | null = null;

function dispatchDeepLink(path: string): void {
  if (currentDeepLinkNavigator) {
    currentDeepLinkNavigator(path);
  } else {
    pendingDeepLinkPath = path;
  }
}

export function registerDeepLinkNavigator(navigateFn: (path: string) => void): () => void {
  currentDeepLinkNavigator = navigateFn;
  if (pendingDeepLinkPath) {
    const queued = pendingDeepLinkPath;
    pendingDeepLinkPath = null;
    window.setTimeout(() => {
      if (currentDeepLinkNavigator === navigateFn) {
        navigateFn(queued);
      }
    }, 0);
  }
  return () => {
    if (currentDeepLinkNavigator === navigateFn) {
      currentDeepLinkNavigator = null;
    }
  };
}

export function hasNativePushToken(): boolean {
  try {
    return Boolean(
      localStorage.getItem(NATIVE_PUSH_TOKEN_KEY)?.trim() ||
      localStorage.getItem(NATIVE_OS_ALERTS_KEY) === '1'
    );
  } catch {
    return false;
  }
}

export function hasRegisteredRemotePushToken(): boolean {
  try {
    return Boolean(localStorage.getItem(NATIVE_PUSH_TOKEN_KEY)?.trim());
  } catch {
    return false;
  }
}

export async function syncNativeStatusBar(isDark: boolean): Promise<void> {
  if (!isNativePlatform()) return;
  try {
    await StatusBar.setStyle({ style: isDark ? Style.Dark : Style.Light });
    if (isAndroidNative()) {
      await StatusBar.setBackgroundColor({ color: isDark ? '#09090b' : '#f5f5f7' });
    }
  } catch {
    // Ignore status bar unavailability in tests/unsupported devices
  }
}

export async function hideNativeSplash(): Promise<void> {
  if (!isNativePlatform()) return;
  try {
    await SplashScreen.hide();
  } catch {
    // Ignore if already hidden
  }
}

/**
 * Starts OAuth login in Chrome Custom Tabs / ASWebAuthenticationSession (RFC 8252)
 * instead of an embedded WebView that Google blocks with `disallowed_useragent`.
 */
export async function startNativeGoogleOAuth(
  redirectTo?: string
): Promise<{ error: Error | null }> {
  const callback = new URL(NATIVE_AUTH_CALLBACK_URL);
  if (redirectTo && redirectTo !== '/' && isSafeRedirect(redirectTo)) {
    callback.searchParams.set('redirect', redirectTo);
  }

  const { data, error } = await supabase.auth.signInWithOAuth({
    provider: 'google',
    options: {
      redirectTo: callback.toString(),
      skipBrowserRedirect: true,
      queryParams: { prompt: 'select_account' },
    },
  });

  if (error) {
    return { error: error as Error };
  }
  if (!data?.url) {
    return { error: new Error('Could not start Google sign-in.') };
  }

  await Browser.open({
    url: data.url,
    presentationStyle: 'fullscreen',
    toolbarColor: '#09090b',
  });
  return { error: null };
}

async function handleNativeUrlOpen(rawUrl: string): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return;
  }

  const allowedHttpsHosts = new Set<string>(['fall-split.vercel.app']);
  try {
    const publicHost = new URL(getPublicAppOrigin()).hostname.toLowerCase();
    if (publicHost) allowedHttpsHosts.add(publicHost);
  } catch {
    // Ignore invalid public origin
  }

  const isCustomScheme = parsed.protocol === `${NATIVE_CUSTOM_SCHEME}:`;
  const isVerifiedHost =
    parsed.protocol === 'https:' && allowedHttpsHosts.has(parsed.hostname.toLowerCase());
  if (!isCustomScheme && !isVerifiedHost) {
    return;
  }

  // Build normalized app path: for `com.fallsplit.app://auth/callback`, host='auth', pathname='/callback'.
  const normalizedPath = isCustomScheme
    ? `/${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`
    : parsed.pathname;

  const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ''));
  const authType = parsed.searchParams.get('type') || hashParams.get('type');
  const queryError = parsed.searchParams.get('error') || hashParams.get('error');

  const exchangeUrlSession = async (): Promise<{ ok: boolean; isRecovery: boolean }> => {
    if (queryError) {
      return { ok: false, isRecovery: authType === 'recovery' };
    }
    const code = parsed.searchParams.get('code');
    if (code) {
      const { error } = await supabase.auth.exchangeCodeForSession(code);
      return { ok: !error, isRecovery: authType === 'recovery' };
    }
    const accessToken = hashParams.get('access_token');
    const refreshToken = hashParams.get('refresh_token');
    if (accessToken && refreshToken) {
      const { error } = await supabase.auth.setSession({
        access_token: accessToken,
        refresh_token: refreshToken,
      });
      return { ok: !error, isRecovery: authType === 'recovery' };
    }
    return { ok: false, isRecovery: authType === 'recovery' };
  };

  if (normalizedPath.startsWith('/auth/callback')) {
    try {
      await Browser.close();
    } catch {
      // Ignore if Custom Tab already closed
    }

    const queryRedirect = parsed.searchParams.get('redirect') || hashParams.get('redirect');
    const target = sanitizeRedirect(queryRedirect, '/');

    if (queryError) {
      dispatchDeepLink(`/auth/callback${parsed.search}${parsed.hash}`);
      return;
    }

    const exchanged = await exchangeUrlSession();
    if (exchanged.ok) {
      dispatchDeepLink(exchanged.isRecovery ? '/reset-password' : target);
      return;
    }

    dispatchDeepLink(`/auth/callback${parsed.search}${parsed.hash}`);
    return;
  }

  if (normalizedPath.startsWith('/reset-password')) {
    const exchanged = await exchangeUrlSession();
    if (exchanged.ok) {
      dispatchDeepLink('/reset-password');
    } else {
      dispatchDeepLink(`/reset-password${parsed.search}${parsed.hash}`);
    }
    return;
  }

  if (normalizedPath.startsWith('/invite/')) {
    dispatchDeepLink(normalizedPath);
  }
}

export async function registerNativePushNotifications(): Promise<{
  ok: boolean;
  status: 'registered' | 'os_only' | 'denied' | 'unsupported' | 'error';
  message: string;
}> {
  if (!isNativePlatform()) {
    return { ok: false, status: 'unsupported', message: 'Web Push handles browser notifications.' };
  }

  const platform = getAppPlatform();
  if (platform !== 'android' && platform !== 'ios') {
    return { ok: false, status: 'unsupported', message: 'Unsupported native platform.' };
  }

  try {
    const permRes = await requestDevicePermission('notifications');
    if (!permRes.granted) {
      return {
        ok: false,
        status: 'denied',
        message: permRes.permanentlyDenied
          ? 'Notifications are blocked in Android settings. Tap Open Notification Settings to allow them.'
          : 'Notification permission was denied.',
      };
    }

    if (isAndroidNative()) {
      await ensureNativeNotificationChannel();
    }

    try {
      localStorage.setItem(NATIVE_OS_ALERTS_KEY, '1');
    } catch {
      // Ignore unavailable storage
    }

    // Crucial: calling Firebase PushNotifications.register() on Android when google-services.json
    // is missing throws IllegalStateException ("Default FirebaseApp is not initialized") and crashes the app!
    const firebaseReady = isAndroidNative() ? await isNativePushConfigured() : true;
    if (!firebaseReady) {
      return {
        ok: true,
        status: 'os_only',
        message:
          'Device notifications enabled on Android. Remote background push requires adding Firebase google-services.json in store builds.',
      };
    }

    let resolved = false;
    const regHandle = await PushNotifications.addListener('registration', (token) => {
      if (!resolved) {
        resolved = true;
        resolveToken(token.value);
      }
    });
    const errHandle = await PushNotifications.addListener('registrationError', (err) => {
      if (!resolved) {
        resolved = true;
        rejectToken(new Error(err.error || 'Push registration failed.'));
      }
    });

    let resolveToken!: (value: string) => void;
    let rejectToken!: (err: Error) => void;
    const tokenPromise = new Promise<string>((resolve, reject) => {
      resolveToken = resolve;
      rejectToken = reject;
    });

    const timeout = window.setTimeout(() => {
      if (!resolved) {
        resolved = true;
        rejectToken(new Error('Push registration timed out. Check Firebase setup.'));
      }
    }, 10_000);

    let deviceToken: string;
    try {
      await PushNotifications.register();
      deviceToken = await tokenPromise;
    } finally {
      window.clearTimeout(timeout);
      await regHandle.remove().catch(() => undefined);
      await errHandle.remove().catch(() => undefined);
    }

    try {
      localStorage.setItem(NATIVE_PUSH_TOKEN_KEY, deviceToken);
    } catch {
      // Ignore unavailable storage
    }

    const { error: rpcError } = await db.rpc('upsert_native_push_token', {
      p_platform: platform,
      p_token: deviceToken,
      p_device_label: platform === 'android' ? 'Android App' : 'iOS App',
    });

    if (rpcError) {
      try {
        localStorage.removeItem(NATIVE_PUSH_TOKEN_KEY);
      } catch {
        // Ignore unavailable storage
      }
      return {
        ok: false,
        status: 'error',
        message: rpcError.message || 'Could not save native device token.',
      };
    }

    return { ok: true, status: 'registered', message: 'Device notifications enabled.' };
  } catch (err) {
    return {
      ok: false,
      status: 'error',
      message: err instanceof Error ? err.message : 'Push setup is pending Firebase/APNs keys.',
    };
  }
}

export async function unregisterNativePushToken(options?: {
  skipRemoteDelete?: boolean;
}): Promise<{ ok: boolean; message: string }> {
  if (!isNativePlatform()) {
    return { ok: true, message: 'Native push not active on web.' };
  }
  const platform = getAppPlatform();
  if (platform !== 'android' && platform !== 'ios') {
    return { ok: true, message: 'Unsupported platform.' };
  }

  try {
    const token = localStorage.getItem(NATIVE_PUSH_TOKEN_KEY);
    if (token && !options?.skipRemoteDelete) {
      const { error } = await db.rpc('delete_native_push_token', {
        p_platform: platform,
        p_token: token,
      });
      if (error) {
        return { ok: false, message: error.message || 'Could not unregister native push token.' };
      }
    }
    try {
      localStorage.removeItem(NATIVE_PUSH_TOKEN_KEY);
      localStorage.removeItem(NATIVE_OS_ALERTS_KEY);
    } catch {
      // Ignore unavailable storage
    }
    const firebaseReady = isAndroidNative() ? await isNativePushConfigured() : true;
    if (firebaseReady) {
      await PushNotifications.unregister().catch(() => undefined);
    }
    return { ok: true, message: 'Device notifications disabled.' };
  } catch {
    return { ok: false, message: 'Could not disable device notifications.' };
  }
}

export async function initNativeLifecycle(): Promise<void> {
  if (!isNativePlatform() || initialized) return;
  initialized = true;

  try {
    await App.addListener('appUrlOpen', ({ url }) => {
      void handleNativeUrlOpen(url);
    });

    const launchUrl = await App.getLaunchUrl();
    if (launchUrl?.url) {
      void handleNativeUrlOpen(launchUrl.url);
    }

    await Browser.addListener('browserFinished', () => {
      window.dispatchEvent(new CustomEvent('fs:native-browser-finished'));
    }).catch(() => undefined);

    if (isAndroidNative()) {
      await App.addListener('backButton', ({ canGoBack }) => {
        // Close open modal/dialog/alertdialog first if present
        const openDialogDismiss = document.querySelector<HTMLElement>(
          '[role="dialog"] [data-dialog-close], [role="dialog"] button[aria-label*="Close" i], [role="alertdialog"] [data-dialog-close], [role="alertdialog"] button[aria-label*="Close" i], dialog[open] [data-dialog-close], dialog[open] button[aria-label*="Close" i]'
        );
        if (openDialogDismiss) {
          openDialogDismiss.click();
          return;
        }
        const openNativeDialog = document.querySelector<HTMLDialogElement>('dialog[open]');
        if (openNativeDialog) {
          const cancelEvent = new Event('cancel', { cancelable: true });
          const notPrevented = openNativeDialog.dispatchEvent(cancelEvent);
          if (notPrevented) {
            openNativeDialog.close();
          }
          return;
        }
        const cancelBtn = document.querySelector<HTMLElement>(
          '[role="dialog"] button[type="button"]:last-of-type, [role="alertdialog"] button[type="button"]:last-of-type'
        );
        if (cancelBtn && /close|cancel|dismiss/i.test(cancelBtn.textContent || '')) {
          cancelBtn.click();
          return;
        }
        if (canGoBack && window.history.length > 1) {
          window.history.back();
        } else {
          void App.minimizeApp();
        }
      });

      await Keyboard.addListener('keyboardWillShow', () => {
        document.documentElement.classList.add('keyboard-open');
      }).catch(() => undefined);
      await Keyboard.addListener('keyboardWillHide', () => {
        document.documentElement.classList.remove('keyboard-open');
      }).catch(() => undefined);
    }

    const pushConfigured = isAndroidNative() ? await isNativePushConfigured() : true;
    if (pushConfigured) {
      await PushNotifications.addListener('pushNotificationActionPerformed', (action) => {
        const url = (action.notification.data as { url?: unknown } | undefined)?.url;
        if (typeof url === 'string' && isSafeRedirect(url)) {
          dispatchDeepLink(url);
        }
      }).catch(() => undefined);
    }
  } catch {
    // Ignore initialization failures on partial plugin setups
  }
}
