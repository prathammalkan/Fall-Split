import { lazy, Suspense, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  Bell,
  BellRing,
  Check,
  ChevronRight,
  Copy,
  Download,
  LogOut,
  Monitor,
  Moon,
  QrCode,
  Sun,
  Wallet,
} from 'lucide-react';
import { useAuth } from '../auth/AuthContext';
import { ROUTES } from '../../app/routes';
import { PageHeader } from '../../app/PageHeader';
import { db } from '../../lib/supabase';
import { getThemePreference, setThemePreference, type ThemePreference } from '../../lib/theme';
import { isValidUpiId } from '../../lib/errorMessages';
import { copyTextToClipboard } from '../../lib/clipboard';
import {
  getNotificationPermissionState,
  isPushSupported,
  isWebPushConfigured,
  resolveVapidPublicKey,
  subscribeBrowserPush,
  syncExistingPushSubscription,
  unsubscribeBrowserPush,
  type PushPermissionState,
} from '../../lib/pushNotifications';
import { detectIosDevice, detectStandalonePwa } from '../../hooks/usePwaInstall';
import {
  exportTextDocument,
  getDevicePermissionsSnapshot,
  hasNativePushToken,
  isNativePlatform,
  openNativeAppSettings,
  registerNativePushNotifications,
  unregisterNativePushToken,
} from '../../lib/platform';
import { Avatar } from '../../components/ui/Avatar';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { Spinner } from '../../components/ui/Spinner';
import { PwaInstallCard } from '../../components/ui/PwaInstallCard';
import { SheetDialog } from '../../components/ui/SheetDialog';

const QRCode = lazy(() => import('react-qr-code'));
const ProfileEditForm = lazy(() =>
  import('./ProfileEditForm').then((m) => ({ default: m.ProfileEditForm }))
);

interface NotificationPrefsState {
  push_enabled: boolean;
  expense_notifications: boolean;
  settlement_notifications: boolean;
  friend_notifications: boolean;
  reminder_enabled: boolean;
}

const DEFAULT_NOTIFICATION_PREFS: NotificationPrefsState = {
  push_enabled: true,
  expense_notifications: true,
  settlement_notifications: true,
  friend_notifications: true,
  reminder_enabled: true,
};

function safeGetPermissionState(): PushPermissionState {
  try {
    return getNotificationPermissionState();
  } catch {
    return 'unsupported';
  }
}

