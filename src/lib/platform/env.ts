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

function isLocalhostUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, '')
      .replace(/\.$/, '');
    return (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '::1' ||
      host === '0.0.0.0' ||
      /^127(?:\.\d{1,3}){3}$/.test(host)
    );
  } catch {
    return true;
  }
}

export function getConfiguredInviteOrigin(): string | undefined {
  const envUrl = (import.meta.env['VITE_APP_URL'] as string | undefined)?.trim();
  const isProdBuild = Boolean(import.meta.env.PROD);
  if (isProdBuild) {
    if (envUrl && !isLocalhostUrl(envUrl) && envUrl.startsWith('https://')) {
      return envUrl.replace(/\/+$/, '');
    }
    return isNativePlatform() ? DEFAULT_PUBLIC_APP_ORIGIN : undefined;
  }
  return envUrl ? envUrl.replace(/\/+$/, '') : undefined;
}

export function getPublicAppOrigin(): string {
  const configured = getConfiguredInviteOrigin();
  if (configured) return configured;
  if (isNativePlatform()) return DEFAULT_PUBLIC_APP_ORIGIN;
  if (typeof window !== 'undefined' && window.location?.origin) {
    return window.location.origin;
  }
  return DEFAULT_PUBLIC_APP_ORIGIN;
}
