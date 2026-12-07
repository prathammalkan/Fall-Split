import { registerPlugin } from '@capacitor/core';
import { isNativePlatform } from './env';

export type DevicePermissionKey = 'contacts' | 'camera' | 'notifications' | 'photos';

export type DevicePermissionState =
  | 'granted'
  | 'prompt'
  | 'prompt-with-rationale'
  | 'denied'
  | 'unsupported';

export interface DevicePermissionsSnapshot {
  contacts: DevicePermissionState;
  camera: DevicePermissionState;
  notifications: DevicePermissionState;
  photos: DevicePermissionState;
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
  denied: boolean;
  permanentlyDenied: boolean;
}

export type NativeReceiptPickOutcome =
  | {
      cancelled: true;
      denied?: boolean;
      permanentlyDenied?: boolean;
      error?: string;
    }
  | {
      cancelled: false;
      file: File;
    };

interface DevicePermissionsPlugin {
  checkAllPermissions(): Promise<Partial<DevicePermissionsSnapshot>>;
  requestPermission(options: { permission: DevicePermissionKey }): Promise<{
    permission?: string;
    state?: DevicePermissionState;
    snapshot?: Partial<DevicePermissionsSnapshot>;
  }>;
  pickImage(): Promise<{
    cancelled?: boolean;
    tooLarge?: boolean;
    base64?: string;
    mimeType?: string;
    fileName?: string;
  }>;
  isPushConfigured(): Promise<{ configured?: boolean }>;
  createNotificationChannel(): Promise<{ ok?: boolean }>;
  sendLocalTestNotification(): Promise<{ ok?: boolean; message?: string }>;
  openAppSettings(): Promise<{ opened?: boolean }>;
  openNotificationSettings(): Promise<{ opened?: boolean }>;
}

const DevicePermissions = registerPlugin<DevicePermissionsPlugin>('DevicePermissions');

function normalizeState(
  raw: unknown,
  fallback: DevicePermissionState = 'prompt'
): DevicePermissionState {
  if (
    raw === 'granted' ||
    raw === 'prompt' ||
    raw === 'prompt-with-rationale' ||
    raw === 'denied' ||
    raw === 'unsupported'
  ) {
    return raw;
  }
  return fallback;
}

function normalizeSnapshot(raw?: Partial<DevicePermissionsSnapshot>): DevicePermissionsSnapshot {
  return {
    contacts: normalizeState(raw?.contacts, 'prompt'),
    camera: normalizeState(raw?.camera, 'prompt'),
    notifications: normalizeState(raw?.notifications, 'prompt'),
    photos: normalizeState(raw?.photos, 'prompt'),
  };
}

function getWebNotificationState(): DevicePermissionState {
  if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
  if (Notification.permission === 'granted') return 'granted';
  if (Notification.permission === 'denied') return 'denied';
  return 'prompt';
}

async function getWebSnapshot(): Promise<DevicePermissionsSnapshot> {
  const notifications = getWebNotificationState();
  const hasContactsPicker =
    typeof navigator !== 'undefined' &&
    'contacts' in navigator &&
    typeof (navigator as Navigator & { contacts?: { select?: unknown } }).contacts?.select ===
      'function';

  let camera: DevicePermissionState =
    typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function'
      ? 'prompt'
      : 'unsupported';

  if (
    camera !== 'unsupported' &&
    typeof navigator !== 'undefined' &&
    typeof navigator.permissions?.query === 'function'
  ) {
    try {
      const status = await navigator.permissions.query({ name: 'camera' as PermissionName });
      if (status.state === 'granted' || status.state === 'denied' || status.state === 'prompt') {
        camera = status.state;
      }
    } catch {
      // Safari / WebViews may reject unsupported PermissionName queries.
    }
  }

  return {
    contacts: hasContactsPicker ? 'prompt' : 'unsupported',
    camera,
    notifications,
    photos: 'prompt',
  };
}

/** Reads the current OS/browser permission state for Contacts, Camera, Notifications, and Photos. */
export async function getDevicePermissionsSnapshot(): Promise<DevicePermissionsSnapshot> {
  if (!isNativePlatform()) {
    return getWebSnapshot();
  }
  try {
    const raw = await DevicePermissions.checkAllPermissions();
    return normalizeSnapshot(raw);
  } catch {
    return {
      contacts: 'prompt',
      camera: 'prompt',
      notifications: 'prompt',
      photos: 'prompt',
    };
  }
}

