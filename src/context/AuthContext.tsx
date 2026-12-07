import {
  createContext,
  useContext,
  useEffect,
  useState,
  useCallback,
  useRef,
  type ReactNode,
} from 'react';
import type { Session, User } from '@supabase/supabase-js';
import { FunctionsHttpError } from '@supabase/supabase-js';
import { db, supabase } from '../lib/supabase';
import { completeAccountDeletion } from '../lib/accountDeletion';
import { clearOperationsForUser } from '../lib/offlineQueue';
import { clearAllCaches, clearCacheForUser } from '../lib/pageCache';
import { syncAppBadge, unsubscribeBrowserPush } from '../lib/pushNotifications';
import { resetRateLimits } from '../lib/rateLimiter';
import { isSafeRedirect, sanitizeRedirect } from '../lib/safeRedirect';
import {
  isNativePlatform,
  NATIVE_AUTH_CALLBACK_URL,
  NATIVE_PASSWORD_RESET_URL,
  startNativeGoogleOAuth,
  unregisterNativePushToken,
} from '../lib/platform';
import type { Profile } from '../types';

interface AuthState {
  session: Session | null;
  user: User | null;
  profile: Profile | null;
  loading: boolean;
  emailVerified: boolean;
  accountDeactivated: boolean;
}

interface AuthContextValue extends AuthState {
  signInWithEmail: (email: string, password: string) => Promise<{ error: Error | null }>;
  signInWithMagicLink: (email: string, redirectTo?: string) => Promise<{ error: Error | null }>;
  signInWithGoogle: (redirectTo?: string) => Promise<{ error: Error | null }>;
  signUp: (
    email: string,
    password: string,
    displayName: string,
    redirectTo?: string
  ) => Promise<{ error: Error | null }>;
  resendVerificationEmail: (email: string, redirectTo?: string) => Promise<{ error: Error | null }>;
  signOut: () => Promise<void>;
  resetPassword: (email: string) => Promise<{ error: Error | null }>;
  updatePassword: (password: string) => Promise<{ error: Error | null }>;
  refreshProfile: () => Promise<void>;
  deleteAccount: () => Promise<{ error: Error | null; partialFailure?: boolean }>;
  clearDeactivatedNotice: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function clearTransientUserStorage(userId?: string | null) {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem('post_auth_redirect');
      sessionStorage.removeItem('fs_reg_resend_cd');
      sessionStorage.removeItem('fs_verify_resend_cd');
      sessionStorage.removeItem('fs_cb_resend_cd');
      if (userId) {
        sessionStorage.removeItem(`fs:draft:expense:${userId}`);
      }
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const key = sessionStorage.key(i);
        if (key && key.startsWith('fs:draft:expense:')) {
          sessionStorage.removeItem(key);
        }
      }
    }
  } catch {
    // Ignore storage unavailability in restricted contexts
  }
}

function getAuthCallbackUrl(redirectTo?: string): string {
  const baseUrl = isNativePlatform()
    ? NATIVE_AUTH_CALLBACK_URL
    : new URL('/auth/callback', window.location.origin).toString();
  const callback = new URL(baseUrl);
  const safe = sanitizeRedirect(redirectTo, '');
  if (safe && safe !== '/' && isSafeRedirect(safe)) {
    callback.searchParams.set('redirect', safe);
  }
  return callback.toString();
}

