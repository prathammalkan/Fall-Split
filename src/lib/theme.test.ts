import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyTheme,
  cleanupThemeListener,
  getThemePreference,
  initTheme,
  setThemePreference,
} from './theme';

describe('theme — on-device appearance preference', () => {
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.style.colorScheme = '';
    document.head.innerHTML =
      '<meta name="theme-color" content="#0a0a0a" /><meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />';
  });

  afterEach(() => {
    cleanupThemeListener();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
    vi.restoreAllMocks();
  });

  it('defaults to system preference when unset', () => {
    expect(getThemePreference()).toBe('system');
    expect(initTheme()).toBe('system');
    expect(document.documentElement.getAttribute('data-theme')).toBeNull();
  });

  it('persists and applies dark and light themes locally including theme-color meta', () => {
    setThemePreference('dark');
    expect(getThemePreference()).toBe('dark');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(document.querySelector('meta[name="theme-color"]')?.getAttribute('content')).toBe(
      '#0a0a0a'
    );

    setThemePreference('light');
    expect(getThemePreference()).toBe('light');
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(document.querySelector('meta[name="theme-color"]')?.getAttribute('content')).toBe(
      '#ffffff'
    );

    setThemePreference('system');
    expect(getThemePreference()).toBe('system');
    expect(document.documentElement.getAttribute('data-theme')).toBeNull();
  });

  it('ignores invalid stored theme values', () => {
    localStorage.setItem('fs_theme_preference', 'neon');
    expect(getThemePreference()).toBe('system');
    applyTheme('system');
    expect(document.documentElement.getAttribute('data-theme')).toBeNull();
  });

  it('updates theme-color live when OS color scheme changes while preference is system', () => {
    let darkMatches = false;
    const listeners = new Set<() => void>();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation(() => ({
        get matches() {
          return darkMatches;
        },
        addEventListener: (_event: string, listener: () => void) => {
          listeners.add(listener);
        },
        removeEventListener: (_event: string, listener: () => void) => {
          listeners.delete(listener);
        },
      })),
    });

    initTheme();
    expect(document.querySelector('meta[name="theme-color"]')?.getAttribute('content')).toBe(
      '#ffffff'
    );

    darkMatches = true;
    for (const listener of listeners) {
      listener();
    }
    expect(document.querySelector('meta[name="theme-color"]')?.getAttribute('content')).toBe(
      '#0a0a0a'
    );

    // Explicit light overrides OS changes
    setThemePreference('light');
    expect(document.querySelector('meta[name="theme-color"]')?.getAttribute('content')).toBe(
      '#ffffff'
    );
    for (const listener of listeners) {
      listener();
    }
    expect(document.querySelector('meta[name="theme-color"]')?.getAttribute('content')).toBe(
      '#ffffff'
    );
  });
});
