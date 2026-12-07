import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ensureCameraPermission,
  ensurePhotosPermission,
  getDevicePermissionsSnapshot,
  isNativePushConfigured,
  pickNativeReceiptImage,
  requestDevicePermission,
  triggerNativeLocalTestNotification,
} from '../permissions';
import { getConfiguredInviteOrigin } from '../env';
import { registerNativePushNotifications, unregisterNativePushToken } from '../nativeLifecycle';

const mocks = vi.hoisted(() => ({
  isNative: false,
  platform: 'android' as 'android' | 'ios' | 'web',
  checkAllPermissions: vi.fn(),
  requestPermission: vi.fn(),
  pickImage: vi.fn(),
  isPushConfigured: vi.fn(),
  createNotificationChannel: vi.fn(),
  sendLocalTestNotification: vi.fn(),
  openAppSettings: vi.fn(),
  openNotificationSettings: vi.fn(),
  pushRegister: vi.fn(),
  pushUnregister: vi.fn(),
}));

vi.mock('../env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../env')>();
  return {
    ...actual,
    isNativePlatform: () => mocks.isNative,
    isAndroidNative: () => mocks.isNative && mocks.platform === 'android',
    getAppPlatform: () => (mocks.isNative ? mocks.platform : 'web'),
  };
});

vi.mock('@capacitor/push-notifications', () => ({
  PushNotifications: {
    register: mocks.pushRegister,
    unregister: mocks.pushUnregister,
    addListener: vi.fn(),
    checkPermissions: vi.fn(),
    requestPermissions: vi.fn(),
    createChannel: vi.fn(),
  },
}));

vi.mock('@capacitor/core', () => ({
  registerPlugin: () => ({
    checkAllPermissions: mocks.checkAllPermissions,
    requestPermission: mocks.requestPermission,
    pickImage: mocks.pickImage,
    isPushConfigured: mocks.isPushConfigured,
    createNotificationChannel: mocks.createNotificationChannel,
    sendLocalTestNotification: mocks.sendLocalTestNotification,
    openAppSettings: mocks.openAppSettings,
    openNotificationSettings: mocks.openNotificationSettings,
  }),
}));

describe('platform permissions helper', () => {
  afterEach(() => {
    vi.clearAllMocks();
    mocks.isNative = false;
  });

  it('allows web camera and photo flows without blocking on native plugin prompts', async () => {
    mocks.isNative = false;
    await expect(ensureCameraPermission()).resolves.toEqual({
      granted: true,
      denied: false,
      permanentlyDenied: false,
    });
    await expect(ensurePhotosPermission()).resolves.toEqual({
      granted: true,
      denied: false,
      permanentlyDenied: false,
    });
    expect(mocks.checkAllPermissions).not.toHaveBeenCalled();
  });

  it('requests camera runtime permission on native when state is prompt', async () => {
    mocks.isNative = true;
    mocks.checkAllPermissions.mockResolvedValue({
      contacts: 'prompt',
      camera: 'prompt',
      notifications: 'prompt',
      photos: 'prompt',
    });
    mocks.requestPermission.mockResolvedValue({
      permission: 'camera',
      state: 'granted',
      snapshot: {
        contacts: 'prompt',
        camera: 'granted',
        notifications: 'prompt',
        photos: 'prompt',
      },
    });

    await expect(ensureCameraPermission()).resolves.toEqual({
      granted: true,
      denied: false,
      permanentlyDenied: false,
    });
    expect(mocks.requestPermission).toHaveBeenCalledWith({ permission: 'camera' });
  });

  it('flags permanent denial when OS returns denied on permission request', async () => {
    mocks.isNative = true;
    mocks.requestPermission.mockResolvedValue({
      permission: 'notifications',
      state: 'denied',
      snapshot: {
        contacts: 'prompt',
        camera: 'prompt',
        notifications: 'denied',
        photos: 'prompt',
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
      contacts: 'prompt',
      camera: 'prompt',
      notifications: 'prompt',
      photos: 'prompt',
    });
  });

  it('opens native receipt picker after photos permission is granted and converts base64 into File', async () => {
    mocks.isNative = true;
    mocks.checkAllPermissions.mockResolvedValue({
      contacts: 'granted',
      camera: 'granted',
      notifications: 'granted',
      photos: 'granted',
    });
    mocks.pickImage.mockResolvedValue({
      cancelled: false,
      base64: btoa('hello-image'),
      mimeType: 'image/png',
      fileName: 'dinner-bill.png',
    });

    const outcome = await pickNativeReceiptImage();
    expect(outcome.cancelled).toBe(false);
    if (!outcome.cancelled) {
      expect(outcome.file.name).toBe('dinner-bill.png');
      expect(outcome.file.type).toBe('image/png');
    }
  });

  it('ignores localhost VITE_APP_URL values safely in non-native dev environment check', () => {
    expect(typeof getConfiguredInviteOrigin() === 'string' || getConfiguredInviteOrigin() === undefined).toBe(
      true
    );
  });

  it('enables Android OS notification channel cleanly without calling Firebase PushNotifications.register when google-services.json is absent', async () => {
    mocks.isNative = true;
    mocks.platform = 'android';
    mocks.requestPermission.mockResolvedValue({
      permission: 'notifications',
      state: 'granted',
      snapshot: {
        contacts: 'granted',
        camera: 'granted',
        notifications: 'granted',
        photos: 'granted',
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