/** Triggers the OS runtime permission dialog (or Web Notification prompt) for one capability. */
export async function requestDevicePermission(
  permission: DevicePermissionKey
): Promise<DevicePermissionRequestResult> {
  if (!isNativePlatform()) {
    if (permission === 'notifications' && typeof window !== 'undefined' && 'Notification' in window) {
      try {
        const result = await Notification.requestPermission();
        const state: DevicePermissionState =
          result === 'granted' ? 'granted' : result === 'denied' ? 'denied' : 'prompt';
        const snapshot = await getWebSnapshot();
        return {
          permission,
          state,
          granted: state === 'granted',
          permanentlyDenied: state === 'denied',
          snapshot,
        };
      } catch {
        // Ignore browser notification prompt errors and fall back to snapshot.
      }
    }
    const snapshot = await getWebSnapshot();
    const state = snapshot[permission];
    return {
      permission,
      state,
      granted: state === 'granted',
      permanentlyDenied: state === 'denied',
      snapshot,
    };
  }

  try {
    const res = await DevicePermissions.requestPermission({ permission });
    const snapshot = res.snapshot
      ? normalizeSnapshot(res.snapshot)
      : await getDevicePermissionsSnapshot();
    const state = normalizeState(res.state ?? snapshot[permission], 'prompt');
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

async function ensureNativePermission(permission: 'camera' | 'photos'): Promise<PermissionCheckOutcome> {
  if (!isNativePlatform()) {
    return { granted: true, denied: false, permanentlyDenied: false };
  }
  const current = await getDevicePermissionsSnapshot();
  if (current[permission] === 'granted') {
    return { granted: true, denied: false, permanentlyDenied: false };
  }
  const requested = await requestDevicePermission(permission);
  return {
    granted: requested.granted,
    denied: !requested.granted,
    permanentlyDenied: requested.permanentlyDenied,
  };
}

/** Ensures native Camera runtime permission is requested before launching barcode scanning. */
export function ensureCameraPermission(): Promise<PermissionCheckOutcome> {
  return ensureNativePermission('camera');
}

/** Ensures native Photos/Media runtime permission is requested before picking receipt photos. */
export function ensurePhotosPermission(): Promise<PermissionCheckOutcome> {
  return ensureNativePermission('photos');
}

/** Requests Photos runtime permission if needed and opens native Android image picker without async user-gesture loss. */
export async function pickNativeReceiptImage(): Promise<NativeReceiptPickOutcome> {
  const perm = await ensurePhotosPermission();
  if (!perm.granted) {
    return {
      cancelled: true,
      denied: true,
      permanentlyDenied: perm.permanentlyDenied,
      error: perm.permanentlyDenied
        ? 'Photos access is blocked. Open App Settings → Permissions → Photos and videos to attach receipts.'
        : 'Photos permission is needed to attach receipt images.',
    };
  }
  if (!isNativePlatform()) {
    return { cancelled: true };
  }
  try {
    const picked = await DevicePermissions.pickImage();
    if (picked.tooLarge) {
      return { cancelled: true, error: 'Image is too large (max 10 MB).' };
    }
    if (picked.cancelled || !picked.base64) {
      return { cancelled: true };
    }
    const binary = atob(picked.base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    const mimeType = picked.mimeType || 'image/jpeg';
    const fileName = picked.fileName || 'receipt.jpg';
    return { cancelled: false, file: new File([bytes], fileName, { type: mimeType }) };
  } catch {
    return { cancelled: true, error: 'Could not read selected receipt photo.' };
  }
}

/** Returns true when Firebase Cloud Messaging / APNs native configuration is present in the app binary. */
export async function isNativePushConfigured(): Promise<boolean> {
  if (!isNativePlatform()) return false;
  try {
    const res = await DevicePermissions.isPushConfigured();
    return Boolean(res.configured);
  } catch {
    // On iOS native (where DevicePermissions may not yet exist), APNs configuration is handled by iOS entitlements.
    return false;
  }
}

/** Ensures the Android notification channel exists without calling Firebase APIs. */
export async function ensureNativeNotificationChannel(): Promise<void> {
  if (!isNativePlatform()) return;
  try {
    await DevicePermissions.createNotificationChannel();
  } catch {
    // Ignore on platforms without the Android channel helper.
  }
}

/** Posts an OS-level test notification on Android when notifications permission is granted. */
export async function triggerNativeLocalTestNotification(): Promise<{
  ok: boolean;
  message: string;
}> {
  if (!isNativePlatform()) {
    return { ok: false, message: 'Native local notifications require the mobile app.' };
  }
  try {
    const res = await DevicePermissions.sendLocalTestNotification();
    return {
      ok: Boolean(res.ok),
      message:
        res.message ||
        (res.ok ? 'Test alert posted on this device.' : 'Could not post test alert.'),
    };
  } catch {
    return { ok: false, message: 'Could not display test alert on this device.' };
  }
}

/** Opens the OS application or notification settings screen for this app on native devices. */
export async function openNativeAppSettings(kind: 'app' | 'notifications' = 'app'): Promise<boolean> {
  if (!isNativePlatform()) return false;
  try {
    if (kind === 'notifications') {
      await DevicePermissions.openNotificationSettings();
    } else {
      await DevicePermissions.openAppSettings();
    }
    return true;
  } catch {
    return false;
  }
}