export function ProfilePage() {
  const { user, profile, profileLoading, refreshProfile, signOut, deleteAccount } = useAuth();
  const navigate = useNavigate();

  const [editMode, setEditMode] = useState(false);
  const [profileRetrying, setProfileRetrying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deletionBlocked, setDeletionBlocked] = useState(false);
  const [themePref, setThemePref] = useState<ThemePreference>(() => getThemePreference());
  const [upiCopied, setUpiCopied] = useState(false);
  const [showUpiQr, setShowUpiQr] = useState(false);
  const [exportingData, setExportingData] = useState(false);
  const [exportFeedback, setExportFeedback] = useState<string | null>(null);

  const nativeApp = isNativePlatform();
  const pushSupported = nativeApp ? true : isPushSupported();
  const [pushConfigured, setPushConfigured] = useState(() => {
    if (nativeApp) return true;
    try {
      return isWebPushConfigured();
    } catch {
      return false;
    }
  });
  const [permissionState, setPermissionState] = useState<PushPermissionState>(() =>
    safeGetPermissionState()
  );
  const [pushSubscribed, setPushSubscribed] = useState(() =>
    nativeApp ? hasNativePushToken() : false
  );
  const [pushBusy, setPushBusy] = useState(false);
  const [pushFeedback, setPushFeedback] = useState<string | null>(null);
  const [notifPrefs, setNotifPrefs] = useState<NotificationPrefsState>(DEFAULT_NOTIFICATION_PREFS);
  const [savingPrefKey, setSavingPrefKey] = useState<keyof NotificationPrefsState | null>(null);
  const [prefFeedback, setPrefFeedback] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    const refreshPerms = async () => {
      if (nativeApp) {
        const snapshot = await getDevicePermissionsSnapshot();
        if (cancelled) return;
        setPermissionState(
          snapshot.notifications === 'granted'
            ? 'granted'
            : snapshot.notifications === 'denied'
              ? 'denied'
              : snapshot.notifications === 'unsupported'
                ? 'unsupported'
                : 'default'
        );
        setPushSubscribed(hasNativePushToken());
      } else {
        setPermissionState(safeGetPermissionState());
      }
    };

    void refreshPerms();
    if (!pushSupported || nativeApp) {
      return () => {
        cancelled = true;
      };
    }

    void (async () => {
      try {
        const resolvedKey = await resolveVapidPublicKey();
        if (!cancelled) {
          setPushConfigured(Boolean(resolvedKey) || isWebPushConfigured());
        }
      } catch {
        // Keep current config state
      }

      try {
        const registration = await navigator.serviceWorker.ready;
        const existingSub = await registration?.pushManager?.getSubscription();
        if (!cancelled) {
          setPushSubscribed(Boolean(existingSub));
          if (existingSub && user?.id && safeGetPermissionState() === 'granted') {
            void syncExistingPushSubscription({ userId: user.id });
          }
        }
      } catch {
        if (!cancelled) setPushSubscribed(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [nativeApp, pushSupported, user?.id]);

  useEffect(() => {
    if (!user?.id) return;
    let cancelled = false;
    void (async () => {
      try {
        const { data, error: prefError } = await db
          .from('notification_preferences')
          .select(
            'push_enabled, expense_notifications, settlement_notifications, friend_notifications, reminder_enabled'
          )
          .eq('user_id', user.id)
          .maybeSingle();
        if (!prefError && data && !cancelled) {
          const row = data as Partial<NotificationPrefsState>;
          setNotifPrefs({
            push_enabled: row.push_enabled ?? true,
            expense_notifications: row.expense_notifications ?? true,
            settlement_notifications: row.settlement_notifications ?? true,
            friend_notifications: row.friend_notifications ?? true,
            reminder_enabled: row.reminder_enabled ?? true,
          });
        }
      } catch {
        // Keep defaults
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user?.id]);

  const handleTogglePush = async () => {
    if (!user || pushBusy) return;
    setPushBusy(true);
    setPushFeedback(null);
    try {
      if (nativeApp) {
        if (pushSubscribed) {
          const res = await unregisterNativePushToken();
          if (res.ok) setPushSubscribed(false);
          setPushFeedback(res.message);
        } else {
          const res = await registerNativePushNotifications();
          if (res.ok) setPushSubscribed(true);
          setPushFeedback(res.message);
        }
        return;
      }

      const result = pushSubscribed
        ? await unsubscribeBrowserPush()
        : await subscribeBrowserPush({ userId: user.id });
      setPermissionState(safeGetPermissionState());
      if (result.ok) {
        const isNowSubscribed = result.status === 'subscribed';
        setPushSubscribed(isNowSubscribed);
        if (isNowSubscribed) setPushConfigured(true);
      }
      setPushFeedback(result.message);
    } catch {
      setPushFeedback('Could not update push notifications on this device.');
    } finally {
      setPushBusy(false);
    }
  };

  const handleTogglePref = async (key: keyof NotificationPrefsState) => {
    if (!user || savingPrefKey) return;
    const prev = notifPrefs;
    const next: NotificationPrefsState = { ...prev, [key]: !prev[key] };
    setNotifPrefs(next);
    setSavingPrefKey(key);
    setPrefFeedback(null);
    try {
      const { error: upsertError } = await db.from('notification_preferences').upsert(
        {
          user_id: user.id,
          ...next,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'user_id' }
      );
      if (upsertError) {
        setNotifPrefs(prev);
        setPrefFeedback('Could not save preference. Please try again.');
      }
    } catch {
      setNotifPrefs(prev);
      setPrefFeedback('Could not save preference. Please try again.');
    } finally {
      setSavingPrefKey(null);
    }
  };

  const handleExportAccountData = async () => {
    if (!user || exportingData) return;
    setExportingData(true);
    setExportFeedback(null);
    try {
      const [expRes, setRes, grpRes, frRes] = await Promise.all([
        db
          .from('expenses')
          .select(
            'id, title, amount_paise, currency, split_method, expense_date, category, notes, status, group_id, created_at'
          )
          .is('deleted_at', null)
          .order('expense_date', { ascending: false })
          .limit(1000),
        db
          .from('settlements')
          .select(
            'id, payer_id, recipient_id, amount_paise, currency, status, group_id, confirmed_at, created_at'
          )
          .or(`payer_id.eq.${user.id},recipient_id.eq.${user.id}`)
          .order('created_at', { ascending: false })
          .limit(500),
        db
          .from('group_members')
          .select('group_id, role, joined_at, groups(id, name, type, archived_at)')
          .eq('user_id', user.id)
          .is('removed_at', null),
        db
          .from('friend_requests')
          .select('id, sender_id, receiver_id, status, created_at')
          .or(`sender_id.eq.${user.id},receiver_id.eq.${user.id}`),
      ]);

      const payload = {
        exportedAt: new Date().toISOString(),
        account: {
          id: user.id,
          email: user.email,
          profile: profile
            ? {
                username: profile.username,
                display_name: profile.display_name,
                upi_id: profile.upi_id,
                bio: profile.bio,
              }
            : null,
        },
        notificationPreferences: notifPrefs,
        friends: frRes.data ?? [],
        groups: grpRes.data ?? [],
        expenses: expRes.data ?? [],
        settlements: setRes.data ?? [],
      };

      const today = new Date().toISOString().slice(0, 10);
      await exportTextDocument(
        `fall-split-data-${today}.json`,
        JSON.stringify(payload, null, 2),
        'application/json;charset=utf-8;'
      );
      setExportFeedback('Account data exported.');
    } catch {
      setExportFeedback('Could not export account data right now.');
    } finally {
      setExportingData(false);
    }
  };

  const handleCopyUpi = async () => {
    if (!profile?.upi_id) return;
    const copied = await copyTextToClipboard(profile.upi_id);
    setUpiCopied(copied);
    if (copied) setTimeout(() => setUpiCopied(false), 2000);
  };

  const handleThemeChange = (next: ThemePreference) => {
    setThemePref(next);
    setThemePreference(next);
  };

  const handleDeleteAccount = async () => {
    setDeleting(true);
    const result = await deleteAccount();
    if (result.error) {
      setError(result.error.message);
      setDeletionBlocked(Boolean(result.partialFailure));
      setDeleting(false);
      if (!result.partialFailure) setDeleteConfirm(false);
      return;
    }
    navigate(ROUTES.login, { replace: true });
  };

  const retryProfile = async () => {
    if (profileRetrying) return;
    setProfileRetrying(true);
    try {
      await refreshProfile();
    } finally {
      setProfileRetrying(false);
    }
  };

  const iosSafariHint = !pushSupported && detectIosDevice() && !detectStandalonePwa();

  return (
    <div>
      <PageHeader title="Account" />

      <div className="page-content space-y-5">
        {error && <ErrorMessage message={error} />}

        {user && !profile && !profileLoading && !deletionBlocked && (
          <ErrorMessage
            message="Your profile could not be loaded. Please try again."
            retry={() => void retryProfile()}
            retryDisabled={profileRetrying}
          />
        )}

        {profileLoading && !profile ? (
          <div className="card-elevated flex flex-col items-center gap-3 py-6" aria-busy="true">
            <div className="skeleton h-[68px] w-[68px] rounded-full" />
            <div className="skeleton h-5 w-36" />
            <div className="skeleton h-3.5 w-24" />
          </div>
        ) : (
          <div className="card-elevated flex flex-col items-center gap-3 text-center">
            <div className="rounded-full p-1 ring-2 ring-[rgb(var(--color-accent)/0.22)]">
              <Avatar
                src={profile?.avatar_url ?? null}
                name={
                  deletionBlocked
                    ? 'Deleted User'
                    : (profile?.display_name ?? user?.email ?? 'User')
                }
                size={68}
              />
            </div>
            <div>
              <p className="text-primary text-lg font-bold tracking-tight">
                {deletionBlocked
                  ? 'Account deactivated'
                  : (profile?.display_name ?? 'Profile unavailable')}
              </p>
              {!deletionBlocked && profile && (
                <p className="text-muted text-sm font-medium">@{profile.username}</p>
              )}
              {!deletionBlocked && profile?.bio && (
                <p className="text-secondary mt-1.5 max-w-xs text-sm leading-relaxed">
                  {profile.bio}
                </p>
              )}
            </div>
            {!deletionBlocked && profile && (
              <button
                type="button"
                onClick={() => {
                  setError(null);
                  setEditMode((v) => !v);
                }}
                className="btn-secondary min-h-9 px-4 py-1.5 text-xs font-semibold"
              >
                {editMode ? 'Cancel' : 'Edit profile'}
              </button>
            )}
          </div>
        )}

        {editMode && !deletionBlocked && user && profile && (
          <Suspense
            fallback={
              <div className="card flex justify-center py-6">
                <Spinner size={24} />
              </div>
            }
          >
            <ProfileEditForm
              userId={user.id}
              profile={profile}
              refreshProfile={refreshProfile}
              onError={setError}
              onSaved={() => setEditMode(false)}
            />
          </Suspense>
        )}

        {!deletionBlocked && profile?.upi_id && isValidUpiId(profile.upi_id) && (
          <div className="card">
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl bg-[rgb(var(--color-accent)/0.12)]">
                  <Wallet
                    size={18}
                    className="text-[rgb(var(--color-accent-text))]"
                    aria-hidden="true"
                  />
                </div>
                <div className="min-w-0">
                  <p className="text-primary text-sm font-semibold">UPI ID</p>
                  <p className="text-muted truncate font-mono text-xs">{profile.upi_id}</p>
                </div>
              </div>
              <div className="flex flex-shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleCopyUpi()}
                  className="btn-secondary min-h-9 rounded-full px-3 py-1.5 text-xs"
                  aria-label="Copy UPI ID"
                >
                  {upiCopied ? (
                    <>
                      <Check size={14} className="text-[rgb(var(--color-positive))]" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy size={14} aria-hidden="true" />
                      Copy
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setShowUpiQr(true)}
                  className="btn-secondary min-h-9 rounded-full px-3 py-1.5 text-xs"
                  aria-label="Show UPI QR code"
                >
                  <QrCode size={14} aria-hidden="true" />
                  QR
                </button>
              </div>
            </div>
          </div>
        )}

        {!deletionBlocked && !nativeApp && <PwaInstallCard variant="card" />}

        {!deletionBlocked && (
          <div className="card overflow-hidden p-0">
            <Link to={ROUTES.notifications} className="fs-list-item">
              <Bell size={18} className="text-muted" />
              <span className="text-primary flex-1 text-sm font-medium">Notification inbox</span>
              <ChevronRight size={16} className="text-muted" />
            </Link>
          </div>
        )}

        {!deletionBlocked && user && (
          <section className="space-y-2" aria-label="Push Alerts">
            <div className="flex items-center justify-between px-1">
              <p className="section-title">Push Alerts</p>
              <span
                className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                  pushSubscribed && pushSupported && pushConfigured
                    ? 'bg-[rgb(var(--color-positive)/0.14)] text-[rgb(var(--color-positive))]'
                    : 'bg-tertiary text-secondary'
                }`}
              >
                {!pushSupported
                  ? 'Unsupported'
                  : !pushConfigured
                    ? 'Unconfigured'
                    : permissionState === 'denied'
                      ? 'Blocked'
                      : pushSubscribed
                        ? 'Active'
                        : 'Off'}
              </span>
            </div>

            <div className="card space-y-4">
              <div className="flex items-start gap-3">
                <div className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-xl bg-[rgb(var(--color-accent)/0.12)]">
                  <BellRing
                    size={17}
                    className="text-[rgb(var(--color-accent-text))]"
                    aria-hidden="true"
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-primary text-sm font-semibold">Device notifications</p>
                  <p className="text-muted mt-0.5 text-xs leading-relaxed">
                    {iosSafariHint
                      ? 'On iPhone/iPad, tap Share → Add to Home Screen first to enable background alerts.'
                      : !pushSupported
                        ? 'Push notifications are unavailable in this browser.'
                        : !pushConfigured
                          ? 'Web push is not configured.'
                          : permissionState === 'denied'
                            ? 'Blocked in device or browser settings.'
                            : pushSubscribed
                              ? 'Alerts are active on this device.'
                              : 'Enable alerts for new expenses, reminders, and settlements.'}
                  </p>
                </div>
              </div>

              {pushSupported && (nativeApp || (pushConfigured && permissionState !== 'denied')) && (
                <button
                  type="button"
                  onClick={() => void handleTogglePush()}
                  disabled={pushBusy}
                  className={
                    pushSubscribed ? 'btn-secondary w-full text-xs' : 'btn-primary w-full text-xs'
                  }
                >
                  {pushBusy ? <Spinner size={15} /> : null}
                  {pushBusy
                    ? 'Updating…'
                    : pushSubscribed
                      ? 'Disable push on this device'
                      : 'Enable push on this device'}
                </button>
              )}

              {nativeApp && permissionState === 'denied' && (
                <button
                  type="button"
                  onClick={() => void openNativeAppSettings('notifications')}
                  className="btn-secondary w-full text-xs"
                >
                  Open Notification Settings
                </button>
              )}

              {pushFeedback && <p className="text-secondary text-xs">{pushFeedback}</p>}

              <div className="space-y-1 border-t border-[var(--surface-glass-border)] pt-3">
                <p className="section-title mb-2">Alert preferences</p>
                <div className="divide-y divide-[var(--surface-glass-border)]">
                  {(
                    [
                      { key: 'push_enabled', label: 'Background alerts' },
                      { key: 'expense_notifications', label: 'Expense updates' },
                      { key: 'settlement_notifications', label: 'Settlement updates' },
                      { key: 'friend_notifications', label: 'Friend requests' },
                      { key: 'reminder_enabled', label: 'Payment reminders' },
                    ] as const
                  ).map(({ key, label }) => {
                    const enabled = notifPrefs[key];
                    const isSaving = savingPrefKey === key;
                    return (
                      <div key={key} className="flex items-center justify-between gap-3 py-2.5">
                        <p className="text-primary text-sm font-medium">{label}</p>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={enabled}
                          aria-label={label}
                          disabled={isSaving}
                          onClick={() => void handleTogglePref(key)}
                          className={`relative inline-flex h-7 w-12 flex-shrink-0 items-center rounded-full transition-colors ${
                            enabled
                              ? 'bg-[rgb(var(--color-accent))]'
                              : 'bg-[rgb(var(--color-bg-tertiary))]'
                          } ${isSaving ? 'opacity-60' : ''}`}
                        >
                          <span
                            className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform ${
                              enabled ? 'translate-x-6' : 'translate-x-1'
                            }`}
                          />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>

              {prefFeedback && (
                <p className="text-xs text-[rgb(var(--color-negative))]">{prefFeedback}</p>
              )}
            </div>
          </section>
        )}

        <section className="space-y-2" aria-label="Appearance">
          <p className="section-title px-1">Appearance</p>
          <div className="card p-2">
            <div className="segmented grid-cols-3" role="group" aria-label="Theme preference">
              {(
                [
                  { value: 'system', label: 'System', icon: Monitor },
                  { value: 'light', label: 'Light', icon: Sun },
                  { value: 'dark', label: 'Dark', icon: Moon },
                ] as const
              ).map(({ value, label, icon: Icon }) => {
                const active = themePref === value;
                return (
                  <button
                    key={value}
                    type="button"
                    onClick={() => handleThemeChange(value)}
                    aria-pressed={active}
                    className={`segmented-item flex items-center justify-center gap-1.5 text-xs ${
                      active ? 'segmented-item-active' : 'text-secondary hover:text-primary'
                    }`}
                  >
                    <Icon size={14} aria-hidden="true" />
                    {label}
                  </button>
                );
              })}
            </div>
          </div>
        </section>

        {!deletionBlocked && user && (
          <section className="space-y-2" aria-label="Data and Legal">
            <p className="section-title px-1">Data &amp; Legal</p>
            <div className="card overflow-hidden p-0">
              <div className="flex items-center justify-between gap-3 border-b border-[var(--surface-glass-border)] px-4 py-3.5">
                <div className="min-w-0 flex-1">
                  <p className="text-primary text-sm font-medium">Export data</p>
                  <p className="text-muted text-xs">Download your ledger and profile as JSON</p>
                </div>
                <button
                  type="button"
                  onClick={() => void handleExportAccountData()}
                  disabled={exportingData}
                  className="btn-secondary min-h-9 flex-shrink-0 rounded-full px-3.5 py-1.5 text-xs"
                >
                  {exportingData ? (
                    <Spinner size={14} />
                  ) : (
                    <Download size={14} aria-hidden="true" />
                  )}
                  {exportingData ? 'Exporting…' : 'Export'}
                </button>
              </div>
              {exportFeedback && (
                <p
                  className="text-secondary border-b border-[var(--surface-glass-border)] px-4 py-2 text-xs"
                  role="status"
                >
                  {exportFeedback}
                </p>
              )}
              <nav aria-label="Legal and support">
                <Link className="fs-list-item justify-between" to={ROUTES.privacy}>
                  <span className="text-primary text-sm font-medium">Privacy Policy</span>
                  <ChevronRight size={16} className="text-muted/70" aria-hidden="true" />
                </Link>
                <Link className="fs-list-item justify-between" to={ROUTES.terms}>
                  <span className="text-primary text-sm font-medium">Terms</span>
                  <ChevronRight size={16} className="text-muted/70" aria-hidden="true" />
                </Link>
                <Link className="fs-list-item justify-between" to={ROUTES.support}>
                  <span className="text-primary text-sm font-medium">Support</span>
                  <ChevronRight size={16} className="text-muted/70" aria-hidden="true" />
                </Link>
              </nav>
            </div>
          </section>
        )}

        <div className="space-y-2.5 pt-1">
          <button onClick={() => void signOut()} className="btn-secondary w-full rounded-2xl">
            <LogOut size={17} />
            Sign out
          </button>

          {!deletionBlocked && (
            <button
              onClick={() => setDeleteConfirm(true)}
              className="btn-ghost w-full rounded-2xl text-sm text-[rgb(var(--color-negative))]"
            >
              Delete account
            </button>
          )}
        </div>
      </div>

      {deleteConfirm && !deletionBlocked && (
        <SheetDialog
          title="Delete your account?"
          role="alertdialog"
          onClose={() => {
            if (!deleting) setDeleteConfirm(false);
          }}
        >
          <div className="space-y-4">
            <p className="text-muted text-sm leading-relaxed">
              This removes your profile details, closes active memberships, and deletes your sign-in
              identity. Shared expenses and settlements remain attributed to a deleted-user profile
              so other participants&apos; balances stay accurate.
            </p>
            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => setDeleteConfirm(false)}
                disabled={deleting}
                className="btn-secondary flex-1"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleDeleteAccount()}
                className="btn-danger flex-1"
                disabled={deleting}
              >
                {deleting ? <Spinner size={16} /> : null}
                Delete
              </button>
            </div>
          </div>
        </SheetDialog>
      )}

      {showUpiQr && profile?.upi_id && isValidUpiId(profile.upi_id) && (
        <SheetDialog
          title={profile.display_name || 'Your UPI QR'}
          onClose={() => setShowUpiQr(false)}
        >
          <div className="space-y-4 text-center">
            <p className="text-left text-xs font-medium tracking-[0.16em] text-[rgb(var(--color-accent))] uppercase">
              Receive via UPI
            </p>

            <div className="mx-auto inline-flex rounded-2xl bg-white p-4 shadow-sm">
              <Suspense
                fallback={
                  <div className="flex h-[184px] w-[184px] items-center justify-center">
                    <Spinner size={24} />
                  </div>
                }
              >
                <QRCode
                  value={`upi://pay?pa=${encodeURIComponent(profile.upi_id)}&pn=${encodeURIComponent((profile.display_name || 'Friend').slice(0, 40))}&cu=INR`}
                  size={184}
                />
              </Suspense>
            </div>

            <p className="text-muted font-mono text-xs">{profile.upi_id}</p>

            <button
              type="button"
              onClick={() => void handleCopyUpi()}
              className="btn-secondary w-full text-xs"
            >
              {upiCopied ? (
                <>
                  <Check size={14} className="text-[rgb(var(--color-positive))]" />
                  Copied UPI ID
                </>
              ) : (
                <>
                  <Copy size={14} aria-hidden="true" />
                  Copy UPI ID
                </>
              )}
            </button>
          </div>
        </SheetDialog>
      )}
    </div>
  );
}
