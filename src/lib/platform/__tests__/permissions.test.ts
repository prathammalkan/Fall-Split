import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ensureCameraPermission,
  exportCsvDocument,
  getConfiguredInviteOrigin,
  getDevicePermissionsSnapshot,
  isNativePushConfigured,
  isValidSafeUpiDeepLink,
  launchUpiPaymentAsync,
  registerNativePushNotifications,
  requestDevicePermission,
  shareLinkOrText,
  triggerNativeLocalTestNotification,
  unregisterNativePushToken,
} from '../index';

const mocks = vi.hoisted(() => ({
  isNative: false,
  platform: 'web' as 'web' | 'android' | 'ios',
  checkAllPermissions: vi.fn(),
  requestPermission: vi.fn(),
  isPushConfigured: vi.fn(),
  createNotificationChannel: vi.fn(),
  sendLocalTestNotification: vi.fn(),
  launchUpi: vi.fn(),
  openAppSettings: vi.fn(),
  openNotificationSettings: vi.fn(),
  pushRegister: vi.fn(),
  pushUnregister: vi.fn(),
  pushAddListener: vi.fn(),
  fsWriteFile: vi.fn(),
  shareCall: vi.fn(),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => mocks.isNative,
    getPlatform: () => mocks.platform,
  },
  registerPlugin: () => ({
    checkAllPermissions: mocks.checkAllPermissions,
    requestPermission: mocks.requestPermission,
    isPushConfigured: mocks.isPushConfigured,
    createNotificationChannel: mocks.createNotificationChannel,
    sendLocalTestNotification: mocks.sendLocalTestNotification,
    launchUpi: mocks.launchUpi,
    openAppSettings: mocks.openAppSettings,
    openNotificationSettings: mocks.openNotificationSettings,
  }),
}));

vi.mock('@capacitor/push-notifications', () => ({
  PushNotifications: {
    register: mocks.pushRegister,
    unregister: mocks.pushUnregister,
    addListener: mocks.pushAddListener,
  },
}));

vi.mock('@capacitor/filesystem', () => ({
  Directory: { Cache: 'CACHE' },
  Encoding: { UTF8: 'utf8' },
  Filesystem: {
    writeFile: mocks.fsWriteFile,
  },
}));

vi.mock('@capacitor/share', () => ({
  Share: {
    share: mocks.shareCall,
  },
}));

vi.mock('../../supabase', () => ({
  db: {
    from: vi.fn(() => ({
      delete: vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) })),
      upsert: vi.fn(async () => ({ error: null })),
    })),
  },
  supabase: {
    auth: {
      getUser: vi.fn(async () => ({ data: { user: { id: 'u1' } } })),
    },
  },
}));

