import { lazy, Suspense, useEffect, useState } from 'react';
import { Routes, Route, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { BellRing, X } from 'lucide-react';
import { useAuth, useRequireVerified } from './context/AuthContext';
import { db } from './lib/supabase';
import { CacheKey, invalidateCache, invalidateLedgerCaches } from './lib/pageCache';
import { syncAppBadge, syncExistingPushSubscription } from './lib/pushNotifications';
import { isSafeRedirect, sanitizeRedirect } from './lib/safeRedirect';
import {
  hideNativeSplash,
  initNativeLifecycle,
  isNativePlatform,
  registerDeepLinkNavigator,
} from './lib/platform';
import { AppShell } from './components/layout/AppShell';
import { ErrorBoundary } from './components/ui/ErrorBoundary';
import { LoadingScreen } from './components/ui/LoadingScreen';

interface NetworkInformationLike {
  saveData?: boolean;
  effectiveType?: string;
}

function shouldPrefetchRoutes(): boolean {
  if (typeof navigator === 'undefined') return true;
  const conn = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
  if (!conn) return true;
  if (conn.saveData) return false;
  return conn.effectiveType !== '2g' && conn.effectiveType !== 'slow-2g';
}

// Lazy-loaded Legal pages
const PrivacyPage = lazy(() =>
  import('./pages/legal/LegalPages').then((m) => ({ default: m.PrivacyPage }))
);
const TermsPage = lazy(() =>
  import('./pages/legal/LegalPages').then((m) => ({ default: m.TermsPage }))
);
const SupportPage = lazy(() =>
  import('./pages/legal/LegalPages').then((m) => ({ default: m.SupportPage }))
);

// Lazy-loaded Auth pages
const LoginPage = lazy(() =>
  import('./pages/auth/LoginPage').then((m) => ({ default: m.LoginPage }))
);
const RegisterPage = lazy(() =>
  import('./pages/auth/RegisterPage').then((m) => ({ default: m.RegisterPage }))
);
const VerifyEmailPage = lazy(() =>
  import('./pages/auth/VerifyEmailPage').then((m) => ({ default: m.VerifyEmailPage }))
);
const ForgotPasswordPage = lazy(() =>
  import('./pages/auth/ForgotPasswordPage').then((m) => ({ default: m.ForgotPasswordPage }))
);
const ResetPasswordPage = lazy(() =>
  import('./pages/auth/ResetPasswordPage').then((m) => ({ default: m.ResetPasswordPage }))
);
const AuthCallbackPage = lazy(() =>
  import('./pages/auth/AuthCallbackPage').then((m) => ({ default: m.AuthCallbackPage }))
);

// Lazy-loaded App pages (primary tabs preloaded on idle when authenticated)
const loadPeoplePage = () => import('./pages/app/PeoplePage');
const loadHomePage = () => import('./pages/app/HomePage');
const loadFriendsPage = () => import('./pages/app/FriendsPage');
const loadGroupsPage = () => import('./pages/app/GroupsPage');
const loadActivityPage = () => import('./pages/app/ActivityPage');
const loadProfilePage = () => import('./pages/app/ProfilePage');
const loadAddExpensePage = () => import('./pages/app/AddExpensePage');

const PeoplePage = lazy(() => loadPeoplePage().then((m) => ({ default: m.PeoplePage })));
const HomePage = lazy(() => loadHomePage().then((m) => ({ default: m.HomePage })));
const FriendsPage = lazy(() => loadFriendsPage().then((m) => ({ default: m.FriendsPage })));
const GroupsPage = lazy(() => loadGroupsPage().then((m) => ({ default: m.GroupsPage })));
const ActivityPage = lazy(() => loadActivityPage().then((m) => ({ default: m.ActivityPage })));
const ProfilePage = lazy(() => loadProfilePage().then((m) => ({ default: m.ProfilePage })));

const GroupDetailPage = lazy(() =>
  import('./pages/app/GroupDetailPage').then((m) => ({ default: m.GroupDetailPage }))
);
const ExpenseDetailPage = lazy(() =>
  import('./pages/app/ExpenseDetailPage').then((m) => ({ default: m.ExpenseDetailPage }))
);
const AddExpensePage = lazy(() =>
  loadAddExpensePage().then((m) => ({ default: m.AddExpensePage }))
);
const EditExpensePage = lazy(() =>
  import('./pages/app/EditExpensePage').then((m) => ({ default: m.EditExpensePage }))
);
const FriendDetailPage = lazy(() =>
  import('./pages/app/FriendDetailPage').then((m) => ({ default: m.FriendDetailPage }))
);
const SettlementsPage = lazy(() =>
  import('./pages/app/SettlementsPage').then((m) => ({ default: m.SettlementsPage }))
);
const NotificationsPage = lazy(() =>
  import('./pages/app/NotificationsPage').then((m) => ({ default: m.NotificationsPage }))
);
const InvitePage = lazy(() =>
  import('./pages/app/InvitePage').then((m) => ({ default: m.InvitePage }))
);
const CreateGroupPage = lazy(() =>
  import('./pages/app/CreateGroupPage').then((m) => ({ default: m.CreateGroupPage }))
);
const NotFoundPage = lazy(() =>
  import('./pages/NotFoundPage').then((m) => ({ default: m.NotFoundPage }))
);

interface LivePushBanner {
  id: string;
  title: string;
  body: string;
  url: string;
  notificationId?: string;
}

function ServiceWorkerBridge() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const [liveToast, setLiveToast] = useState<LivePushBanner | null>(null);

  useEffect(() => {
    if (isNativePlatform() || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      return;
    }

    const markNotificationRead = (notificationId?: string | null) => {
      if (!notificationId) return;
      void Promise.resolve(
        db
          .from('notifications')
          .update({ read_at: new Date().toISOString() })
          .eq('id', notificationId)
          .is('read_at', null)
      ).catch(() => {});
    };

    const handleMessage = (event: MessageEvent) => {
      if (event.origin && event.origin !== window.location.origin) return;
      const msg = event.data as
        | {
            type?: string;
            url?: string;
            notificationId?: string | null;
            payload?: {
              title?: string;
              body?: string;
              url?: string;
              notificationId?: string;
              type?: string;
              unreadCount?: number;
            };
          }
        | null
        | undefined;
      if (!msg) return;

      if (msg.type === 'PUSH_NAVIGATE') {
        markNotificationRead(msg.notificationId);
        if (user?.id) {
          invalidateCache(user.id, CacheKey.notifications);
        }
        if (typeof msg.url === 'string' && isSafeRedirect(msg.url)) {
          navigate(sanitizeRedirect(msg.url));
        }
        return;
      }

      if (msg.type === 'PUSH_SUBSCRIPTION_CHANGED' && user?.id) {
        void syncExistingPushSubscription({ userId: user.id });
        return;
      }

      if (msg.type === 'PUSH_RECEIVED' && msg.payload) {
        if (user?.id) {
          invalidateCache(user.id, CacheKey.notifications);
          invalidateLedgerCaches(user.id);
        }
        if (typeof msg.payload.unreadCount === 'number') {
          void syncAppBadge(msg.payload.unreadCount);
        }
        window.dispatchEvent(new CustomEvent('fs:push-received', { detail: msg.payload }));
        const targetUrl = sanitizeRedirect(msg.payload.url, '/notifications');
        setLiveToast({
          id: msg.payload.notificationId || String(Date.now()),
          title: msg.payload.title || 'Fall Split alert',
          body: msg.payload.body || 'Tap to view update.',
          url: targetUrl,
          notificationId: msg.payload.notificationId,
        });
      }
    };

    navigator.serviceWorker.addEventListener('message', handleMessage);
    return () => navigator.serviceWorker.removeEventListener('message', handleMessage);
  }, [navigate, user?.id]);

  useEffect(() => {
    if (!liveToast) return;
    const timer = window.setTimeout(() => setLiveToast(null), 5500);
    return () => window.clearTimeout(timer);
  }, [liveToast]);

  // Keep existing device subscription synchronized cleanly on authenticated sessions
  useEffect(() => {
    if (isNativePlatform() || !user?.id || import.meta.env.MODE === 'test') return;
    void syncExistingPushSubscription({ userId: user.id });
  }, [user?.id]);

  if (!liveToast) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed inset-x-0 top-3 z-50 mx-auto max-w-md px-4 pt-[env(safe-area-inset-top)]"
    >
      <div className="sheet-dialog-surface flex items-start gap-3 rounded-2xl border border-[var(--surface-glass-border)] bg-[rgb(var(--color-bg-secondary)/0.95)] p-3.5 shadow-2xl backdrop-blur-2xl">
        <button
          type="button"
          onClick={() => {
            const target = liveToast.url;
            const notifId = liveToast.notificationId;
            setLiveToast(null);
            if (notifId) {
              void Promise.resolve(
                db
                  .from('notifications')
                  .update({ read_at: new Date().toISOString() })
                  .eq('id', notifId)
                  .is('read_at', null)
              ).catch(() => {});
            }
            navigate(target);
          }}
          className="flex min-w-0 flex-1 items-start gap-3 text-left"
        >
          <span className="mt-0.5 flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-xl bg-[rgb(var(--color-accent)/0.16)] text-[rgb(var(--color-accent))]">
            <BellRing size={16} aria-hidden="true" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="text-primary block truncate text-sm font-semibold">
              {liveToast.title}
            </span>
            <span className="text-secondary line-clamp-2 block text-xs">{liveToast.body}</span>
          </span>
        </button>
        <button
          type="button"
          onClick={() => setLiveToast(null)}
          className="text-muted hover:text-primary rounded-lg p-1 transition-colors"
          aria-label="Dismiss notification alert"
        >
          <X size={15} />
        </button>
      </div>
    </div>
  );
}

