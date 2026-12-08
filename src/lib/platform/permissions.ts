import { registerPlugin } from '@capacitor/core';
import { getAppPlatform, isAndroidNative, isNativePlatform } from './env';

export type DevicePermissionKey = 'camera' | 'notifications';

export type DevicePermissionState =
  'granted' | 'denied' | 'prompt' | 'prompt-with-rationale' | 'unsupported';

export interface DevicePermissionsSnapshot {
  camera: DevicePermissionState;
  notifications: DevicePermissionState;
}

export interface DevicePermissionRequestResult {
  permission: DevicePermissionKey;
  state: DevicePermissionState;
  granted: boolean;
  permanentlyDenied: boolean;
  snapshot: DevicePermissionsSnapshot;
}

export interface PermissionCheckOutcome {
  granted: boolean;
  permanentlyDenied?: boolean;
}

export interface PushConfigurationStatus {
  configured: boolean;
}

export interface NativeTestNotificationResult {
  ok: boolean;
  message: string;
}

export interface NativeUpiLaunchResult {
  launched: boolean;
  reason?: string;
}

interface DevicePermissionsPlugin {
  checkAllPermissions(): Promise<Partial<DevicePermissionsSnapshot>>;
  requestPermission(options: { permission: DevicePermissionKey }): Promise<{
    permission?: DevicePermissionKey;
    state?: DevicePermissionState;
    snapshot?: Partial<DevicePermissionsSnapshot>;
  }>;
  isPushConfigured(): Promise<PushConfigurationStatus>;
  createNotificationChannel(): Promise<{ ok: boolean; channelId?: string }>;
  sendLocalTestNotification(): Promise<NativeTestNotificationResult>;
  launchUpi(options: { url: string }): Promise<NativeUpiLaunchResult>;
  openAppSettings(): Promise<void>;
  openNotificationSettings(): Promise<void>;
}

const DevicePermissions = registerPlugin<DevicePermissionsPlugin>('DevicePermissions');

function normalizeState(
  raw: unknown,
  fallback: DevicePermissionState = 'prompt'
): DevicePermissionState {
  if (
    raw === 'granted' ||
    raw === 'denied' ||
    raw === 'prompt' ||
    raw === 'prompt-with-rationale' ||
    raw === 'unsupported'
  ) {
    return raw;
  }
  return fallback;
}

function normalizeSnapshot(raw?: Partial<DevicePermissionsSnapshot>): DevicePermissionsSnapshot {
  return {
    camera: normalizeState(raw?.camera, 'prompt'),
    notifications: normalizeState(raw?.notifications, 'prompt'),
  };
}

function getWebNotificationState(): DevicePermissionState {
  if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
  const perm = Notification.permission;
  if (perm === 'granted' || perm === 'denied') return perm;
  return 'prompt';
}

async function getWebSnapshot(): Promise<DevicePermissionsSnapshot> {
  const hasMedia =
    typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function';
  let camera: DevicePermissionState = hasMedia ? 'prompt' : 'unsupported';

  try {
    if (
      camera !== 'unsupported' &&
      typeof navigator !== 'undefined' &&
      'permissions' in navigator &&
      typeof navigator.permissions.query === 'function'
    ) {
      const status = await navigator.permissions.query({ name: 'camera' as PermissionName });
      if (status.state === 'granted' || status.state === 'denied' || status.state === 'prompt') {
        camera = status.state;
      }
    }
  } catch {
    // Safari and Firefox do not always support `camera` in Permissions API
  }

  return {
    camera,
    notifications: getWebNotificationState(),
  };
}

/** Reads the current OS/browser permission state for Camera and Notifications. */
export async function getDevicePermissionsSnapshot(): Promise<DevicePermissionsSnapshot> {
  if (!isNativePlatform()) {
    return getWebSnapshot();
  }

  try {
    const raw = await DevicePermissions.checkAllPermissions();
    return normalizeSnapshot(raw);
  } catch {
    return {
      camera: 'prompt',
      notifications: 'prompt',
    };
  }
}