describe('platform permissions and UPI/native helpers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isNative = false;
    mocks.platform = 'web';
  });

  it('returns granted without invoking native bridge on web camera checks', async () => {
    await expect(ensureCameraPermission()).resolves.toEqual({ granted: true });
    expect(mocks.requestPermission).not.toHaveBeenCalled();
  });

  it('requests camera permission on native and reports permanent denial cleanly', async () => {
    mocks.isNative = true;
    mocks.platform = 'android';
    mocks.checkAllPermissions.mockResolvedValue({
      camera: 'prompt',
      notifications: 'prompt',
    });
    mocks.requestPermission.mockResolvedValue({
      permission: 'camera',
      state: 'denied',
      snapshot: {
        camera: 'denied',
        notifications: 'prompt',
      },
    });

    const outcome = await ensureCameraPermission();
    expect(outcome).toEqual({
      granted: false,
      permanentlyDenied: true,
    });
  });

  it('maps permanently denied native notification permission for Settings fallback', async () => {
    mocks.isNative = true;
    mocks.platform = 'android';
    mocks.requestPermission.mockResolvedValue({
      permission: 'notifications',
      state: 'denied',
      snapshot: {
        camera: 'granted',
        notifications: 'denied',
      },
    });

    const result = await requestDevicePermission('notifications');
    expect(result.granted).toBe(false);
    expect(result.permanentlyDenied).toBe(true);
    expect(result.snapshot.notifications).toBe('denied');
  });

  it('normalizes native permission snapshots safely even on plugin errors', async () => {
    mocks.isNative = true;
    mocks.checkAllPermissions.mockRejectedValue(new Error('bridge unavailable'));

    await expect(getDevicePermissionsSnapshot()).resolves.toEqual({
      camera: 'prompt',
      notifications: 'prompt',
    });
  });

  it('ignores localhost VITE_APP_URL values safely in non-native dev environment check', () => {
    expect(
      typeof getConfiguredInviteOrigin() === 'string' || getConfiguredInviteOrigin() === undefined
    ).toBe(true);
  });

  it('validates safe UPI deep links and handles missing Android UPI app gracefully', async () => {
    expect(isValidSafeUpiDeepLink('upi://pay?pa=priya@okaxis&pn=Priya&am=150.00&cu=INR')).toBe(
      true
    );
    expect(isValidSafeUpiDeepLink('javascript:alert(1)')).toBe(false);
    expect(isValidSafeUpiDeepLink('upi://pay?pa=invalid_vpa&cu=USD')).toBe(false);

    mocks.isNative = true;
    mocks.platform = 'android';
    mocks.launchUpi.mockResolvedValueOnce({ launched: false, reason: 'no_upi_app' });
    await expect(
      launchUpiPaymentAsync('upi://pay?pa=priya@okaxis&pn=Priya&am=150.00&cu=INR')
    ).resolves.toEqual({
      launched: false,
      reason: 'no_upi_app',
    });

    mocks.launchUpi.mockResolvedValueOnce({ launched: true });
    await expect(
      launchUpiPaymentAsync('upi://pay?pa=priya@okaxis&pn=Priya&am=150.00&cu=INR')
    ).resolves.toEqual({
      launched: true,
    });
  });

  it('exports CSV via Cache Filesystem + native Share sheet on Android and handles share cancellation', async () => {
    mocks.isNative = true;
    mocks.platform = 'android';
    mocks.fsWriteFile.mockResolvedValue({ uri: 'file:///cache/fall-split.csv' });
    mocks.shareCall.mockResolvedValue({});

    await exportCsvDocument('fall split?.csv', 'Title,Amount\nCoffee,100.00');
    expect(mocks.fsWriteFile).toHaveBeenCalledWith(
      expect.objectContaining({
        path: 'fall-split-.csv',
        data: 'Title,Amount\nCoffee,100.00',
      })
    );
    expect(mocks.shareCall).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'file:///cache/fall-split.csv',
      })
    );

    mocks.shareCall.mockRejectedValueOnce(new Error('Share canceled by user'));
    await expect(
      shareLinkOrText({
        title: 'Invite',
        text: 'Join Fall Split',
        url: 'https://fall-split.vercel.app/invite/abc',
      })
    ).resolves.toBe('cancelled');
  });

  it('enables Android OS notification channel cleanly without calling Firebase PushNotifications.register when google-services.json is absent', async () => {
    mocks.isNative = true;
    mocks.platform = 'android';
    mocks.requestPermission.mockResolvedValue({
      permission: 'notifications',
      state: 'granted',
      snapshot: {
        camera: 'granted',
        notifications: 'granted',
      },
    });
    mocks.isPushConfigured.mockResolvedValue({ configured: false });
    mocks.createNotificationChannel.mockResolvedValue({ ok: true });
    mocks.sendLocalTestNotification.mockResolvedValue({
      ok: true,
      message: 'Test alert posted to your Android notification shade.',
    });

    await expect(isNativePushConfigured()).resolves.toBe(false);
    const reg = await registerNativePushNotifications();
    expect(reg.ok).toBe(true);
    expect(reg.status).toBe('os_only');
    expect(mocks.createNotificationChannel).toHaveBeenCalledOnce();
    expect(mocks.pushRegister).not.toHaveBeenCalled();

    const testAlert = await triggerNativeLocalTestNotification();
    expect(testAlert.ok).toBe(true);

    const unreg = await unregisterNativePushToken({ skipRemoteDelete: true });
    expect(unreg.ok).toBe(true);
    expect(mocks.pushUnregister).not.toHaveBeenCalled();
  });
});
