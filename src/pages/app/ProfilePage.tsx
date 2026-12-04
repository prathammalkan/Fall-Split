import { lazy, Suspense, useEffect, useState } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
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
  unsubscribeBrowserPush,
  type PushPermissionState,
} from '../../lib/pushNotifications';
import { useOnlineStatus } from '../../hooks/useOnlineStatus';
import { PageHeader } from '../../components/layout/PageHeader';
import { Avatar } from '../../components/ui/Avatar';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { Spinner } from '../../components/ui/Spinner';
import { PwaInstallCard } from '../../components/ui/PwaInstallCard';
import { SheetDialog } from '../../components/ui/SheetDialog';

const QRCode = lazy(() => import('react-qr-code'));

const profileSchema = z.object({
  display_name: z.string().min(1, 'Name is required').max(60, 'Name too long'),
  username: z
    .string()
    .min(3, 'Min 3 characters')
    .max(30, 'Max 30 characters')
    .regex(/^[a-z0-9_]+$/, 'Only lowercase letters, numbers, underscores'),
  bio: z.string().max(160, 'Max 160 characters').optional(),
  // UPI ID must be name@provider format; empty string is allowed (clears the field)
  // Regex aligned with DB constraint: ^[a-zA-Z0-9._\-]+@[a-zA-Z0-9]+$
  upi_id: z
    .string()
    .max(50)
    .refine((v) => v === '' || /^[a-zA-Z0-9._-]+@[a-zA-Z0-9]+$/.test(v), {
      message: 'Invalid UPI ID (e.g. yourname@upi or 9999999999@paytm)',
    })
    .optional(),
});

type ProfileForm = z.infer<typeof profileSchema>;

interface NotificationPrefsState {
  expense_notifications: boolean;
  settlement_notifications: boolean;
  reminder_enabled: boolean;
}

