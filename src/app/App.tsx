import { lazy, Suspense, useEffect, type ReactNode } from 'react';
import { Navigate, Outlet, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../features/auth/AuthContext';
import { ErrorBoundary } from '../components/ui/ErrorBoundary';
import { LoadingScreen } from '../components/ui/LoadingScreen';
import { hideNativeSplash, initNativeLifecycle, registerDeepLinkNavigator } from '../lib/platform';
import { AppShell } from './AppShell';
import { ROUTES } from './routes';
import { ServiceWorkerBridge } from './ServiceWorkerBridge';

const LoginPage = lazy(() =>
  import('../features/auth/LoginPage').then((m) => ({ default: m.LoginPage }))
);
const RegisterPage = lazy(() =>
  import('../features/auth/RegisterPage').then((m) => ({ default: m.RegisterPage }))
);
const ForgotPasswordPage = lazy(() =>
  import('../features/auth/ForgotPasswordPage').then((m) => ({ default: m.ForgotPasswordPage }))
);
const ResetPasswordPage = lazy(() =>
  import('../features/auth/ResetPasswordPage').then((m) => ({ default: m.ResetPasswordPage }))
);
const VerifyEmailPage = lazy(() =>
  import('../features/auth/VerifyEmailPage').then((m) => ({ default: m.VerifyEmailPage }))
);
const AuthCallbackPage = lazy(() =>
  import('../features/auth/AuthCallbackPage').then((m) => ({ default: m.AuthCallbackPage }))
);

const PrivacyPage = lazy(() =>
  import('../features/legal/LegalPages').then((m) => ({ default: m.PrivacyPage }))
);
const TermsPage = lazy(() =>
  import('../features/legal/LegalPages').then((m) => ({ default: m.TermsPage }))
);
const SupportPage = lazy(() =>
  import('../features/legal/LegalPages').then((m) => ({ default: m.SupportPage }))
);
const NotFoundPage = lazy(() =>
  import('../features/legal/NotFoundPage').then((m) => ({ default: m.NotFoundPage }))
);

const HomePage = lazy(() =>
  import('../features/home/HomePage').then((m) => ({ default: m.HomePage }))
);
const FriendsPage = lazy(() =>
  import('../features/friends/FriendsPage').then((m) => ({ default: m.FriendsPage }))
);
const FriendDetailPage = lazy(() =>
  import('../features/friends/FriendDetailPage').then((m) => ({ default: m.FriendDetailPage }))
);
const InvitePage = lazy(() =>
  import('../features/friends/InvitePage').then((m) => ({ default: m.InvitePage }))
);
const GroupsPage = lazy(() =>
  import('../features/groups/GroupsPage').then((m) => ({ default: m.GroupsPage }))
);
const CreateGroupPage = lazy(() =>
  import('../features/groups/CreateGroupPage').then((m) => ({ default: m.CreateGroupPage }))
);
const GroupDetailPage = lazy(() =>
  import('../features/groups/GroupDetailPage').then((m) => ({ default: m.GroupDetailPage }))
);
const AddExpensePage = lazy(() =>
  import('../features/expenses/AddExpensePage').then((m) => ({ default: m.AddExpensePage }))
);
const EditExpensePage = lazy(() =>
  import('../features/expenses/EditExpensePage').then((m) => ({ default: m.EditExpensePage }))
);
const ExpenseDetailPage = lazy(() =>
  import('../features/expenses/ExpenseDetailPage').then((m) => ({ default: m.ExpenseDetailPage }))
);
const ActivityPage = lazy(() =>
  import('../features/activity/ActivityPage').then((m) => ({ default: m.ActivityPage }))
);
const NotificationsPage = lazy(() =>
  import('../features/notifications/NotificationsPage').then((m) => ({
    default: m.NotificationsPage,
  }))
);
const ProfilePage = lazy(() =>
  import('../features/profile/ProfilePage').then((m) => ({ default: m.ProfilePage }))
);

function AuthGuard() {
  const { user, emailVerified, loading } = useAuth();
  const location = useLocation();

  if (loading) return <LoadingScreen />;
  if (!user) return <Navigate to={ROUTES.login} state={{ from: location }} replace />;
  if (!emailVerified) return <Navigate to={ROUTES.verifyEmail} replace />;

  return <Outlet />;
}

function GuestOnly() {
  const { user, emailVerified, loading } = useAuth();
  if (loading) return <LoadingScreen />;
  if (user && emailVerified) return <Navigate to={ROUTES.home} replace />;
  return <Outlet />;
}

function AuthenticatedShell() {
  return (
    <AppShell>
      <Outlet />
    </AppShell>
  );
}

function RouteBoundary({ children }: { children: ReactNode }) {
  return (
    <ErrorBoundary>
      <Suspense fallback={<LoadingScreen />}>{children}</Suspense>
    </ErrorBoundary>
  );
}

/**
 * Root Fall Split router, native lifecycle coordinator, and route-level error boundaries.
 */
export default function App() {
  const { user, emailVerified, loading } = useAuth();
  const navigate = useNavigate();

  useEffect(() => {
    void initNativeLifecycle();
  }, []);

  useEffect(() => {
    return registerDeepLinkNavigator((path) => {
      navigate(path);
    });
  }, [navigate]);

  useEffect(() => {
    if (!loading) {
      void hideNativeSplash();
    }
  }, [loading]);

  // Idle-prefetch primary tab chunks after authenticated startup so tab switches are instant.
  useEffect(() => {
    if (loading || !user || !emailVerified || typeof window === 'undefined') return;
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    const prefetch = () => {
      void import('../features/friends/FriendsPage');
      void import('../features/groups/GroupsPage');
      void import('../features/expenses/AddExpensePage');
      void import('../features/profile/ProfilePage');
      void import('../features/activity/ActivityPage');
      void import('../features/friends/FriendDetailPage');
      void import('../features/groups/GroupDetailPage');
      void import('../features/expenses/ExpenseDetailPage');
    };
    if (typeof win.requestIdleCallback === 'function') {
      const id = win.requestIdleCallback(prefetch, { timeout: 2000 });
      return () => win.cancelIdleCallback?.(id);
    }
    const timer = window.setTimeout(prefetch, 800);
    return () => window.clearTimeout(timer);
  }, [emailVerified, loading, user]);

  return (
    <>
      <ServiceWorkerBridge />
      <RouteBoundary>
        <Routes>
          <Route element={<GuestOnly />}>
            <Route path={ROUTES.login} element={<LoginPage />} />
            <Route path={ROUTES.register} element={<RegisterPage />} />
            <Route path={ROUTES.forgotPassword} element={<ForgotPasswordPage />} />
          </Route>

          <Route path={ROUTES.resetPassword} element={<ResetPasswordPage />} />
          <Route path={ROUTES.verifyEmail} element={<VerifyEmailPage />} />
          <Route path={ROUTES.authCallback} element={<AuthCallbackPage />} />

          <Route path={ROUTES.privacy} element={<PrivacyPage />} />
          <Route path={ROUTES.terms} element={<TermsPage />} />
          <Route path={ROUTES.support} element={<SupportPage />} />
          <Route path="/invite/:token" element={<InvitePage />} />

          <Route element={<AuthGuard />}>
            <Route element={<AuthenticatedShell />}>
              <Route path={ROUTES.home} element={<HomePage />} />
              <Route path={ROUTES.friends} element={<FriendsPage />} />
              <Route path="/friends/:userId" element={<FriendDetailPage />} />
              <Route path={ROUTES.groups} element={<GroupsPage />} />
              <Route path={ROUTES.newGroup} element={<CreateGroupPage />} />
              <Route path="/groups/:groupId" element={<GroupDetailPage />} />
              <Route path={ROUTES.newExpense} element={<AddExpensePage />} />
              <Route path="/expenses/:expenseId" element={<ExpenseDetailPage />} />
              <Route path="/expenses/:expenseId/edit" element={<EditExpensePage />} />
              <Route path={ROUTES.activity} element={<ActivityPage />} />
              <Route path={ROUTES.notifications} element={<NotificationsPage />} />
              <Route path={ROUTES.profile} element={<ProfilePage />} />
            </Route>
          </Route>

          <Route path="*" element={<NotFoundPage />} />
        </Routes>
      </RouteBoundary>
    </>
  );
}