async function readFunctionError(error: Error | null): Promise<Error | null> {
  if (!error) return null;
  if (!(error instanceof FunctionsHttpError) || !(error.context instanceof Response)) {
    return error;
  }

  try {
    const cloned = error.context.clone();
    if (cloned.status === 404) {
      return new Error(
        'Account deletion service is unavailable. Please try again or contact support.'
      );
    }
    const payload: unknown = await cloned.json();
    if (
      typeof payload === 'object' &&
      payload !== null &&
      'error' in payload &&
      typeof payload.error === 'string'
    ) {
      return new Error(payload.error);
    }
  } catch {
    return error;
  }
  return error;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({
    session: null,
    user: null,
    profile: null,
    loading: true,
    emailVerified: false,
    accountDeactivated: false,
  });
  const currentUserIdRef = useRef<string | null>(null);

  const clearDeactivatedNotice = useCallback(() => {
    setState((prev) => (prev.accountDeactivated ? { ...prev, accountDeactivated: false } : prev));
  }, []);

  const fetchProfileStatus = useCallback(
    async (
      userId: string
    ): Promise<
      | { status: 'active'; profile: Profile }
      | { status: 'deactivated'; profile: null }
      | { status: 'error'; profile: null }
    > => {
      const { data, error } = await db.rpc('get_profile_for_user', {
        p_user_id: userId,
      });

      if (error) {
        if (import.meta.env.DEV) {
          console.error('[AuthContext] Failed to fetch profile:', error.message);
        }
        return { status: 'error', profile: null };
      }

      if (Array.isArray(data) && data.length === 0) {
        return { status: 'deactivated', profile: null };
      }

      const resolved = data?.[0] ?? null;
      return resolved
        ? { status: 'active', profile: resolved }
        : { status: 'error', profile: null };
    },
    []
  );

  const enforceDeactivatedSignOut = useCallback(async (userId: string) => {
    currentUserIdRef.current = null;
    clearAllCaches();
    clearTransientUserStorage(userId);
    resetRateLimits();
    void syncAppBadge(0);
    void clearOperationsForUser(userId).catch(() => {});
    setState({
      session: null,
      user: null,
      profile: null,
      loading: false,
      emailVerified: false,
      accountDeactivated: true,
    });
    try {
      await supabase.auth.signOut({ scope: 'local' });
    } catch {
      // Ignore local sign-out failure; React state is already cleared
    }
  }, []);

  const refreshProfile = useCallback(async () => {
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return;
    const result = await fetchProfileStatus(user.id);
    if (result.status === 'deactivated') {
      await enforceDeactivatedSignOut(user.id);
      return;
    }
    if (result.status === 'active') {
      setState((prev) => (prev.user?.id === user.id ? { ...prev, profile: result.profile } : prev));
    }
  }, [enforceDeactivatedSignOut, fetchProfileStatus]);

  useEffect(() => {
    let active = true;
    let eventVersion = 0;

    const applySession = (session: Session | null, version: number) => {
      const user = session?.user ?? null;
      const emailVerified = user?.email_confirmed_at != null || user?.phone_confirmed_at != null;

      if (!user) {
        // Clear cached pages on empty session, but only reset rate limits and badge when
        // transitioning out of an authenticated session so unauthenticated page reloads
        // cannot bypass persisted auth cooldowns.
        const previousUserId = currentUserIdRef.current;
        currentUserIdRef.current = null;
        clearAllCaches();
        if (previousUserId) {
          resetRateLimits();
          void syncAppBadge(0);
        }
        setState((prev) => ({
          session: null,
          user: null,
          profile: null,
          loading: false,
          emailVerified: false,
          accountDeactivated: prev.accountDeactivated,
        }));
        return;
      }

      const previousUserId = currentUserIdRef.current;
      if (previousUserId && previousUserId !== user.id) {
        clearCacheForUser(previousUserId);
        resetRateLimits();
      }
      currentUserIdRef.current = user.id;

      setState((previous) => ({
        session,
        user,
        profile: previous.user?.id === user.id ? previous.profile : null,
        loading: false,
        emailVerified,
        accountDeactivated: false,
      }));

      // Supabase auth callbacks run while its auth lock is held. Defer the
      // profile RPC until after the callback returns, and discard stale results
      // if a newer sign-in/sign-out event arrives first.
      window.setTimeout(() => {
        if (!active || version !== eventVersion) return;
        void fetchProfileStatus(user.id).then((result) => {
          if (!active || version !== eventVersion) return;
          if (result.status === 'deactivated') {
            void enforceDeactivatedSignOut(user.id);
            return;
          }
          setState((previous) =>
            previous.user?.id === user.id
              ? { ...previous, profile: result.profile ?? previous.profile }
              : previous
          );
        });
      }, 0);
    };

    const initialVersion = eventVersion;
    void supabase.auth
      .getSession()
      .then(({ data: { session } }) => {
        if (active && eventVersion === initialVersion) {
          applySession(session, initialVersion);
        }
      })
      .catch(() => {
        if (active && eventVersion === initialVersion) {
          const previousUserId = currentUserIdRef.current;
          currentUserIdRef.current = null;
          clearAllCaches();
          if (previousUserId) {
            resetRateLimits();
            void syncAppBadge(0);
          }
          setState({
            session: null,
            user: null,
            profile: null,
            loading: false,
            emailVerified: false,
            accountDeactivated: false,
          });
        }
      });

    // Subscribe to auth state changes
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, session) => {
      eventVersion += 1;
      applySession(session, eventVersion);
    });

    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }, [enforceDeactivatedSignOut, fetchProfileStatus]);

  const signInWithEmail = useCallback(async (email: string, password: string) => {
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    return { error: error as Error | null };
  }, []);

  const signInWithMagicLink = useCallback(async (email: string, redirectTo?: string) => {
    const { error } = await supabase.auth.signInWithOtp({
      email,
      options: {
        emailRedirectTo: getAuthCallbackUrl(redirectTo),
        shouldCreateUser: true,
      },
    });
    return { error: error as Error | null };
  }, []);

  const signInWithGoogle = useCallback(async (redirectTo?: string) => {
    if (isNativePlatform()) {
      return startNativeGoogleOAuth(redirectTo);
    }
    // Always use the current origin so the callback returns to the same domain
    // (localhost in dev, Vercel in prod). Using VITE_APP_URL here causes a
    // cross-origin mismatch that breaks the PKCE/implicit code exchange.
    const callbackUrl = getAuthCallbackUrl(redirectTo);
    const { error } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo: callbackUrl,
        queryParams: { prompt: 'select_account' },
      },
    });
    return { error: error as Error | null };
  }, []);

  const signUp = useCallback(
    async (email: string, password: string, displayName: string, redirectTo?: string) => {
      const { error } = await supabase.auth.signUp({
        email,
        password,
        options: {
          emailRedirectTo: getAuthCallbackUrl(redirectTo),
          data: { full_name: displayName },
        },
      });
      return { error: error as Error | null };
    },
    []
  );

  const resendVerificationEmail = useCallback(async (email: string, redirectTo?: string) => {
    const { error } = await supabase.auth.resend({
      type: 'signup',
      email,
      options: {
        emailRedirectTo: getAuthCallbackUrl(redirectTo),
      },
    });
    return { error: error as Error | null };
  }, []);

  const signOut = useCallback(async () => {
    // Best-effort cleanup of push tokens before revoking the JWT.
    await Promise.race([
      Promise.all([unsubscribeBrowserPush(), unregisterNativePushToken()]),
      new Promise<void>((resolve) => {
        setTimeout(resolve, 1500);
      }),
    ]).catch(() => {});

    const signingOutUserId = currentUserIdRef.current;
    currentUserIdRef.current = null;
    clearAllCaches();
    clearTransientUserStorage(signingOutUserId);
    resetRateLimits();
    void syncAppBadge(0);
    try {
      const { error } = await supabase.auth.signOut();
      if (error) {
        await supabase.auth.signOut({ scope: 'local' }).catch(() => {});
      }
    } catch {
      await supabase.auth.signOut({ scope: 'local' }).catch(() => {});
    } finally {
      setState({
        session: null,
        user: null,
        profile: null,
        loading: false,
        emailVerified: false,
        accountDeactivated: false,
      });
    }
  }, []);

  const resetPassword = useCallback(async (email: string) => {
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: isNativePlatform()
        ? NATIVE_PASSWORD_RESET_URL
        : `${window.location.origin}/reset-password`,
    });
    return { error: error as Error | null };
  }, []);

  const updatePassword = useCallback(async (password: string) => {
    const { error } = await supabase.auth.updateUser({ password });
    return { error: error as Error | null };
  }, []);

  const deleteAccount = useCallback(async () => {
    const userId = state.user?.id;
    const result = await completeAccountDeletion({
      anonymizeProfile: async () => {
        const { data, error } = await db.rpc('delete_account');
        if (error) return { error };
        if (data && typeof data === 'object' && 'error' in data && data.error) {
          return { error: new Error(String(data.error)) };
        }
        return { error: null };
      },
      clearOfflineQueue: async () => {
        if (!userId)
          return { error: new Error('Signed-in user is required to clear offline data') };
        try {
          await clearOperationsForUser(userId);
          return { error: null };
        } catch (error) {
          return {
            error:
              error instanceof Error
                ? error
                : new Error('Offline expense data could not be cleared'),
          };
        }
      },
      deleteAuthUser: async () => {
        const { error } = await supabase.functions.invoke('delete-account', { method: 'POST' });
        return { error: await readFunctionError(error as Error | null) };
      },
      signOut: async () => {
        await Promise.race([
          Promise.all([
            unsubscribeBrowserPush({ skipRemoteDelete: true }),
            unregisterNativePushToken({ skipRemoteDelete: true }),
          ]),
          new Promise<void>((resolve) => {
            setTimeout(resolve, 1500);
          }),
        ]).catch(() => {});
        const deletedUserId = currentUserIdRef.current ?? userId;
        currentUserIdRef.current = null;
        clearAllCaches();
        clearTransientUserStorage(deletedUserId);
        resetRateLimits();
        void syncAppBadge(0);
        try {
          const { error } = await supabase.auth.signOut();
          if (error) {
            await supabase.auth.signOut({ scope: 'local' });
          }
        } catch {
          await supabase.auth.signOut({ scope: 'local' }).catch(() => {});
        }
        setState({
          session: null,
          user: null,
          profile: null,
          loading: false,
          emailVerified: false,
          accountDeactivated: false,
        });
        return { error: null };
      },
    });
    if (result.partialFailure) {
      await refreshProfile();
    }
    return result;
  }, [refreshProfile, state.user?.id]);

  const value: AuthContextValue = {
    ...state,
    signInWithEmail,
    signInWithMagicLink,
    signInWithGoogle,
    signUp,
    resendVerificationEmail,
    signOut,
    resetPassword,
    updatePassword,
    refreshProfile,
    deleteAccount,
    clearDeactivatedNotice,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within an AuthProvider');
  return ctx;
}

/** Guard: returns true only if the user is authenticated AND email-verified */
// eslint-disable-next-line react-refresh/only-export-components
export function useRequireVerified(): { ready: boolean; loading: boolean } {
  const { session, emailVerified, loading } = useAuth();
  return {
    ready: !!session && emailVerified,
    loading,
  };
}