function RedirectToVerifyWithReturn() {
  const location = useLocation();
  const path = `${location.pathname}${location.search}`;
  const target =
    isSafeRedirect(path) && !path.startsWith('/verify-email')
      ? `/verify-email?redirect=${encodeURIComponent(path)}`
      : '/verify-email';
  return <Navigate to={target} replace />;
}

export default function App() {
  const { session, loading } = useAuth();
  const { ready: verifiedReady } = useRequireVerified();
  const navigate = useNavigate();

  useEffect(() => {
    if (import.meta.env.MODE === 'test' || !isNativePlatform()) return;
    void initNativeLifecycle();
    return registerDeepLinkNavigator((path) => navigate(path));
  }, [navigate]);

  useEffect(() => {
    if (!loading && isNativePlatform()) {
      void hideNativeSplash();
    }
  }, [loading]);

  // Preload primary tab chunks on idle cleanly when network conditions permit
  useEffect(() => {
    if (!session || !verifiedReady || import.meta.env.MODE === 'test' || !shouldPrefetchRoutes()) {
      return;
    }
    const preload = () => {
      void loadHomePage();
      void loadFriendsPage();
      void loadGroupsPage();
      void loadActivityPage();
      void loadProfilePage();
      void loadAddExpensePage();
    };
    let idleId: number | null = null;
    const delayTimer = window.setTimeout(() => {
      if ('requestIdleCallback' in window) {
        idleId = (
          window as Window & {
            requestIdleCallback: (cb: () => void, opts?: { timeout: number }) => number;
          }
        ).requestIdleCallback(preload, { timeout: 2000 });
      } else {
        preload();
      }
    }, 600);

    return () => {
      window.clearTimeout(delayTimer);
      if (idleId !== null && 'cancelIdleCallback' in window) {
        (window as Window & { cancelIdleCallback: (id: number) => void }).cancelIdleCallback(
          idleId
        );
      }
    };
  }, [session, verifiedReady]);

  if (loading) return <LoadingScreen />;

  if (!session) {
    return (
      <ErrorBoundary>
        <Suspense fallback={<LoadingScreen variant="inline" />}>
          <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route path="/register" element={<RegisterPage />} />
            <Route path="/forgot-password" element={<ForgotPasswordPage />} />
            <Route path="/reset-password" element={<ResetPasswordPage />} />
            <Route path="/verify-email" element={<VerifyEmailPage />} />
            <Route path="/auth/callback" element={<AuthCallbackPage />} />
            <Route path="/invite/:token" element={<InvitePage />} />
            <Route path="/privacy" element={<PrivacyPage />} />
            <Route path="/terms" element={<TermsPage />} />
            <Route path="/support" element={<SupportPage />} />
            <Route path="*" element={<Navigate to="/login" replace />} />
          </Routes>
        </Suspense>
      </ErrorBoundary>
    );
  }

  if (!verifiedReady) {
    return (
      <ErrorBoundary>
        <Suspense fallback={<LoadingScreen variant="inline" />}>
          <Routes>
            <Route path="/auth/callback" element={<AuthCallbackPage />} />
            <Route path="/reset-password" element={<ResetPasswordPage />} />
            <Route path="/forgot-password" element={<ForgotPasswordPage />} />
            <Route path="/verify-email" element={<VerifyEmailPage />} />
            <Route path="/privacy" element={<PrivacyPage />} />
            <Route path="/terms" element={<TermsPage />} />
            <Route path="/support" element={<SupportPage />} />
            <Route path="*" element={<RedirectToVerifyWithReturn />} />
          </Routes>
        </Suspense>
      </ErrorBoundary>
    );
  }

  return (
    <ErrorBoundary>
      <ServiceWorkerBridge />
      <Suspense fallback={<LoadingScreen variant="inline" />}>
        <Routes>
          <Route path="/login" element={<Navigate to="/" replace />} />
          <Route path="/register" element={<Navigate to="/" replace />} />
          <Route path="/auth/callback" element={<AuthCallbackPage />} />
          <Route path="/reset-password" element={<ResetPasswordPage />} />
          <Route path="/forgot-password" element={<ForgotPasswordPage />} />
          <Route path="/verify-email" element={<VerifyEmailPage />} />
          <Route
            path="*"
            element={
              <AppShell>
                <Routes>
                  <Route path="/" element={<HomePage />} />
                  <Route path="/people" element={<PeoplePage />} />
                  <Route path="/friends" element={<FriendsPage />} />
                  <Route path="/friends/:userId" element={<FriendDetailPage />} />
                  <Route path="/groups" element={<GroupsPage />} />
                  <Route path="/groups/new" element={<CreateGroupPage />} />
                  <Route path="/groups/:groupId" element={<GroupDetailPage />} />
                  <Route path="/activity" element={<ActivityPage />} />
                  <Route path="/profile" element={<ProfilePage />} />
                  <Route path="/expenses/new" element={<AddExpensePage />} />
                  <Route path="/expenses/:expenseId" element={<ExpenseDetailPage />} />
                  <Route path="/expenses/:expenseId/edit" element={<EditExpensePage />} />
                  <Route path="/settlements" element={<SettlementsPage />} />
                  <Route path="/notifications" element={<NotificationsPage />} />
                  <Route path="/invite/:token" element={<InvitePage />} />
                  <Route path="/privacy" element={<PrivacyPage />} />
                  <Route path="/terms" element={<TermsPage />} />
                  <Route path="/support" element={<SupportPage />} />
                  <Route path="*" element={<NotFoundPage />} />
                </Routes>
              </AppShell>
            }
          />
        </Routes>
      </Suspense>
    </ErrorBoundary>
  );
}
