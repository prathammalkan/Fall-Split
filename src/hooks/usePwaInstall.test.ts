import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PWA_DISMISS_COOLDOWN_MS, PWA_DISMISS_STORAGE_KEY, usePwaInstall } from './usePwaInstall';

describe('usePwaInstall', () => {
  const originalUserAgent = navigator.userAgent;
  const originalPlatform = navigator.platform;
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    window.localStorage.clear();
    Object.defineProperty(navigator, 'standalone', { configurable: true, value: undefined });
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value:
        'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36',
    });
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Linux armv8l' });
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
    Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
    Object.defineProperty(navigator, 'standalone', { configurable: true, value: undefined });
    window.matchMedia = originalMatchMedia;
  });

  it('captures beforeinstallprompt, triggers promptInstall, and updates state on accept', async () => {
    const { result } = renderHook(() => usePwaInstall());

    expect(result.current.canInstall).toBe(false);
    expect(result.current.isInstalled).toBe(false);
    expect(result.current.isIosInstallable).toBe(false);
    expect(result.current.dismissed).toBe(false);

    const promptMock = vi.fn().mockResolvedValue(undefined);
    const event = new Event('beforeinstallprompt', { cancelable: true });
    Object.assign(event, {
      platforms: ['web'],
      prompt: promptMock,
      userChoice: Promise.resolve({ outcome: 'accepted' as const, platform: 'web' }),
    });

    act(() => {
      window.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(true);
    expect(result.current.canInstall).toBe(true);

    let outcome: string = '';
    await act(async () => {
      outcome = await result.current.promptInstall();
    });

    expect(promptMock).toHaveBeenCalledTimes(1);
    expect(outcome).toBe('accepted');
    expect(result.current.isInstalled).toBe(true);
    expect(result.current.canInstall).toBe(false);
  });

  it('handles appinstalled event cleanly', () => {
    const { result } = renderHook(() => usePwaInstall());

    const event = new Event('beforeinstallprompt', { cancelable: true });
    Object.assign(event, {
      platforms: ['web'],
      prompt: vi.fn().mockResolvedValue(undefined),
      userChoice: Promise.resolve({ outcome: 'dismissed' as const, platform: 'web' }),
    });

    act(() => {
      window.dispatchEvent(event);
    });
    expect(result.current.canInstall).toBe(true);

    act(() => {
      window.dispatchEvent(new Event('appinstalled'));
    });

    expect(result.current.isInstalled).toBe(true);
    expect(result.current.canInstall).toBe(false);
  });

  it('detects standalone display-mode and navigator.standalone', () => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === '(display-mode: standalone)',
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));

    const { result, unmount } = renderHook(() => usePwaInstall());
    expect(result.current.isInstalled).toBe(true);
    unmount();

    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    Object.defineProperty(navigator, 'standalone', { configurable: true, value: true });

    const { result: iosResult } = renderHook(() => usePwaInstall());
    expect(iosResult.current.isInstalled).toBe(true);
  });

  it('detects iOS Safari non-standalone vs iOS Chrome and standalone iOS', () => {
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    });

    const { result: safariResult, unmount: unmountSafari } = renderHook(() => usePwaInstall());
    expect(safariResult.current.isIosInstallable).toBe(true);
    unmountSafari();

    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/120.0.0.0 Mobile/15E148 Safari/604.1',
    });

    const { result: chromeIosResult, unmount: unmountChrome } = renderHook(() => usePwaInstall());
    expect(chromeIosResult.current.isIosInstallable).toBe(false);
    expect(chromeIosResult.current.isIosBrowserInstallHint).toBe(true);
    unmountChrome();

    // iPadOS Safari reports MacIntel platform with touch points > 1
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
    });
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
    Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 5 });

    const { result: ipadResult, unmount: unmountIpad } = renderHook(() => usePwaInstall());
    expect(ipadResult.current.isIosInstallable).toBe(true);
    expect(ipadResult.current.isIosBrowserInstallHint).toBe(false);
    unmountIpad();

    Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 0 });
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Linux armv8l' });

    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    });
    Object.defineProperty(navigator, 'standalone', { configurable: true, value: true });

    const { result: installedIosResult } = renderHook(() => usePwaInstall());
    expect(installedIosResult.current.isIosInstallable).toBe(false);
    expect(installedIosResult.current.isInstalled).toBe(true);
  });

  it('persists dismiss flag with 7-day cooldown in localStorage', async () => {
    let now = 1_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    const { result, unmount } = renderHook(() => usePwaInstall());
    expect(result.current.dismissed).toBe(false);

    act(() => {
      result.current.dismiss();
    });

    expect(result.current.dismissed).toBe(true);
    expect(window.localStorage.getItem(PWA_DISMISS_STORAGE_KEY)).toBe(String(now));
    unmount();

    // Still within 7-day cooldown
    now += PWA_DISMISS_COOLDOWN_MS - 1000;
    const { result: withinCooldown, unmount: unmountCooldown } = renderHook(() => usePwaInstall());
    expect(withinCooldown.current.dismissed).toBe(true);
    unmountCooldown();

    // Past 7-day cooldown -> expires cleanly
    now += 2000;
    const { result: expired } = renderHook(() => usePwaInstall());
    expect(expired.current.dismissed).toBe(false);
    expect(window.localStorage.getItem(PWA_DISMISS_STORAGE_KEY)).toBeNull();
  });

  it('returns unavailable when promptInstall is called without a deferred prompt', async () => {
    const { result } = renderHook(() => usePwaInstall());
    let outcome: string = '';
    await act(async () => {
      outcome = await result.current.promptInstall();
    });
    expect(outcome).toBe('unavailable');
  });
});
