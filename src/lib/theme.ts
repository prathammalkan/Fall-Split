/**
 * theme.ts — 100% on-device appearance preference (System / Light / Dark).
 *
 * Stored purely in localStorage so switching themes is instant (0ms)
 * and causes zero server-side requests.
 */

import { syncNativeStatusBar } from './platform';

export type ThemePreference = 'system' | 'light' | 'dark';

const STORAGE_KEY = 'fs_theme_preference';

export function getThemePreference(): ThemePreference {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'system') {
      return raw;
    }
  } catch {
    // Ignore unavailable storage
  }
  return 'system';
}

let activeMediaQuery: MediaQueryList | null = null;
let activeMediaListener: (() => void) | null = null;

export function applyTheme(preference: ThemePreference): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;

  if (preference === 'light' || preference === 'dark') {
    root.setAttribute('data-theme', preference);
    root.style.colorScheme = preference;
  } else {
    root.removeAttribute('data-theme');
    root.style.colorScheme = '';
  }

  const resolvedDark =
    preference === 'dark' ||
    (preference === 'system' &&
      typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(prefers-color-scheme: dark)')?.matches));

  const themeMeta = document.querySelector('meta[name="theme-color"]');
  if (themeMeta) {
    themeMeta.setAttribute('content', resolvedDark ? '#120b08' : '#fffaf4');
  }

  const statusBarMeta = document.querySelector(
    'meta[name="apple-mobile-web-app-status-bar-style"]'
  );
  if (statusBarMeta) {
    statusBarMeta.setAttribute('content', resolvedDark ? 'black-translucent' : 'default');
  }

  void syncNativeStatusBar(resolvedDark);
}

export function setThemePreference(preference: ThemePreference): void {
  try {
    if (preference === 'system') {
      localStorage.removeItem(STORAGE_KEY);
    } else {
      localStorage.setItem(STORAGE_KEY, preference);
    }
  } catch {
    // Ignore storage unavailability
  }
  applyTheme(preference);
}

export function cleanupThemeListener(): void {
  if (activeMediaQuery && activeMediaListener) {
    if (typeof activeMediaQuery.removeEventListener === 'function') {
      activeMediaQuery.removeEventListener('change', activeMediaListener);
    } else if (typeof activeMediaQuery.removeListener === 'function') {
      activeMediaQuery.removeListener(activeMediaListener);
    }
  }
  activeMediaQuery = null;
  activeMediaListener = null;
}

export function initTheme(): ThemePreference {
  const pref = getThemePreference();
  applyTheme(pref);

  cleanupThemeListener();
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    if (mediaQuery) {
      const handleChange = () => {
        if (getThemePreference() === 'system') {
          applyTheme('system');
        }
      };
      if (typeof mediaQuery.addEventListener === 'function') {
        mediaQuery.addEventListener('change', handleChange);
        activeMediaQuery = mediaQuery;
        activeMediaListener = handleChange;
      } else if (typeof mediaQuery.addListener === 'function') {
        mediaQuery.addListener(handleChange);
        activeMediaQuery = mediaQuery;
        activeMediaListener = handleChange;
      }
    }
  }

  return pref;
}
