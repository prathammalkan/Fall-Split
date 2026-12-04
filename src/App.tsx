import { lazy, Suspense, useEffect, useState } from 'react';
import { Routes, Route, Navigate, useNavigate } from 'react-router-dom';
import { useAuth, useRequireVerified } from './context/AuthContext';
import { db } from './lib/supabase';
import { isSafeRedirect } from './lib/safeRedirect';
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
const loadHomePage = () => import('./pages/app/HomePage');
const loadFriendsPage = () => import('./pages/app/FriendsPage');
const loadGroupsPage = () => import('./pages/app/GroupsPage');
const loadActivityPage = () => import('./pages/app/ActivityPage');
const loadProfilePage = () => import('./pages/app/ProfilePage');
const loadAddExpensePage = () => import('./pages/app/AddExpensePage');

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

function ServiceWorkerBridge() {
  const navigate = useNavigate();

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;

    const handleMessage = (event: MessageEvent) => {
      if (event.origin && event.origin !== window.location.origin) return;
      const payload = event.data as
        { type?: string; url?: string; notificationId?: string | null } | null | undefined;
      if (!payload || payload.type !== 'PUSH_NAVIGATE') return;

      if (payload.notificationId) {
        void Promise.resolve(
          db
            .from('notifications')
            .update({ read_at: new Date().toISOString() })
            .eq('id', payload.notificationId)
            .is('read_at', null)
        ).catch(() => {});
      }

      if (typeof payload.url === 'string' && isSafeRedirect(payload.url)) {
        navigate(payload.url);
      }
    };

    navigator.serviceWorker.addEventListener('message', handleMessage);
    return () => navigator.serviceWorker.removeEventListener('message', handleMessage);
  }, [navigate]);

  return null;
}

export default function App() {
  const { session, loading } = useAuth();
  const { ready: verifiedReady } = useRequireVerified();
  const [introDone, setIntroDone] = useState(() => {
    if (import.meta.env.MODE === 'test') return true;
    if (
      typeof window !== 'undefined' &&
      (window.location.pathname.startsWith('/auth/') ||
        window.location.pathname === '/reset-password' ||
        window.location.pathname === '/verify-email')
    ) {
      return true;
    }
    try {
      if (sessionStorage.getItem('fs_intro_shown') === '1') return true;
      // Returning users with an active local session skip the splash completely.
      for (let i = 0; i < window.localStorage.length; i += 1) {
        const key = window.localStorage.key(i);
        if (key && key.startsWith('sb-') && key.endsWith('-auth-token')) {
          return true;
        }
      }
      return false;
    } catch {
      return false;
    }
  });

  useEffect(() => {
    if (introDone) return;
    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    const timer = setTimeout(
      () => {
        try {
          sessionStorage.setItem('fs_intro_shown', '1');
        } catch {
          // Ignore storage unavailability
        }
        setIntroDone(true);
      },
      prefersReducedMotion ? 0 : 350
    );
    return () => clearTimeout(timer);
  }, [introDone]);

  // Preload primary tab chunks on idle ~1500ms after mount when network conditions permit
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
    }, 1500);

    return () => {
      window.clearTimeout(delayTimer);
      if (idleId !== null && 'cancelIdleCallback' in window) {
        (window as Window & { cancelIdleCallback: (id: number) => void }).cancelIdleCallback(
          idleId
        );
      }
    };
  }, [session, verifiedReady]);

  if (loading || !introDone) return <LoadingScreen />;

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
            <Route path="/verify-email" element={<VerifyEmailPage />} />
            <Route path="/privacy" element={<PrivacyPage />} />
            <Route path="/terms" element={<TermsPage />} />
            <Route path="/support" element={<SupportPage />} />
            <Route path="*" element={<Navigate to="/verify-email" replace />} />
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