const DEFAULT_NOTIFICATION_PREFS: NotificationPrefsState = {
  expense_notifications: true,
  settlement_notifications: true,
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
  const { user, profile, refreshProfile, signOut, deleteAccount } = useAuth();
  const navigate = useNavigate();
  const [editMode, setEditMode] = useState(false);
  const [saving, setSaving] = useState(false);
  const [profileRetrying, setProfileRetrying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deletionBlocked, setDeletionBlocked] = useState(false);
  const [themePref, setThemePref] = useState<ThemePreference>(() => getThemePreference());
  const [upiCopied, setUpiCopied] = useState(false);
  const [showUpiQr, setShowUpiQr] = useState(false);
  const [syncingOffline, setSyncingOffline] = useState(false);
  const { isOnline, pendingCount, syncError, retrySync } = useOnlineStatus();

  const pushSupported = isPushSupported();
  const [pushConfigured, setPushConfigured] = useState(() => {
    try {
      return isWebPushConfigured();
    } catch {
      return false;
    }
  });
  const [permissionState, setPermissionState] = useState<PushPermissionState>(() =>
    safeGetPermissionState()
  );
  const [pushSubscribed, setPushSubscribed] = useState(false);
  const [pushJustSubscribed, setPushJustSubscribed] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushFeedback, setPushFeedback] = useState<string | null>(null);
  const [sendingTestPush, setSendingTestPush] = useState(false);
  const [testPushFeedback, setTestPushFeedback] = useState<{ ok: boolean; message: string } | null>(
    null
  );
  const [notifPrefs, setNotifPrefs] = useState<NotificationPrefsState>(DEFAULT_NOTIFICATION_PREFS);
  const [savingPrefKey, setSavingPrefKey] = useState<keyof NotificationPrefsState | null>(null);
  const [prefFeedback, setPrefFeedback] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setPermissionState(safeGetPermissionState());
    if (!pushSupported) return;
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
  }, [pushSupported]);

  useEffect(() => {
    if (!user?.id) return;
    let cancelled = false;
    void (async () => {
      try {
        if (!db || typeof db.from !== 'function') return;
        const query = db.from('notification_preferences');
        if (!query || typeof query.select !== 'function') return;
        const { data, error: prefError } = await query
          .select('expense_notifications, settlement_notifications, reminder_enabled')
          .eq('user_id', user.id)
          .maybeSingle();
        if (!prefError && data && !cancelled) {
          const row = data as Partial<NotificationPrefsState>;
          setNotifPrefs({
            expense_notifications: row.expense_notifications ?? true,
            settlement_notifications: row.settlement_notifications ?? true,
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

  const handleTogglePush = async () => {
    if (!user || pushBusy || sendingTestPush) return;
    setPushBusy(true);
    setPushFeedback(null);
    setTestPushFeedback(null);
    try {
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

  const handleSendTestPush = async () => {
    if (!user || sendingTestPush || pushBusy) return;
    setSendingTestPush(true);
    setTestPushFeedback(null);
    try {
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
    pushConfigured &&
    permissionState !== 'denied' &&
    (pushJustSubscribed || (permissionState === 'granted' && pushSubscribed));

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
          updated_at: new Date().toISOString(),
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
    try {
      await navigator.clipboard.writeText(profile.upi_id);
      setUpiCopied(true);
      setTimeout(() => setUpiCopied(false), 2000);
    } catch {
      setUpiCopied(false);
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

  const {
    register,
    handleSubmit,
    reset,
    formState: { errors },
  } = useForm<ProfileForm>({
    resolver: zodResolver(profileSchema),
    defaultValues: {
      display_name: profile?.display_name ?? '',
      username: profile?.username ?? '',
      bio: profile?.bio ?? '',
      upi_id: profile?.upi_id ?? '',
    },
  });

  useEffect(() => {
    if (!profile || editMode) return;
    reset({
      display_name: profile.display_name,
      username: profile.username,
      bio: profile.bio ?? '',
      upi_id: profile.upi_id ?? '',
    });
  }, [profile, editMode, reset]);

  const handleCancel = () => {
    if (profile) {
      reset({
        display_name: profile.display_name,
        username: profile.username,
        bio: profile.bio ?? '',
        upi_id: profile.upi_id ?? '',
      });
    }
    setError(null);
    setEditMode(false);
  };

  const onSave = async (data: ProfileForm) => {
    if (!user || saving) return;
    setSaving(true);
    setError(null);

    const cleanDisplayName = data.display_name.trim();
    const cleanUsername = data.username.trim().toLowerCase();
    const cleanBio = data.bio?.trim() || null;
    const cleanUpiId = data.upi_id?.trim() || null;

    let writeSucceeded = false;

    try {
      const { error: updateError } = await db
        .from('profiles')
        .update({
          display_name: cleanDisplayName,
          username: cleanUsername,
          bio: cleanBio,
          upi_id: cleanUpiId,
        })
        .eq('id', user.id);

      if (updateError) {
        if (import.meta.env.DEV) {
          console.error('[ProfilePage] Profile update failed:', {
            code: updateError.code,
            message: updateError.message,
            details: updateError.details,
            hint: updateError.hint,
          });
        }

        const msg = updateError.message || '';
        const code = updateError.code || '';

        if (code === '23505' || msg.includes('unique') || msg.includes('already exists')) {
          setError('Username already taken. Please choose another.');
        } else if (code === '23514' && (msg.includes('upi_id') || msg.includes('upi_id_format'))) {
          setError('Invalid UPI ID format. Use name@bank or leave blank.');
        } else if (
          code === '23514' &&
          (msg.includes('username') || msg.includes('username_format'))
        ) {
          setError(
            'Username must be 3–30 characters with lowercase letters, numbers, or underscores.'
          );
        } else if (
          code === '23514' &&
          (msg.includes('display_name') || msg.includes('display_name_length'))
        ) {
          setError('Display name must be between 1 and 60 characters.');
        } else if (code === '42501' || msg.includes('permission denied')) {
          setError('You do not have permission to update this profile.');
        } else if (
          msg.includes('network') ||
          msg.includes('fetch') ||
          msg.includes('Failed to fetch')
        ) {
          setError('Network error. Please check your connection and try again.');
        } else {
          setError('Failed to save profile. Please check your inputs and try again.');
        }
        return;
      }

      writeSucceeded = true;

      try {
        await refreshProfile();
        setEditMode(false);
      } catch (refreshErr) {
        if (import.meta.env.DEV) {
          console.error('[ProfilePage] Profile updated but refresh failed:', refreshErr);
        }
        setError(
          'Profile changes were saved, but your view could not be refreshed. Please reload the page.'
        );
      }
    } catch (err) {
      if (import.meta.env.DEV) {
        console.error('[ProfilePage] Unexpected error during profile save:', err);
      }
      if (writeSucceeded) {
        setError(
          'Profile changes were saved, but your view could not be refreshed. Please reload the page.'
        );
      } else {
        const errMessage = err instanceof Error ? err.message : '';
        if (errMessage.includes('network') || errMessage.includes('fetch')) {
          setError('Network error. Please check your connection and try again.');
        } else {
          setError('An unexpected error occurred while saving your profile. Please try again.');
        }
      }
    } finally {
      setSaving(false);
    }
  };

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

        <div className="card mb-6 flex flex-col items-center gap-3">
          <Avatar
            src={profile?.avatar_url ?? null}
            name={
              deletionBlocked ? 'Deleted User' : (profile?.display_name ?? user?.email ?? 'User')
            }
            size={64}
          />
          <div className="text-center">
            <p className="text-primary font-semibold">
              {deletionBlocked
                ? 'Account deactivated'
                : (profile?.display_name ?? 'Profile unavailable')}
            </p>
            {!deletionBlocked && profile && (
              <p className="text-muted text-sm">@{profile.username}</p>
            )}
            {!deletionBlocked && profile?.bio && (
              <p className="text-secondary mt-1 text-sm">{profile.bio}</p>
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
              className="btn-secondary"
            >
              {editMode ? 'Cancel' : 'Edit profile'}
            </button>
          )}
        </div>

        {editMode && !deletionBlocked && profile && (
          <form onSubmit={handleSubmit(onSave)} className="card mb-6 space-y-4">
            <div>
              <label className="text-secondary mb-1 block text-sm font-medium">Display name</label>
              <input {...register('display_name')} className="input" aria-label="Display name" />
              {errors.display_name && (
                <p className="mt-1 text-xs text-[rgb(var(--color-negative))]">
                  {errors.display_name.message}
                </p>
              )}
            </div>
            <div>
              <label className="text-secondary mb-1 block text-sm font-medium">Username</label>
              <input {...register('username')} className="input" aria-label="Username" />
              {errors.username && (
                <p className="mt-1 text-xs text-[rgb(var(--color-negative))]">
                  {errors.username.message}
                </p>
              )}
            </div>
            <div>
              <label className="text-secondary mb-1 block text-sm font-medium">Bio</label>
              <textarea {...register('bio')} className="input" rows={2} aria-label="Bio" />
            </div>
            <div>
              <label className="text-secondary mb-1 block text-sm font-medium">UPI ID</label>
              <input
                {...register('upi_id')}
                className="input"
                placeholder="yourname@upi"
                autoComplete="off"
                aria-label="UPI ID"
              />
              {errors.upi_id && (
                <p className="mt-1 text-xs text-[rgb(var(--color-negative))]">
                  {errors.upi_id.message}
                </p>
              )}
              <p className="text-muted mt-1 text-xs">Used for UPI payment links</p>
            </div>
            <button type="submit" className="btn-primary w-full" disabled={saving}>
              {saving ? <Spinner size={18} /> : null}
              Save changes
            </button>
          </form>
        )}

        {!deletionBlocked && profile?.upi_id && isValidUpiId(profile.upi_id) && (
          <div className="card mb-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl bg-[rgb(var(--color-accent)/0.1)]">
                  <Wallet
                    size={18}
                    className="text-[rgb(var(--color-accent))]"
                    aria-hidden="true"
                  />
                </div>
                <div className="min-w-0">
                  <p className="text-primary text-sm font-medium">Your UPI ID</p>
                  <p className="text-muted truncate font-mono text-xs">{profile.upi_id}</p>
                </div>
              </div>
              <div className="flex flex-shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleCopyUpi()}
                  className="btn-secondary min-h-9 px-2.5 py-1.5 text-xs"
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
                  className="btn-secondary min-h-9 px-2.5 py-1.5 text-xs"
                  aria-label="Show UPI QR code"
                >
                  <QrCode size={14} aria-hidden="true" />
                  Show QR
                </button>
              </div>
            </div>
          </div>
        )}

        {pendingCount > 0 && !deletionBlocked && (
          <div className="card mb-4 border-[rgb(var(--color-pending)/0.3)] bg-[rgb(var(--color-pending)/0.06)]">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-primary text-sm font-medium">Pending Offline Items</p>
                <p className="text-muted text-xs tabular-nums">
                  {pendingCount} queued {pendingCount === 1 ? 'change' : 'changes'} on this device
                  {!isOnline ? ' · Offline' : ''}
                </p>
                {syncError && (
                  <p className="mt-1 text-xs text-[rgb(var(--color-negative))]">{syncError}</p>
                )}
              </div>
              <button
                type="button"
                disabled={!isOnline || syncingOffline}
                onClick={() => void handleSyncOffline()}
                className="btn-primary min-h-9 flex-shrink-0 px-3 py-1.5 text-xs"
              >
                <RefreshCw
                  size={14}
                  className={syncingOffline ? 'animate-spin' : ''}
                  aria-hidden="true"
                />
                {syncingOffline ? 'Syncing…' : 'Sync now'}
              </button>
            </div>
          </div>
        )}

        {!deletionBlocked && <PwaInstallCard variant="card" />}

        {!deletionBlocked && (
          <div className="card mb-4 overflow-hidden p-0">
            <Link to="/notifications" className="list-item">
              <Bell size={18} className="text-muted" />
              <span className="text-primary flex-1 text-sm font-medium">Notifications</span>
              <ChevronRight size={16} className="text-muted" />
            </Link>
          </div>
        )}

        {!deletionBlocked && user && (
          <section className="card mb-4 space-y-4" aria-label="Notifications and Web Push">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-xl bg-[rgb(var(--color-accent)/0.1)]">
                  <BellRing
                    size={17}
                    className="text-[rgb(var(--color-accent))]"
                    aria-hidden="true"
                  />
                </div>
                <div>
                  <p className="text-primary text-sm font-semibold">Notifications &amp; Web Push</p>
                  <p className="text-muted text-xs">
                    {!pushSupported
                      ? 'Browser push is unavailable here'
                      : !pushConfigured
                        ? 'Web push key not configured'
                        : permissionState === 'denied'
                          ? 'Blocked in browser settings'
                          : pushSubscribed
                            ? 'Push alerts active on this device'
                            : 'Enable device alerts for expenses and settlements'}
                  </p>
                </div>
              </div>
              <span
                className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                  pushSubscribed && pushSupported && pushConfigured
                    ? 'bg-[rgb(var(--color-positive)/0.12)] text-[rgb(var(--color-positive))]'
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

            {pushSupported && pushConfigured && permissionState !== 'denied' && (
              <div className="space-y-2">
                <button
                  type="button"
                  onClick={() => void handleTogglePush()}
                  disabled={pushBusy || sendingTestPush}
                  className={
                    pushSubscribed ? 'btn-secondary w-full text-xs' : 'btn-primary w-full text-xs'
                  }
                >
                  {pushBusy ? <Spinner size={15} /> : null}
                  {pushBusy
                    ? 'Updating push settings…'
                    : pushSubscribed
                      ? 'Disable push on this device'
                      : 'Enable push on this device'}
                </button>

                {canSendTestPush && (
                  <button
                    type="button"
                    onClick={() => void handleSendTestPush()}
                    disabled={sendingTestPush || pushBusy}
                    className="btn-secondary w-full text-xs"
                  >
                    {sendingTestPush ? <Spinner size={15} /> : null}
                    {sendingTestPush ? 'Sending test alert…' : 'Send test alert'}
                  </button>
                )}
              </div>
            )}

            {pushFeedback && <p className="text-secondary text-xs">{pushFeedback}</p>}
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

            <div className="divide-y divide-[rgb(var(--color-border))] border-t border-[rgb(var(--color-border))] pt-2">
              {(
                [
                  {
                    key: 'expense_notifications',
                    label: 'Expense alerts',
                    description: 'New expenses, edits, and dispute updates',
                  },
                  {
                    key: 'settlement_notifications',
                    label: 'Settlement alerts',
                    description: 'Payment proposals and confirmations',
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
                      className={`relative inline-flex h-6 w-11 flex-shrink-0 items-center rounded-full transition-colors ${
                        enabled
                          ? 'bg-[rgb(var(--color-accent))]'
                          : 'bg-[rgb(var(--color-bg-tertiary))]'
                      } ${isSaving ? 'opacity-60' : ''}`}
                    >
                      <span
                        className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${
                          enabled ? 'translate-x-6' : 'translate-x-1'
                        }`}
                      />
                    </button>
                  </div>
                );
              })}
            </div>

            {prefFeedback && (
              <p className="text-xs text-[rgb(var(--color-negative))]">{prefFeedback}</p>
            )}
          </section>
        )}

        <div className="card mb-4">
          <div className="mb-2 flex items-center justify-between">
            <p className="text-primary text-sm font-medium">Appearance</p>
            <span className="text-muted text-[11px]">Saved on this device</span>
          </div>
          <div className="grid grid-cols-3 gap-2" role="group" aria-label="Theme preference">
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
                  className={`flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-medium transition-colors ${
                    active
                      ? 'bg-[rgb(var(--color-accent))] text-white'
                      : 'bg-tertiary text-secondary'
                  }`}
                >
                  <Icon size={14} aria-hidden="true" />
                  {label}
                </button>
              );
            })}
          </div>
        </div>

        <nav
          aria-label="Legal and support"
          className="card mb-4 flex flex-wrap justify-center gap-x-5 gap-y-2 text-sm"
        >
          <Link className="text-secondary underline-offset-4 hover:underline" to="/privacy">
            Privacy Policy
          </Link>
          <Link className="text-secondary underline-offset-4 hover:underline" to="/terms">
            Terms
          </Link>
          <Link className="text-secondary underline-offset-4 hover:underline" to="/support">
            Support
          </Link>
        </nav>

        <button onClick={() => void signOut()} className="btn-secondary mb-3 w-full">
          <LogOut size={18} />
          Sign out
        </button>

        {!deletionBlocked &&
          (!deleteConfirm ? (
            <button
              onClick={() => setDeleteConfirm(true)}
              className="btn-ghost w-full text-sm text-[rgb(var(--color-negative))]"
            >
              Delete account
            </button>
          ) : (
            <div className="card border-[rgb(var(--color-negative)/0.3)]">
              <p className="text-primary mb-2 text-sm font-semibold">Delete your account?</p>
              <p className="text-muted mb-4 text-xs">
                This removes your profile details, closes active memberships, clears pending offline
                expenses on this device, and deletes your sign-in identity. Shared expenses,
                settlements, and audit history remain attributed to a deleted-user profile so other
                participants’ balances stay correct.
              </p>
              <div className="flex gap-3">
                <button onClick={() => setDeleteConfirm(false)} className="btn-secondary flex-1">
                  Cancel
                </button>
                <button
                  onClick={() => void handleDeleteAccount()}
                  className="btn-danger flex-1"
                  disabled={deleting}
                >
                  {deleting ? <Spinner size={16} /> : null}
                  Delete
                </button>
              </div>
            </div>
          ))}
      </div>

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