/** Requests a runtime permission on native Android/iOS or Web and returns updated states. */
export async function requestDevicePermission(
  permission: DevicePermissionKey
): Promise<DevicePermissionRequestResult> {
  if (!isNativePlatform()) {
    if (
      permission === 'notifications' &&
      typeof window !== 'undefined' &&
      'Notification' in window
    ) {
      try {
        const perm = await Notification.requestPermission();
        const snapshot = await getWebSnapshot();
        const state: DevicePermissionState =
          perm === 'granted' ? 'granted' : perm === 'denied' ? 'denied' : 'prompt';
        return {
          permission,
          state,
          granted: state === 'granted',
          permanentlyDenied: state === 'denied',
          snapshot,
        };
      } catch {
        const snapshot = await getWebSnapshot();
        return {
          permission,
          state: snapshot.notifications,
          granted: snapshot.notifications === 'granted',
          permanentlyDenied: snapshot.notifications === 'denied',
          snapshot,
        };
      }
    }

    const snapshot = await getWebSnapshot();
    return {
      permission,
      state: snapshot[permission],
      granted: snapshot[permission] === 'granted',
      permanentlyDenied: snapshot[permission] === 'denied',
      snapshot,
    };
  }

  try {
    const res = await DevicePermissions.requestPermission({ permission });
    const snapshot = res?.snapshot
      ? normalizeSnapshot(res.snapshot)
      : await getDevicePermissionsSnapshot();
    const state = normalizeState(res?.state, snapshot[permission]);
    return {
      permission,
      state,
      granted: state === 'granted',
      permanentlyDenied: state === 'denied',
      snapshot,
    };
  } catch {
    const snapshot = await getDevicePermissionsSnapshot();
    const state = snapshot[permission];
    return {
      permission,
      state,
      granted: state === 'granted',
      permanentlyDenied: state === 'denied',
      snapshot,
    };
  }
}

/** Ensures native Camera runtime permission is granted or prompted before barcode scanning. */
export async function ensureCameraPermission(): Promise<PermissionCheckOutcome> {
  if (!isNativePlatform()) {
    return { granted: true };
  }

  const current = await getDevicePermissionsSnapshot();
  if (current.camera === 'granted') {
    return { granted: true };
  }

  const requested = await requestDevicePermission('camera');
  return {
    granted: requested.granted,
    permanentlyDenied: requested.permanentlyDenied,
  };
}

/** Checks whether Firebase Messaging (google-services.json / APNs) is configured in native app. */
export async function isNativePushConfigured(): Promise<boolean> {
  if (!isNativePlatform()) return false;
  try {
    const res = await DevicePermissions.isPushConfigured();
    return Boolean(res?.configured);
  } catch {
    return getAppPlatform() === 'ios';
  }
}

/** Creates or verifies the Android OS notification channel before showing or enabling alerts. */
export async function ensureNativeNotificationChannel(): Promise<void> {
  if (!isNativePlatform()) return;
  try {
    await DevicePermissions.createNotificationChannel();
  } catch {
    // Ignore on platforms without a custom notification channel method
  }
}

/** Posts a local Android notification on demand so users can confirm alerts work right away. */
export async function triggerNativeLocalTestNotification(): Promise<NativeTestNotificationResult> {
  if (!isNativePlatform()) {
    return {
      ok: false,
      message: 'Local OS notification testing is available inside the installed mobile app.',
    };
  }
  try {
    return await DevicePermissions.sendLocalTestNotification();
  } catch {
    return {
      ok: false,
      message: 'Could not send a local test notification on this device.',
    };
  }
}

/** Launches an Android UPI app chooser and detects cleanly when zero UPI apps are installed. */
export async function launchNativeUpiPayment(upiUrl: string): Promise<NativeUpiLaunchResult> {
  if (!isAndroidNative()) {
    return { launched: false, reason: 'not_android_native' };
  }
  try {
    const result = await DevicePermissions.launchUpi({ url: upiUrl });
    return {
      launched: Boolean(result?.launched),
      ...(result?.reason ? { reason: result.reason } : {}),
    };
  } catch {
    return { launched: false, reason: 'unavailable' };
  }
}

/** Opens the OS application settings screen (or notification settings directly on Android). */
export async function openNativeAppSettings(target?: 'notifications' | 'app'): Promise<void> {
  if (!isNativePlatform()) return;
  try {
    if (target === 'notifications') {
      await DevicePermissions.openNotificationSettings();
    } else {
      await DevicePermissions.openAppSettings();
    }
  } catch {
    // Ignore on unsupported webviews
  }
}
