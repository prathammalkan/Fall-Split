import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  isNative: true,
  platform: 'android' as 'android' | 'ios' | 'web',
  appListeners: new Map<string, (payload?: unknown) => void>(),
  browserListeners: new Map<string, () => void>(),
  getLaunchUrl: vi.fn().mockResolvedValue({ url: undefined }),
  exitApp: vi.fn().mockResolvedValue(undefined),
  setStyle: vi.fn().mockResolvedValue(undefined),
  splashHide: vi.fn().mockResolvedValue(undefined),
  exchangeCodeForSession: vi.fn().mockResolvedValue({ error: null }),
  setSession: vi.fn().mockResolvedValue({ error: null }),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => mocks.isNative,
    getPlatform: () => mocks.platform,
  },
  registerPlugin: () => ({
    checkAllPermissions: vi.fn().mockResolvedValue({ camera: 'prompt', notifications: 'prompt' }),
    requestPermission: vi.fn(),
    isPushConfigured: vi.fn().mockResolvedValue({ configured: false }),
    createNotificationChannel: vi.fn().mockResolvedValue({ ok: true }),
    sendLocalTestNotification: vi.fn(),
    launchUpi: vi.fn(),
    openAppSettings: vi.fn(),
    openNotificationSettings: vi.fn(),
  }),
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async (event: string, cb: (payload?: unknown) => void) => {
      mocks.appListeners.set(event, cb);
      return { remove: vi.fn() };
    }),
    getLaunchUrl: mocks.getLaunchUrl,
    exitApp: mocks.exitApp,
  },
}));

vi.mock('@capacitor/browser', () => ({
  Browser: {
    addListener: vi.fn(async (event: string, cb: () => void) => {
      mocks.browserListeners.set(event, cb);
      return { remove: vi.fn() };
    }),
    open: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('@capacitor/keyboard', () => ({
  Keyboard: {
    addListener: vi.fn(async () => ({ remove: vi.fn() })),
  },
}));

vi.mock('@capacitor/splash-screen', () => ({
  SplashScreen: {
    hide: mocks.splashHide,
  },
}));

vi.mock('@capacitor/status-bar', () => ({
  Style: { Dark: 'DARK', Light: 'LIGHT' },
  StatusBar: {
    setStyle: mocks.setStyle,
    setBackgroundColor: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('@capacitor/push-notifications', () => ({
  PushNotifications: {
    register: vi.fn(),
    unregister: vi.fn(),
    addListener: vi.fn(async () => ({ remove: vi.fn() })),
  },
}));

vi.mock('../../supabase', () => ({
  db: { from: vi.fn() },
  supabase: {
    auth: {
      getUser: vi.fn(async () => ({ data: { user: null } })),
      signInWithOAuth: vi.fn(),
      exchangeCodeForSession: mocks.exchangeCodeForSession,
      setSession: mocks.setSession,
    },
  },
}));

describe('Android Capacitor native lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    mocks.appListeners.clear();
    mocks.browserListeners.clear();
    mocks.isNative = true;
    mocks.platform = 'android';
    document.body.innerHTML = '';
  });

  it('routes HTTPS App Links and PKCE custom-scheme callbacks safely to in-app routes', async () => {
    const { initNativeLifecycle, registerDeepLinkNavigator } = await import('../nativeLifecycle');
    const paths: string[] = [];
    const unsubscribe = registerDeepLinkNavigator((path) => paths.push(path));

    await initNativeLifecycle();
    const urlListener = mocks.appListeners.get('appUrlOpen');
    expect(urlListener).toBeDefined();

    urlListener?.({ url: 'https://fall-split.vercel.app/invite/token_1234567890abcd?from=qr' });
    urlListener?.({ url: 'com.fallsplit.app://auth/callback?code=oauth_code_1' });
    urlListener?.({ url: 'https://evil.example/phish' });

    await vi.waitFor(() => {
      expect(mocks.exchangeCodeForSession).toHaveBeenCalledWith('oauth_code_1');
      expect(paths).toContain('/invite/token_1234567890abcd');
      expect(paths).toContain('/');
    });
    expect(paths).not.toContain('/phish');

    unsubscribe();
  });

  it('dismisses an open SheetDialog before navigating or exiting on Android hardware Back', async () => {
    const { initNativeLifecycle } = await import('../nativeLifecycle');
    await initNativeLifecycle();

    const backHandler = mocks.appListeners.get('backButton');
    expect(backHandler).toBeDefined();

    const dialog = document.createElement('dialog');
    dialog.setAttribute('open', '');
    dialog.close = vi.fn();
    const cancelSpy = vi.fn((event: Event) => {
      event.preventDefault();
    });
    dialog.addEventListener('cancel', cancelSpy);
    document.body.appendChild(dialog);

    backHandler?.({ canGoBack: false });
    expect(cancelSpy).toHaveBeenCalledOnce();
    expect(dialog.close).not.toHaveBeenCalled();
    expect(mocks.exitApp).not.toHaveBeenCalled();

    dialog.remove();
  });

  it('updates Android StatusBar style for light and dark themes', async () => {
    const { syncNativeStatusBar } = await import('../nativeLifecycle');
    await syncNativeStatusBar(true);
    await syncNativeStatusBar(false);

    expect(mocks.setStyle).toHaveBeenCalledWith({ style: 'DARK' });
    expect(mocks.setStyle).toHaveBeenCalledWith({ style: 'LIGHT' });
  });
});
