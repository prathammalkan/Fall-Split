import { useEffect } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@supabase/supabase-js';
import { AuthProvider, useAuth, useRequireVerified } from './AuthContext';
import { db, supabase } from '../lib/supabase';
import { CacheKey, readCache, writeCache } from '../lib/pageCache';
import * as pushNotifications from '../lib/pushNotifications';
import { checkRateLimit, consumeRateLimit, RATE_LIMITS } from '../lib/rateLimiter';

function StateProbe() {
  const { user, profile, loading, accountDeactivated } = useAuth();
  if (loading) return <div>loading</div>;
  return (
    <div>
      <span>
        {user?.id ?? 'signed-out'}:{profile?.display_name ?? 'no-profile'}
      </span>
      {accountDeactivated && <span>account-deactivated</span>}
    </div>
  );
}

function makeSession(userId: string): Session {
  return {
    access_token: 'test-access-token',
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: 4_000_000_000,
    refresh_token: 'test-refresh-token',
    user: {
      id: userId,
      app_metadata: {},
      user_metadata: {},
      aud: 'authenticated',
      created_at: '2026-01-01T00:00:00.000Z',
      email: 'person@example.test',
      email_confirmed_at: '2026-01-01T00:00:00.000Z',
    },
  } as Session;
}

describe('AuthProvider session transitions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('does not restore an initial session after a newer sign-out event', async () => {
    let resolveInitialSession!: (result: unknown) => void;
    vi.mocked(supabase.auth.getSession).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveInitialSession = resolve;
      }) as never
    );

    let authCallback: ((event: string, session: Session | null) => void) | undefined;
    vi.mocked(supabase.auth.onAuthStateChange).mockImplementationOnce(((callback) => {
      authCallback = callback as (event: string, session: Session | null) => void;
      return {
        data: { subscription: { unsubscribe: vi.fn() } },
      } as unknown as ReturnType<typeof supabase.auth.onAuthStateChange>;
    }) as typeof supabase.auth.onAuthStateChange);

    render(
      <AuthProvider>
        <StateProbe />
      </AuthProvider>
    );
    expect(authCallback).toBeDefined();

    await act(async () => {
      authCallback?.('SIGNED_OUT', null);
    });
    await act(async () => {
      resolveInitialSession({ data: { session: makeSession('old-user') }, error: null });
    });

    await waitFor(() => expect(screen.getByText('signed-out:no-profile')).toBeTruthy());
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('loads profiles after returning from the synchronous auth callback', async () => {
    const session = makeSession('active-user');
    let authCallback: ((event: string, session: Session | null) => void) | undefined;
    vi.mocked(supabase.auth.getSession).mockResolvedValueOnce({
      data: { session: null },
      error: null,
    } as Awaited<ReturnType<typeof supabase.auth.getSession>>);
    vi.mocked(supabase.auth.onAuthStateChange).mockImplementationOnce(((callback) => {
      authCallback = callback as (event: string, session: Session | null) => void;
      return {
        data: { subscription: { unsubscribe: vi.fn() } },
      } as unknown as ReturnType<typeof supabase.auth.onAuthStateChange>;
    }) as typeof supabase.auth.onAuthStateChange);
    vi.mocked(db.rpc).mockResolvedValueOnce({
      data: [{ id: 'active-user', display_name: 'Active User' }],
      error: null,
    } as never);

    render(
      <AuthProvider>
        <StateProbe />
      </AuthProvider>
    );
    await waitFor(() => expect(screen.getByText('signed-out:no-profile')).toBeTruthy());

    await act(async () => {
      authCallback?.('SIGNED_IN', session);
    });
    expect(screen.getByText('active-user:no-profile')).toBeTruthy();

    await waitFor(() => expect(screen.getByText('active-user:Active User')).toBeTruthy());
    expect(db.rpc).toHaveBeenCalledWith('get_profile_for_user', { p_user_id: 'active-user' });
  });

  it('delegates resendVerificationEmail to supabase.auth.resend with callback url', async () => {
    let capturedContext: ReturnType<typeof useAuth> | null = null;
    function CaptureContext() {
      const auth = useAuth();
      useEffect(() => {
        capturedContext = auth;
      }, [auth]);
      return null;
    }

    vi.mocked(supabase.auth.getSession).mockResolvedValueOnce({
      data: { session: null },
      error: null,
    } as Awaited<ReturnType<typeof supabase.auth.getSession>>);
    vi.mocked(supabase.auth.onAuthStateChange).mockReturnValueOnce({
      data: { subscription: { unsubscribe: vi.fn() } },
    } as unknown as ReturnType<typeof supabase.auth.onAuthStateChange>);
    vi.mocked(supabase.auth.resend).mockResolvedValueOnce({
      data: { user: null, session: null },
      error: null,
    } as never);

    render(
      <AuthProvider>
        <CaptureContext />
      </AuthProvider>
    );

    await waitFor(() => expect(capturedContext?.loading).toBe(false));

    let result!: { error: Error | null };
    await act(async () => {
      result = await capturedContext!.resendVerificationEmail('test@example.com', '/groups');
    });
    expect(result.error).toBeNull();
    expect(supabase.auth.resend).toHaveBeenCalledWith({
      type: 'signup',
      email: 'test@example.com',
      options: {
        emailRedirectTo: expect.stringContaining('/auth/callback?redirect=%2Fgroups'),
      },
    });
  });

  it('clears all caches and resets rate limits on transition to signed-out and on signOut()', async () => {
    const userId = 'user-to-clear';
    const session = makeSession(userId);
    let authCallback: ((event: string, session: Session | null) => void) | undefined;

    vi.mocked(supabase.auth.getSession).mockResolvedValueOnce({
      data: { session },
      error: null,
    } as Awaited<ReturnType<typeof supabase.auth.getSession>>);
    vi.mocked(supabase.auth.onAuthStateChange).mockImplementationOnce(((callback) => {
      authCallback = callback as (event: string, session: Session | null) => void;
      return {
        data: { subscription: { unsubscribe: vi.fn() } },
      } as unknown as ReturnType<typeof supabase.auth.onAuthStateChange>;
    }) as typeof supabase.auth.onAuthStateChange);
    vi.mocked(db.rpc).mockResolvedValue({
      data: [{ id: userId, display_name: 'User One' }],
      error: null,
    } as never);
    (supabase.auth as unknown as { signOut: ReturnType<typeof vi.fn> }).signOut = vi
      .fn()
      .mockResolvedValue({ error: null });

    let capturedContext: ReturnType<typeof useAuth> | null = null;
    function CaptureAuth() {
      const auth = useAuth();
      useEffect(() => {
        capturedContext = auth;
      }, [auth]);
      return <StateProbe />;
    }

    render(
      <AuthProvider>
        <CaptureAuth />
      </AuthProvider>
    );

    await waitFor(() => expect(screen.getByText(`${userId}:User One`)).toBeTruthy());

    writeCache(userId, CacheKey.homeBalances, { netPaise: 5000 });
    consumeRateLimit('authSignIn', RATE_LIMITS.authSignIn, userId);
    expect(readCache(userId, CacheKey.homeBalances).data).toEqual({ netPaise: 5000 });
    expect(checkRateLimit('authSignIn', RATE_LIMITS.authSignIn, userId).remaining).toBe(
      RATE_LIMITS.authSignIn.maxRequests - 1
    );

    await act(async () => {
      authCallback?.('SIGNED_OUT', null);
    });

    expect(readCache(userId, CacheKey.homeBalances).data).toBeNull();
    expect(checkRateLimit('authSignIn', RATE_LIMITS.authSignIn, userId).remaining).toBe(
      RATE_LIMITS.authSignIn.maxRequests
    );

    // Also verify explicit signOut() cleans up caches and rate limits
    writeCache(userId, CacheKey.friendsList, ['f1']);
    consumeRateLimit('authSignIn', RATE_LIMITS.authSignIn, userId);

    await act(async () => {
      await capturedContext!.signOut();
    });

    expect(readCache(userId, CacheKey.friendsList).data).toBeNull();
    expect(checkRateLimit('authSignIn', RATE_LIMITS.authSignIn, userId).remaining).toBe(
      RATE_LIMITS.authSignIn.maxRequests
    );
  });

  it('signs out locally and sets accountDeactivated when get_profile_for_user returns an empty array', async () => {
    const userId = 'deactivated-user-1';
    const session = makeSession(userId);
    writeCache(userId, CacheKey.homeBalances, { netPaise: 1234 });

    vi.mocked(supabase.auth.getSession).mockResolvedValueOnce({
      data: { session },
      error: null,
    } as Awaited<ReturnType<typeof supabase.auth.getSession>>);
    vi.mocked(supabase.auth.onAuthStateChange).mockReturnValueOnce({
      data: { subscription: { unsubscribe: vi.fn() } },
    } as unknown as ReturnType<typeof supabase.auth.onAuthStateChange>);
    vi.mocked(db.rpc).mockResolvedValueOnce({
      data: [],
      error: null,
    } as never);
    const signOutSpy = vi.fn().mockResolvedValue({ error: null });
    (supabase.auth as unknown as { signOut: ReturnType<typeof vi.fn> }).signOut = signOutSpy;

    render(
      <AuthProvider>
        <StateProbe />
      </AuthProvider>
    );

    await waitFor(() => expect(screen.getByText('signed-out:no-profile')).toBeTruthy());
    expect(screen.getByText('account-deactivated')).toBeTruthy();
    expect(signOutSpy).toHaveBeenCalledWith({ scope: 'local' });
    expect(readCache(userId, CacheKey.homeBalances).data).toBeNull();
  });

  it('clears React auth state even when supabase.auth.signOut rejects offline', async () => {
    const userId = 'offline-signout-user';
    const session = makeSession(userId);
    vi.mocked(supabase.auth.getSession).mockResolvedValueOnce({
      data: { session },
      error: null,
    } as Awaited<ReturnType<typeof supabase.auth.getSession>>);
    vi.mocked(supabase.auth.onAuthStateChange).mockReturnValueOnce({
      data: { subscription: { unsubscribe: vi.fn() } },
    } as unknown as ReturnType<typeof supabase.auth.onAuthStateChange>);
    vi.mocked(db.rpc).mockResolvedValueOnce({
      data: [{ id: userId, display_name: 'Offline User' }],
      error: null,
    } as never);
    const signOutSpy = vi.fn().mockRejectedValue(new Error('Network offline'));
    (supabase.auth as unknown as { signOut: ReturnType<typeof vi.fn> }).signOut = signOutSpy;

    let capturedContext: ReturnType<typeof useAuth> | null = null;
    function CaptureAuth() {
      const auth = useAuth();
      useEffect(() => {
        capturedContext = auth;
      }, [auth]);
      return <StateProbe />;
    }

    render(
      <AuthProvider>
        <CaptureAuth />
      </AuthProvider>
    );

    await waitFor(() => expect(screen.getByText(`${userId}:Offline User`)).toBeTruthy());

    await act(async () => {
      await capturedContext!.signOut();
    });

    expect(screen.getByText('signed-out:no-profile')).toBeTruthy();
    expect(signOutSpy).toHaveBeenCalledWith({ scope: 'local' });
  });

  it('preserves active rate limits on initial unauthenticated page load', async () => {
    consumeRateLimit('authSignIn', RATE_LIMITS.authSignIn, 'anon');
    expect(checkRateLimit('authSignIn', RATE_LIMITS.authSignIn, 'anon').remaining).toBe(
      RATE_LIMITS.authSignIn.maxRequests - 1
    );

    vi.mocked(supabase.auth.getSession).mockResolvedValueOnce({
      data: { session: null },
      error: null,
    } as Awaited<ReturnType<typeof supabase.auth.getSession>>);
    vi.mocked(supabase.auth.onAuthStateChange).mockReturnValueOnce({
      data: { subscription: { unsubscribe: vi.fn() } },
    } as unknown as ReturnType<typeof supabase.auth.onAuthStateChange>);

    render(
      <AuthProvider>
        <StateProbe />
      </AuthProvider>
    );

    await waitFor(() => expect(screen.getByText('signed-out:no-profile')).toBeTruthy());
    expect(checkRateLimit('authSignIn', RATE_LIMITS.authSignIn, 'anon').remaining).toBe(
      RATE_LIMITS.authSignIn.maxRequests - 1
    );
  });

  it('attempts best-effort push unsubscription before signOut() revokes the session', async () => {
    const userId = 'push-signout-user';
    const session = makeSession(userId);
    const unsubSpy = vi
      .spyOn(pushNotifications, 'unsubscribeBrowserPush')
      .mockResolvedValue({ ok: true, status: 'unsubscribed', message: 'Disabled' });

    vi.mocked(supabase.auth.getSession).mockResolvedValueOnce({
      data: { session },
      error: null,
    } as Awaited<ReturnType<typeof supabase.auth.getSession>>);
    vi.mocked(supabase.auth.onAuthStateChange).mockReturnValueOnce({
      data: { subscription: { unsubscribe: vi.fn() } },
    } as unknown as ReturnType<typeof supabase.auth.onAuthStateChange>);
    vi.mocked(db.rpc).mockResolvedValueOnce({
      data: [{ id: userId, display_name: 'Push User' }],
      error: null,
    } as never);
    const signOutSpy = vi.fn().mockResolvedValue({ error: null });
    (supabase.auth as unknown as { signOut: ReturnType<typeof vi.fn> }).signOut = signOutSpy;

    let capturedContext: ReturnType<typeof useAuth> | null = null;
    function CaptureAuth() {
      const auth = useAuth();
      useEffect(() => {
        capturedContext = auth;
      }, [auth]);
      return <StateProbe />;
    }

    render(
      <AuthProvider>
        <CaptureAuth />
      </AuthProvider>
    );

    await waitFor(() => expect(screen.getByText(`${userId}:Push User`)).toBeTruthy());

    await act(async () => {
      await capturedContext!.signOut();
    });

    expect(unsubSpy).toHaveBeenCalledTimes(1);
    expect(signOutSpy).toHaveBeenCalledTimes(1);
    expect(unsubSpy.mock.invocationCallOrder[0]).toBeLessThan(
      signOutSpy.mock.invocationCallOrder[0]!
    );
  });

  it('reports verified state accurately via useRequireVerified', async () => {
    function VerifiedProbe() {
      const { ready, loading } = useRequireVerified();
      return <span>{loading ? 'loading' : ready ? 'verified-ready' : 'not-verified'}</span>;
    }

    const unverifiedSession = makeSession('unverified-user');
    unverifiedSession.user.email_confirmed_at = undefined;

    vi.mocked(supabase.auth.getSession).mockResolvedValueOnce({
      data: { session: unverifiedSession },
      error: null,
    } as Awaited<ReturnType<typeof supabase.auth.getSession>>);
    vi.mocked(supabase.auth.onAuthStateChange).mockReturnValueOnce({
      data: { subscription: { unsubscribe: vi.fn() } },
    } as unknown as ReturnType<typeof supabase.auth.onAuthStateChange>);
    vi.mocked(db.rpc).mockResolvedValueOnce({
      data: [{ id: 'unverified-user', display_name: 'Unverified' }],
      error: null,
    } as never);

    render(
      <AuthProvider>
        <VerifiedProbe />
      </AuthProvider>
    );

    await waitFor(() => expect(screen.getByText('not-verified')).toBeTruthy());
  });
});
