import { Capacitor } from '@capacitor/core';

export type AppPlatform = 'android' | 'ios' | 'web';

export const NATIVE_CUSTOM_SCHEME = 'com.fallsplit.app';
export const NATIVE_AUTH_CALLBACK_URL = `${NATIVE_CUSTOM_SCHEME}://auth/callback`;
export const NATIVE_PASSWORD_RESET_URL = `${NATIVE_CUSTOM_SCHEME}://reset-password`;
export const DEFAULT_PUBLIC_APP_ORIGIN = 'https://fall-split.vercel.app';

export function isNativePlatform(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

export function getAppPlatform(): AppPlatform {
  if (!isNativePlatform()) return 'web';
  const platform = Capacitor.getPlatform();
  if (platform === 'android' || platform === 'ios') {
    return platform;
  }
  return 'web';
}

export function isAndroidNative(): boolean {
  return getAppPlatform() === 'android';
}

export function isIosNative(): boolean {
  return getAppPlatform() === 'ios';
}

export function isUpiAppLaunchSupported(): boolean {
  const platform = getAppPlatform();
  if (platform === 'ios') return false;
  if (platform === 'android') return true;
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return !/iPhone|iPad|iPod/i.test(ua);
}

export function getPublicAppOrigin(): string {
  const envUrl = (import.meta.env['VITE_APP_URL'] as string | undefined)?.trim();
  if (envUrl) return envUrl.replace(/\/+$/, '');
  if (isNativePlatform()) return DEFAULT_PUBLIC_APP_ORIGIN;
  if (typeof window !== 'undefined' && window.location?.origin) {
    return window.location.origin;
  }
  return DEFAULT_PUBLIC_APP_ORIGIN;
}
