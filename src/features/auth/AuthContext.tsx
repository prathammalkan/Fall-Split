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
import { db, supabase } from '../../lib/supabase';
import { completeAccountDeletion } from '../../lib/accountDeletion';
import {
  CacheKey,
  MAX_PERSISTED_AGE_MS,
  clearAllCaches,
  clearCacheForUser,
  hydrateUserCacheFromIdb,
  readCache,
  writeCache,
} from '../../lib/pageCache';
import {
  clearAllOfflineMutations,
  clearOfflineMutationsForUser,
  flushOfflineMutations,
  hydrateOfflineMutations,
} from '../../lib/offlineSyncQueue';
import { syncAppBadge, unsubscribeBrowserPush } from '../../lib/pushNotifications';
import { resetRateLimits } from '../../lib/rateLimiter';
import { isSafeRedirect, sanitizeRedirect } from '../../lib/safeRedirect';
import {
  isNativePlatform,
  NATIVE_AUTH_CALLBACK_URL,
  NATIVE_PASSWORD_RESET_URL,
  startNativeGoogleOAuth,
  unregisterNativePushToken,
} from '../../lib/platform';
import { ROUTES } from '../../app/routes';
import type { Profile } from '../../types';

interface AuthState {
  session: Session | null;
  user: User | null;
  profile: Profile | null;
  loading: boolean;
  profileLoading: boolean;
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

function clearTransientUserStorage() {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem('post_auth_redirect');
      sessionStorage.removeItem('fs_reg_resend_cd');
      sessionStorage.removeItem('fs_verify_resend_cd');
      sessionStorage.removeItem('fs_cb_resend_cd');
    }
  } catch {
    // Ignore storage unavailability
  }
}

function getAuthCallbackUrl(redirectTo?: string): string {
  const baseUrl = isNativePlatform()
    ? NATIVE_AUTH_CALLBACK_URL
    : new URL(ROUTES.authCallback, window.location.origin).toString();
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
    profileLoading: false,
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
      if (resolved) {
        writeCache(userId, CacheKey.userProfile, resolved);
      }
      return resolved
        ? { status: 'active', profile: resolved }
        : { status: 'error', profile: null };
    },
    []
  );

  const enforceDeactivatedSignOut = useCallback(async () => {
    const prevId = currentUserIdRef.current;
    currentUserIdRef.current = null;
    clearAllCaches();
    if (prevId) void clearOfflineMutationsForUser(prevId);
    else void clearAllOfflineMutations();
    clearTransientUserStorage();
    resetRateLimits();
    void syncAppBadge(0);
    setState({
      session: null,
      user: null,
      profile: null,
      loading: false,
      profileLoading: false,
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
    setState((prev) => (prev.user?.id === user.id ? { ...prev, profileLoading: true } : prev));
    const result = await fetchProfileStatus(user.id);
    if (result.status === 'deactivated') {
      await enforceDeactivatedSignOut();
      return;
    }
    setState((prev) =>
      prev.user?.id === user.id
        ? {
            ...prev,
            profile: result.status === 'active' ? result.profile : prev.profile,
            profileLoading: false,
          }
        : prev
    );
  }, [enforceDeactivatedSignOut, fetchProfileStatus]);

  useEffect(() => {
    let active = true;
    let eventVersion = 0;

    const applySession = (session: Session | null, version: number) => {
      const user = session?.user ?? null;
      const emailVerified = user?.email_confirmed_at != null || user?.phone_confirmed_at != null;

      if (!user) {
        const previousUserId = currentUserIdRef.current;
        currentUserIdRef.current = null;
        clearAllCaches();
        if (previousUserId) {
          void clearOfflineMutationsForUser(previousUserId);
          resetRateLimits();
          void syncAppBadge(0);
        }
        setState((prev) => ({
          session: null,
          user: null,
          profile: null,
          loading: false,
          profileLoading: false,
          emailVerified: false,
          accountDeactivated: prev.accountDeactivated,
        }));
        return;
      }

      const previousUserId = currentUserIdRef.current;
      if (previousUserId && previousUserId !== user.id) {
        clearCacheForUser(previousUserId);
        void clearOfflineMutationsForUser(previousUserId);
        resetRateLimits();
      }
      currentUserIdRef.current = user.id;

      const cachedProfile = readCache<Profile>(
        user.id,
        CacheKey.userProfile,
        MAX_PERSISTED_AGE_MS
      ).data;

      setState((previous) => {
        const sameUser = previous.user?.id === user.id;
        const immediateProfile = sameUser ? (previous.profile ?? cachedProfile) : cachedProfile;
        return {
          session,
          user,
          profile: immediateProfile ?? null,
          loading: false,
          profileLoading: immediateProfile == null,
          emailVerified,
          accountDeactivated: false,
        };
      });

      window.setTimeout(() => {
        if (!active || version !== eventVersion) return;
        void hydrateUserCacheFromIdb(user.id);
        void hydrateOfflineMutations(user.id).then(() => {
          if (typeof navigator === 'undefined' || navigator.onLine !== false) {
            void flushOfflineMutations(user.id);
          }
        });
        void fetchProfileStatus(user.id).then((result) => {
          if (!active || version !== eventVersion) return;
          if (result.status === 'deactivated') {
            void enforceDeactivatedSignOut();
            return;
          }
          setState((previous) =>
            previous.user?.id === user.id
              ? {
                  ...previous,
                  profile: result.profile ?? previous.profile,
                  profileLoading: false,
                }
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
            profileLoading: false,
            emailVerified: false,
            accountDeactivated: false,
          });
        }
      });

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
    await Promise.race([
      Promise.all([unsubscribeBrowserPush(), unregisterNativePushToken()]),
      new Promise<void>((resolve) => {
        setTimeout(resolve, 1500);
      }),
    ]).catch(() => {});

    const prevId = currentUserIdRef.current;
    currentUserIdRef.current = null;
    clearAllCaches();
    if (prevId) void clearOfflineMutationsForUser(prevId);
    else void clearAllOfflineMutations();
    clearTransientUserStorage();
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
        profileLoading: false,
        emailVerified: false,
        accountDeactivated: false,
      });
    }
  }, []);

  const resetPassword = useCallback(async (email: string) => {
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: isNativePlatform()
        ? NATIVE_PASSWORD_RESET_URL
        : `${window.location.origin}${ROUTES.resetPassword}`,
    });
    return { error: error as Error | null };
  }, []);

  const updatePassword = useCallback(async (password: string) => {
    const { error } = await supabase.auth.updateUser({ password });
    return { error: error as Error | null };
  }, []);

  const deleteAccount = useCallback(async () => {
    const result = await completeAccountDeletion({
      anonymizeProfile: async () => {
        const { data, error } = await db.rpc('delete_account');
        if (error) return { error };
        if (data && typeof data === 'object' && 'error' in data && data.error) {
          return { error: new Error(String(data.error)) };
        }
        return { error: null };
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
        const prevId = currentUserIdRef.current;
        currentUserIdRef.current = null;
        clearAllCaches();
        if (prevId) void clearOfflineMutationsForUser(prevId);
        else void clearAllOfflineMutations();
        clearTransientUserStorage();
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
          profileLoading: false,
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
  }, [refreshProfile]);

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

// eslint-disable-next-line react-refresh/only-export-components
export function useRequireVerified(): { ready: boolean; loading: boolean } {
  const { session, emailVerified, loading } = useAuth();
  return {
    ready: !!session && emailVerified,
    loading,
  };
}
