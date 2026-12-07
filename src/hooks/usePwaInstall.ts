import { useState, useEffect, useCallback } from 'react';
import { isNativePlatform } from '../lib/platform';

export interface BeforeInstallPromptEvent extends Event {
  readonly platforms: string[];
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
  prompt(): Promise<void>;
}

export const PWA_DISMISS_STORAGE_KEY = 'fall_split_pwa_install_dismissed_at';
export const PWA_DISMISS_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export interface UsePwaInstallResult {
  canInstall: boolean;
  isIosInstallable: boolean;
  isIosBrowserInstallHint: boolean;
  isInstalled: boolean;
  dismissed: boolean;
  promptInstall: () => Promise<'accepted' | 'dismissed' | 'unavailable'>;
  dismiss: () => void;
}

export function detectStandalonePwa(): boolean {
  if (typeof window === 'undefined') return false;
  const mediaStandalone =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(display-mode: standalone)').matches;
  const nav = window.navigator as Navigator & { standalone?: boolean };
  return Boolean(mediaStandalone || nav.standalone === true);
}

export function detectIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return (
    /iPhone|iPad|iPod/i.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

export function detectIosSafari(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  if (!detectIosDevice()) return false;
  const ua = navigator.userAgent || '';
  return /Safari/i.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo/i.test(ua);
}

function readDismissedState(): boolean {
  if (typeof window === 'undefined' || !window.localStorage) return false;
  try {
    const raw = window.localStorage.getItem(PWA_DISMISS_STORAGE_KEY);
    if (!raw) return false;
    const dismissedAt = Number(raw);
    if (!Number.isFinite(dismissedAt) || dismissedAt <= 0) {
      window.localStorage.removeItem(PWA_DISMISS_STORAGE_KEY);
      return false;
    }
    if (Date.now() - dismissedAt >= PWA_DISMISS_COOLDOWN_MS) {
      window.localStorage.removeItem(PWA_DISMISS_STORAGE_KEY);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function usePwaInstall(): UsePwaInstallResult {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [isInstalled, setIsInstalled] = useState<boolean>(() => detectStandalonePwa());
  const [dismissed, setDismissed] = useState<boolean>(() => readDismissedState());
  const [isIos] = useState<boolean>(() => detectIosDevice());
  const [isIosSafari] = useState<boolean>(() => detectIosSafari());

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handleBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      setDeferredPrompt(event as BeforeInstallPromptEvent);
    };

    const handleAppInstalled = () => {
      setIsInstalled(true);
      setDeferredPrompt(null);
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('appinstalled', handleAppInstalled);

    const mediaQuery =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(display-mode: standalone)')
        : null;
    const handleDisplayModeChange = (event: MediaQueryListEvent) => {
      if (event.matches) {
        setIsInstalled(true);
        setDeferredPrompt(null);
      } else {
        setIsInstalled(detectStandalonePwa());
      }
    };
    mediaQuery?.addEventListener?.('change', handleDisplayModeChange);

    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
      window.removeEventListener('appinstalled', handleAppInstalled);
      mediaQuery?.removeEventListener?.('change', handleDisplayModeChange);
    };
  }, []);

  const dismiss = useCallback(() => {
    setDismissed(true);
    try {
      window.localStorage.setItem(PWA_DISMISS_STORAGE_KEY, String(Date.now()));
    } catch {
      // Ignore storage unavailability
    }
  }, []);

  const promptInstall = useCallback(async (): Promise<'accepted' | 'dismissed' | 'unavailable'> => {
    if (!deferredPrompt) return 'unavailable';
    await deferredPrompt.prompt();
    const choice = await deferredPrompt.userChoice;
    setDeferredPrompt(null);
    if (choice.outcome === 'accepted') {
      setIsInstalled(true);
    } else {
      dismiss();
    }
    return choice.outcome;
  }, [deferredPrompt, dismiss]);

  const nativeApp = isNativePlatform();
  return {
    canInstall: !nativeApp && deferredPrompt !== null && !isInstalled,
    isIosInstallable: !nativeApp && isIosSafari && !isInstalled,
    isIosBrowserInstallHint: !nativeApp && isIos && !isIosSafari && !isInstalled,
    isInstalled: nativeApp ? true : isInstalled,
    dismissed,
    promptInstall,
    dismiss,
  };
}
