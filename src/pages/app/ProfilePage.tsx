import { lazy, Suspense, useEffect, useState } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import {
  LogOut,
  Bell,
  BellRing,
  ChevronRight,
  Sun,
  Moon,
  Monitor,
  Copy,
  Check,
  QrCode,
  RefreshCw,
  X,
  Wallet,
  Inbox,
  Download,
  BookUser,
  Camera,
  Image as ImageIcon,
  ShieldCheck,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { db } from '../../lib/supabase';
import { getThemePreference, setThemePreference, type ThemePreference } from '../../lib/theme';
import { isValidUpiId } from '../../lib/errorMessages';
import {
  isPushSupported,
  getNotificationPermissionState,
  isWebPushConfigured,
  resolveVapidPublicKey,
  sendTestPushNotification,
  subscribeBrowserPush,
  syncExistingPushSubscription,
  unsubscribeBrowserPush,
  type PushPermissionState,
} from '../../lib/pushNotifications';
import { useOnlineStatus } from '../../hooks/useOnlineStatus';
import { detectIosDevice, detectStandalonePwa } from '../../hooks/usePwaInstall';
import { copyTextToClipboard } from '../../lib/clipboard';
import {
  exportTextDocument,
  getDevicePermissionsSnapshot,
  hasNativePushToken,
  hasRegisteredRemotePushToken,
  isNativePlatform,
  openNativeAppSettings,
  registerNativePushNotifications,
  requestDevicePermission,
  triggerNativeLocalTestNotification,
  unregisterNativePushToken,
  type DevicePermissionKey,
  type DevicePermissionState,
  type DevicePermissionsSnapshot,
} from '../../lib/platform';
import { PageHeader } from '../../components/layout/PageHeader';
import { Avatar } from '../../components/ui/Avatar';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { Spinner } from '../../components/ui/Spinner';
import { PwaInstallCard } from '../../components/ui/PwaInstallCard';
import { SheetDialog } from '../../components/ui/SheetDialog';

const QRCode = lazy(() => import('react-qr-code'));
const ProfileEditForm = lazy(() =>
  import('./profile/ProfileEditForm').then((m) => ({ default: m.ProfileEditForm }))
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

function getNowIso(): string {
  return new Date().toISOString();
}

function isIosNonStandalone(): boolean {
  return detectIosDevice() && !detectStandalonePwa();
}

function safeGetPermissionState(): PushPermissionState {
  try {
    return getNotificationPermissionState();
  } catch {
    return 'unsupported';
  }
}

export function ProfilePage() {
  const { user, profile, refreshProfile, signOut, deleteAccount } = useAuth();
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
  const [syncingOffline, setSyncingOffline] = useState(false);
  const { isOnline, pendingCount, conflictCount, syncError, retrySync } = useOnlineStatus();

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
  const [exportingData, setExportingData] = useState(false);
  const [exportFeedback, setExportFeedback] = useState<string | null>(null);
  const [pushJustSubscribed, setPushJustSubscribed] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushFeedback, setPushFeedback] = useState<string | null>(null);
  const [devicePerms, setDevicePerms] = useState<DevicePermissionsSnapshot | null>(null);
  const [requestingPermKey, setRequestingPermKey] = useState<DevicePermissionKey | null>(null);
  const [sendingTestPush, setSendingTestPush] = useState(false);
  const [testPushFeedback, setTestPushFeedback] = useState<{ ok: boolean; message: string } | null>(
    null
  );
  const [notifPrefs, setNotifPrefs] = useState<NotificationPrefsState>(DEFAULT_NOTIFICATION_PREFS);
  const [savingPrefKey, setSavingPrefKey] = useState<keyof NotificationPrefsState | null>(null);
  const [prefFeedback, setPrefFeedback] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const refreshPermissions = async () => {
      const snapshot = await getDevicePermissionsSnapshot();
      if (cancelled) return;
      setDevicePerms(snapshot);
      if (nativeApp) {
        const mapped: PushPermissionState =
          snapshot.notifications === 'granted'
            ? 'granted'
            : snapshot.notifications === 'denied'
              ? 'denied'
              : snapshot.notifications === 'unsupported'
                ? 'unsupported'
                : 'default';
        setPermissionState(mapped);
      } else {
        setPermissionState(safeGetPermissionState());
      }
    };

    void refreshPermissions();
    const onResume = () => {
      if (document.visibilityState === 'visible') {
        void refreshPermissions();
      }
    };
    window.addEventListener('focus', refreshPermissions);
    document.addEventListener('visibilitychange', onResume);

    if (!pushSupported) {
      return () => {
        cancelled = true;
        window.removeEventListener('focus', refreshPermissions);
        document.removeEventListener('visibilitychange', onResume);
      };
    }
    if (nativeApp) {
      void Promise.resolve().then(() => {
        if (!cancelled) {
          setPushConfigured(true);
          setPushSubscribed(hasNativePushToken());
        }
      });
      return () => {
        cancelled = true;
        window.removeEventListener('focus', refreshPermissions);
        document.removeEventListener('visibilitychange', onResume);
      };
    }
    void (async () => {
      try {
        const resolvedKey = await resolveVapidPublicKey();
        if (!cancelled) {
          setPushConfigured(Boolean(resolvedKey) || isWebPushConfigured());
        }
      } catch {
        // Keep current configured state if dynamic key discovery fails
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
        if (!cancelled) {
          setPushSubscribed(false);
        }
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
        if (!db || typeof db.from !== 'function') return;
        const query = db.from('notification_preferences');
        if (!query || typeof query.select !== 'function') return;
        const { data, error: prefError } = await query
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
        // Keep safe defaults when table or mock is unavailable
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user?.id]);

  const handleExportAccountData = async () => {
    if (!user || exportingData) return;
    setExportingData(true);
    setExportFeedback(null);
    try {
      const [expRes, setRes, grpRes, frRes, guestRes] = await Promise.all([
        db
          .from('expenses')
          .select('id, title, amount_paise, currency, split_method, expense_date, category, notes, status, group_id, created_at')
          .order('expense_date', { ascending: false })
          .limit(1000),
        db
          .from('settlements')
          .select('id, payer_id, recipient_id, amount_paise, currency, status, group_id, confirmed_at, created_at')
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
        db
          .from('guest_contacts')
          .select('id, display_name, contact_hint, created_at')
          .eq('owner_id', user.id),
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
        guestContacts: guestRes.data ?? [],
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

  const handleTogglePush = async () => {
    if (!user || pushBusy || sendingTestPush) return;
    setPushBusy(true);
    setPushFeedback(null);
    setTestPushFeedback(null);
    try {
      if (nativeApp) {
        if (pushSubscribed) {
          const res = await unregisterNativePushToken();
          if (res.ok) {
            setPushSubscribed(false);
          }
          setPushFeedback(res.message);
        } else {
          const res = await registerNativePushNotifications();
          const refreshed = await getDevicePermissionsSnapshot();
          setDevicePerms(refreshed);
          setPermissionState(
            refreshed.notifications === 'granted'
              ? 'granted'
              : refreshed.notifications === 'denied'
                ? 'denied'
                : 'default'
          );
          if (res.ok) {
            setPushSubscribed(true);
            setPushJustSubscribed(true);
          }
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
        setPushJustSubscribed(isNowSubscribed);
        if (isNowSubscribed) {
          setPushConfigured(true);
        }
      }
      setPushFeedback(result.message);
    } catch {
      setPushFeedback('Could not update push notification settings on this device.');
    } finally {
      setPushBusy(false);
    }
  };

  const handleRequestDevicePermission = async (key: DevicePermissionKey) => {
    if (requestingPermKey) return;
    setRequestingPermKey(key);
    try {
      const res = await requestDevicePermission(key);
      setDevicePerms(res.snapshot);
      if (key === 'notifications') {
        if (nativeApp) {
          setPermissionState(
            res.granted ? 'granted' : res.permanentlyDenied ? 'denied' : 'default'
          );
          if (res.granted) {
            const reg = await registerNativePushNotifications();
            if (reg.ok) {
              setPushSubscribed(true);
              setPushJustSubscribed(true);
              setPushFeedback(reg.message);
            }
          }
        } else {
          setPermissionState(safeGetPermissionState());
        }
      }
    } finally {
      setRequestingPermKey(null);
    }
  };

  const handleSendTestPush = async () => {
    if (!user || sendingTestPush || pushBusy) return;
    setSendingTestPush(true);
    setTestPushFeedback(null);
    try {
      if (nativeApp) {
        const nativeRes = await triggerNativeLocalTestNotification();
        setTestPushFeedback(nativeRes);
        return;
      }
      await syncExistingPushSubscription({ userId: user.id });
      const result = await sendTestPushNotification();
      setTestPushFeedback(result);
    } catch {
      setTestPushFeedback({
        ok: false,
        message: 'Could not send a test alert right now. Please try again.',
      });
    } finally {
      setSendingTestPush(false);
    }
  };

  const canSendTestPush =
    pushSupported &&
    permissionState !== 'denied' &&
    (nativeApp
      ? permissionState === 'granted' && (pushSubscribed || pushJustSubscribed)
      : pushConfigured && (pushJustSubscribed || (permissionState === 'granted' && pushSubscribed)));

  const handleTogglePref = async (key: keyof NotificationPrefsState) => {
    if (!user || savingPrefKey) return;
    const prev = notifPrefs;
    const next: NotificationPrefsState = { ...prev, [key]: !prev[key] };
    setNotifPrefs(next);
    setSavingPrefKey(key);
    setPrefFeedback(null);
    try {
      if (!db || typeof db.from !== 'function') {
        throw new Error('Notification preferences unavailable');
      }
      const query = db.from('notification_preferences');
      if (!query || typeof query.upsert !== 'function') {
        throw new Error('Notification preferences update unavailable');
      }
      const { error: upsertError } = await query.upsert(
        {
          user_id: user.id,
          ...next,
          updated_at: getNowIso(),
        },
        { onConflict: 'user_id' }
      );
      if (upsertError) {
        setNotifPrefs(prev);
        setPrefFeedback('Could not save notification preferences. Please try again.');
      }
    } catch {
      setNotifPrefs(prev);
      setPrefFeedback('Could not save notification preferences. Please try again.');
    } finally {
      setSavingPrefKey(null);
    }
  };

  const handleCopyUpi = async () => {
    if (!profile?.upi_id) return;
    const copied = await copyTextToClipboard(profile.upi_id);
    setUpiCopied(copied);
    if (copied) {
      setTimeout(() => setUpiCopied(false), 2000);
    }
  };

  const handleSyncOffline = async () => {
    if (syncingOffline) return;
    setSyncingOffline(true);
    try {
      await retrySync();
    } finally {
      setSyncingOffline(false);
    }
  };

  const handleThemeChange = (next: ThemePreference) => {
    setThemePref(next);
    setThemePreference(next);
  };

  const handleCancel = () => {
    setError(null);
    setEditMode(false);
  };

  const iosSafariHint = !pushSupported && isIosNonStandalone();

  const handleDeleteAccount = async () => {
    setDeleting(true);
    const result = await deleteAccount();
    const delError = result.error;
    if (delError) {
      setError(delError.message);
      setDeletionBlocked(Boolean(result.partialFailure));
      setDeleting(false);
      if (!result.partialFailure) setDeleteConfirm(false);
      return;
    }
    navigate('/login', { replace: true });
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

  return (
    <div>
      <PageHeader title="Profile" />
      <div className="page-content pt-4">
        {error && <ErrorMessage message={error} />}
        {user && !profile && !deletionBlocked && (
          <ErrorMessage
            message="Your profile could not be loaded. Please try again."
            retry={() => void retryProfile()}
            retryDisabled={profileRetrying}
          />
        )}

        <div className="card-elevated mb-6 flex flex-col items-center gap-3 text-center">
          <div className="rounded-full p-1 ring-2 ring-[rgb(var(--color-accent)/0.22)]">
            <Avatar
              src={profile?.avatar_url ?? null}
              name={
                deletionBlocked ? 'Deleted User' : (profile?.display_name ?? user?.email ?? 'User')
              }
              size={68}
            />
          </div>
          <div className="text-center">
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
              onClick={() => {
                if (editMode) {
                  handleCancel();
                } else {
                  setEditMode(true);
                }
              }}
              className="btn-secondary min-h-9 px-4 py-1.5 text-xs font-semibold"
            >
              {editMode ? 'Cancel' : 'Edit profile'}
            </button>
          )}
        </div>

        {editMode && !deletionBlocked && user && profile && (
          <Suspense
            fallback={
              <div className="card mb-6 flex justify-center py-6">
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
          <div className="card mb-5">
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

        {(pendingCount > 0 || conflictCount > 0) && !deletionBlocked && (
          <div className="card mb-4 border-[rgb(var(--color-pending)/0.3)] bg-[rgb(var(--color-pending)/0.06)]">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-primary text-sm font-medium">Offline Outbox</p>
                <p className="text-muted text-xs tabular-nums">
                  {pendingCount > 0
                    ? `${pendingCount} queued ${pendingCount === 1 ? 'change' : 'changes'}`
                    : 'No queued retries'}
                  {conflictCount > 0
                    ? ` · ${conflictCount} ${conflictCount === 1 ? 'item needs' : 'items need'} attention`
                    : ''}
                  {!isOnline ? ' · Offline' : ''}
                </p>
                {syncError && (
                  <p className="mt-1 text-xs text-[rgb(var(--color-negative))]">{syncError}</p>
                )}
              </div>
              <div className="flex flex-shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => window.dispatchEvent(new CustomEvent('fs:open-outbox-inspector'))}
                  className="btn-secondary min-h-9 px-3 py-1.5 text-xs"
                >
                  <Inbox size={14} aria-hidden="true" />
                  Inspect
                </button>
                {pendingCount > 0 && (
                  <button
                    type="button"
                    disabled={!isOnline || syncingOffline}
                    onClick={() => void handleSyncOffline()}
                    className="btn-primary min-h-9 px-3 py-1.5 text-xs"
                  >
                    <RefreshCw
                      size={14}
                      className={syncingOffline ? 'animate-spin' : ''}
                      aria-hidden="true"
                    />
                    {syncingOffline ? 'Syncing…' : 'Sync now'}
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {!deletionBlocked && !nativeApp && <PwaInstallCard variant="card" />}

        {!deletionBlocked && (
          <div className="card mb-4 overflow-hidden p-0">
            <Link to="/notifications" className="fs-list-item">
              <Bell size={18} className="text-muted" />
              <span className="text-primary flex-1 text-sm font-medium">Notifications</span>
              <ChevronRight size={16} className="text-muted" />
            </Link>
          </div>
        )}

        {!deletionBlocked && user && (
          <section className="mb-5 space-y-2" aria-label="Notifications and Web Push">
            <div className="flex items-center justify-between px-1">
              <p className="section-title">Alerts &amp; Push</p>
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
                  <p className="text-primary text-sm font-semibold">
                    {nativeApp ? 'Notifications & Device Push' : 'Notifications & Web Push'}
                  </p>
                  <p className="text-muted mt-0.5 text-xs leading-relaxed">
                    {iosSafariHint
                      ? 'On iPhone/iPad, tap Share → Add to Home Screen first to enable background alerts'
                      : !pushSupported
                        ? 'Browser push is unavailable here'
                        : !pushConfigured
                          ? 'Web push key not configured'
                          : permissionState === 'denied'
                            ? nativeApp
                              ? 'Blocked in Android settings'
                              : 'Blocked in browser settings'
                            : pushSubscribed
                              ? nativeApp && !hasRegisteredRemotePushToken()
                                ? 'OS alerts active on this device (foreground & local alerts ready)'
                                : 'Push alerts active on this device'
                              : nativeApp
                                ? 'Enable device notifications below for system alerts'
                                : 'Enable device push below to receive alerts when Fall Split is closed'}
                  </p>
                </div>
              </div>

              {pushSupported && (nativeApp || (pushConfigured && permissionState !== 'denied')) && (
                <div className="space-y-2">
                  <button
                    type="button"
                    onClick={() => void handleTogglePush()}
                    disabled={pushBusy || sendingTestPush}
                    className={
                      pushSubscribed
                        ? 'btn-secondary w-full rounded-xl text-xs'
                        : 'btn-primary w-full rounded-xl text-xs'
                    }
                  >
                    {pushBusy ? <Spinner size={15} /> : null}
                    {pushBusy
                      ? 'Updating push settings…'
                      : nativeApp
                        ? pushSubscribed
                          ? 'Disable push on this device'
                          : 'Enable device notifications'
                        : pushSubscribed
                          ? 'Disable push on this device'
                          : 'Enable push on this device'}
                  </button>

                  {canSendTestPush && (
                    <button
                      type="button"
                      onClick={() => void handleSendTestPush()}
                      disabled={sendingTestPush || pushBusy}
                      className="btn-secondary w-full rounded-xl text-xs"
                    >
                      {sendingTestPush ? <Spinner size={15} /> : null}
                      {sendingTestPush ? 'Sending test alert…' : 'Send test alert'}
                    </button>
                  )}
                </div>
              )}

              {pushFeedback && <p className="text-secondary text-xs">{pushFeedback}</p>}
              {nativeApp && permissionState === 'denied' && (
                <button
                  type="button"
                  onClick={() => void openNativeAppSettings('notifications')}
                  className="btn-secondary w-full rounded-xl text-xs"
                >
                  Open Notification Settings
                </button>
              )}
              {testPushFeedback && (
                <p
                  role="status"
                  className={`text-xs ${
                    testPushFeedback.ok
                      ? 'text-[rgb(var(--color-positive))]'
                      : 'text-[rgb(var(--color-negative))]'
                  }`}
                >
                  {testPushFeedback.message}
                </p>
              )}

              <div className="space-y-1 border-t border-[var(--surface-glass-border)] pt-3">
                <p className="section-title mb-2">Alert categories</p>
                <div className="divide-y divide-[var(--surface-glass-border)]">
                  {(
                    [
                      {
                        key: 'push_enabled',
                        label: 'OS background alerts',
                        description: nativeApp
                          ? 'Master switch for push alerts when app is closed'
                          : 'Master switch for web push alerts when app is closed',
                      },
                      {
                        key: 'expense_notifications',
                        label: 'Expense alerts',
                        description: 'New expenses, edits, and split updates',
                      },
                      {
                        key: 'settlement_notifications',
                        label: 'Settlement alerts',
                        description: 'Payments and settled balances',
                      },
                      {
                        key: 'friend_notifications',
                        label: 'Friend activity alerts',
                        description: 'Friend requests and new invite connections',
                      },
                      {
                        key: 'reminder_enabled',
                        label: 'Payment reminders',
                        description: 'Friendly nudges from friends to settle up',
                      },
                    ] as const
                  ).map(({ key, label, description }) => {
                    const enabled = notifPrefs[key];
                    const isSaving = savingPrefKey === key;
                    return (
                      <div key={key} className="flex items-center justify-between gap-3 py-2.5">
                        <div className="min-w-0">
                          <p className="text-primary text-sm font-medium">{label}</p>
                          <p className="text-muted text-xs">{description}</p>
                        </div>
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

        {!deletionBlocked && user && (
          <section className="mb-5 space-y-2" aria-label="Device permissions">
            <div className="flex items-center justify-between px-1">
              <p className="section-title">Device permissions</p>
              <span className="text-muted text-[11px]">
                {nativeApp ? 'Android OS access' : 'Browser access'}
              </span>
            </div>
            <div className="card divide-y divide-[var(--surface-glass-border)] overflow-hidden p-0">
              {(
                [
                  {
                    key: 'notifications',
                    label: 'Notifications',
                    description: 'Alerts for expenses, reminders, and settlements',
                    icon: Bell,
                  },
                  {
                    key: 'contacts',
                    label: 'Contacts',
                    description: 'Match friends securely from your phonebook',
                    icon: BookUser,
                  },
                  {
                    key: 'camera',
                    label: 'Camera',
                    description: 'Scan friend and group QR invitations',
                    icon: Camera,
                  },
                  {
                    key: 'photos',
                    label: 'Photos & media',
                    description: 'Attach receipt images when logging bills',
                    icon: ImageIcon,
                  },
                ] as const
              ).map(({ key, label, description, icon: Icon }) => {
                const state: DevicePermissionState = devicePerms?.[key] ?? 'prompt';
                const canRequest =
                  nativeApp
                    ? state === 'prompt' || state === 'prompt-with-rationale'
                    : key === 'notifications' && state === 'prompt';
                const badgeText =
                  state === 'granted'
                    ? 'Allowed'
                    : state === 'denied'
                      ? 'Blocked'
                      : state === 'unsupported'
                        ? nativeApp
                          ? 'Unavailable'
                          : 'App only'
                        : 'Ask on tap';
                return (
                  <div key={key} className="flex items-center justify-between gap-3 px-4 py-3">
                    <div className="flex min-w-0 items-center gap-3">
                      <div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-xl bg-[rgb(var(--color-accent)/0.1)]">
                        <Icon
                          size={15}
                          className="text-[rgb(var(--color-accent-text))]"
                          aria-hidden="true"
                        />
                      </div>
                      <div className="min-w-0">
                        <p className="text-primary text-sm font-medium">{label}</p>
                        <p className="text-muted truncate text-[11px]">{description}</p>
                      </div>
                    </div>
                    <div className="flex flex-shrink-0 items-center gap-2">
                      {state === 'granted' ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-[rgb(var(--color-positive)/0.14)] px-2.5 py-1 text-[11px] font-semibold text-[rgb(var(--color-positive))]">
                          <ShieldCheck size={12} aria-hidden="true" />
                          Allowed
                        </span>
                      ) : canRequest ? (
                        <button
                          type="button"
                          disabled={requestingPermKey === key}
                          onClick={() => void handleRequestDevicePermission(key)}
                          className="btn-secondary min-h-8 rounded-full px-3 py-1 text-xs"
                        >
                          {requestingPermKey === key ? 'Asking…' : 'Allow'}
                        </button>
                      ) : state === 'denied' && nativeApp ? (
                        <button
                          type="button"
                          onClick={() =>
                            void openNativeAppSettings(
                              key === 'notifications' ? 'notifications' : 'app'
                            )
                          }
                          className="btn-secondary min-h-8 rounded-full px-3 py-1 text-xs text-[rgb(var(--color-negative))]"
                        >
                          Settings
                        </button>
                      ) : (
                        <span className="bg-tertiary text-secondary rounded-full px-2.5 py-1 text-[11px] font-medium">
                          {badgeText}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        <section className="mb-5 space-y-2" aria-label="Appearance settings">
          <div className="flex items-center justify-between px-1">
            <p className="section-title">Appearance</p>
            <span className="text-muted text-[11px]">Saved on this device</span>
          </div>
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
          <section className="mb-5 space-y-2" aria-label="Data and Account">
            <p className="section-title px-1">Data &amp; Legal</p>
            <div className="card overflow-hidden p-0">
              <div className="flex items-center justify-between gap-3 border-b border-[var(--surface-glass-border)] px-4 py-3.5">
                <div className="min-w-0 flex-1">
                  <p className="text-primary text-sm font-medium">Data &amp; Account</p>
                  <p className="text-muted text-xs">
                    Download your ledger and profile as JSON
                  </p>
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
                  {exportingData ? 'Exporting…' : 'Export data'}
                </button>
              </div>
              {exportFeedback && (
                <p className="text-secondary border-b border-[var(--surface-glass-border)] px-4 py-2 text-xs" role="status">
                  {exportFeedback}
                </p>
              )}
              <nav aria-label="Legal and support">
                <Link className="fs-list-item justify-between" to="/privacy">
                  <span className="text-primary text-sm font-medium">Privacy Policy</span>
                  <ChevronRight size={16} className="text-muted/70" aria-hidden="true" />
                </Link>
                <Link className="fs-list-item justify-between" to="/terms">
                  <span className="text-primary text-sm font-medium">Terms</span>
                  <ChevronRight size={16} className="text-muted/70" aria-hidden="true" />
                </Link>
                <Link className="fs-list-item justify-between" to="/support">
                  <span className="text-primary text-sm font-medium">Support</span>
                  <ChevronRight size={16} className="text-muted/70" aria-hidden="true" />
                </Link>
              </nav>
            </div>
          </section>
        )}

        <button onClick={() => void signOut()} className="btn-secondary mb-3 w-full rounded-2xl">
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

      {deleteConfirm && !deletionBlocked && (
        <SheetDialog
          title="Delete your account?"
          role="alertdialog"
          onClose={() => {
            if (!deleting) setDeleteConfirm(false);
          }}
        >
          <div className="p-5">
            <h2 className="text-primary mb-2 text-lg font-bold">Delete your account?</h2>
            <p className="text-muted mb-5 text-sm leading-relaxed">
              This removes your profile details, closes active memberships, clears pending offline
              expenses on this device, and deletes your sign-in identity. Shared expenses,
              settlements, and audit history remain attributed to a deleted-user profile so other
              participants’ balances stay correct.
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
        <SheetDialog title="Your UPI QR code" onClose={() => setShowUpiQr(false)}>
          <div className="space-y-4 p-5 text-center">
            <div className="flex items-start justify-between gap-2 text-left">
              <div>
                <p className="text-xs font-medium tracking-[0.16em] text-[rgb(var(--color-accent))] uppercase">
                  Receive via UPI
                </p>
                <h2 className="text-primary mt-1 text-lg font-semibold">
                  {profile.display_name || 'Your UPI QR'}
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setShowUpiQr(false)}
                className="btn-ghost rounded-full p-1.5"
                aria-label="Close UPI QR code"
              >
                <X size={18} aria-hidden="true" />
              </button>
            </div>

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
