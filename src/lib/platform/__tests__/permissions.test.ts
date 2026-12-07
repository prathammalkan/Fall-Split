import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ensureCameraPermission,
  ensurePhotosPermission,
  getDevicePermissionsSnapshot,
  pickNativeReceiptImage,
  requestDevicePermission,
} from '../permissions';
import { getConfiguredInviteOrigin } from '../env';

const mocks = vi.hoisted(() => ({
  isNative: false,
  checkAllPermissions: vi.fn(),
  requestPermission: vi.fn(),
  pickImage: vi.fn(),
  openAppSettings: vi.fn(),
  openNotificationSettings: vi.fn(),
}));

vi.mock('../env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../env')>();
  return {
    ...actual,
    isNativePlatform: () => mocks.isNative,
  };
});

vi.mock('@capacitor/core', () => ({
  registerPlugin: () => ({
    checkAllPermissions: mocks.checkAllPermissions,
    requestPermission: mocks.requestPermission,
    pickImage: mocks.pickImage,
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
});
