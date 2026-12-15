import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Bell, BellRing, Check, ChevronRight, RefreshCw } from 'lucide-react';
import { format } from 'date-fns';
import { useAuth } from '../auth/AuthContext';
import { ROUTES } from '../../app/routes';
import { PageHeader } from '../../app/PageHeader';
import { supabase, db } from '../../lib/supabase';
import { readCache, writeCache, invalidateCache, CacheKey } from '../../lib/pageCache';
import { enqueueOfflineMutation, isOfflineNetworkError } from '../../lib/offlineSyncQueue';
import { syncAppBadge } from '../../lib/pushNotifications';
import { EmptyState } from '../../components/ui/EmptyState';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { Spinner } from '../../components/ui/Spinner';
import type { Notification } from '../../types';

function getNotificationDestination(n: Notification): string | null {
  const data =
    typeof n.data === 'object' && n.data !== null ? (n.data as Record<string, unknown>) : null;
  const expenseId = (data?.expense_id ?? data?.expenseId) as string | undefined;
  const groupId = (data?.group_id ?? data?.groupId) as string | undefined;
  const friendId = (data?.friend_id ??
    data?.friendId ??
    data?.sender_id ??
    data?.senderId ??
    data?.user_id) as string | undefined;

  const typeStr = String(n.type);
  if (typeStr === 'expense_deleted') {
    return groupId ? ROUTES.groupDetail(groupId) : ROUTES.activity;
  }
  if (typeStr === 'group_member_removed') {
    return ROUTES.groups;
  }
  if (typeStr === 'friend_request') {
    return ROUTES.friends;
  }
  if (typeStr === 'debt_reminder' || typeStr.startsWith('settlement_')) {
    return friendId ? ROUTES.friendDetail(friendId) : ROUTES.activity;
  }

  if (expenseId) return ROUTES.expenseDetail(expenseId);
  if (groupId) return ROUTES.groupDetail(groupId);
  if (friendId) return ROUTES.friendDetail(friendId);

  if (typeStr.startsWith('expense_')) return ROUTES.activity;
  if (typeStr.startsWith('group_')) return ROUTES.groups;
  if (typeStr.startsWith('friend_')) return ROUTES.friends;
  return null;
}

export function NotificationsPage() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (forceRefresh = false) => {
      if (!user) return;
      const cached = readCache<Notification[]>(user.id, CacheKey.notifications);
      if (cached.data !== null) {
        setNotifications(cached.data);
        setLoading(false);
        if (!cached.isStale && !forceRefresh) return;
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setError(null);
      try {
        const { data, error: loadError } = await supabase
          .from('notifications')
          .select('*')
          .eq('user_id', user.id)
          .order('created_at', { ascending: false })
          .limit(50);
        if (loadError) {
          if (cached.data === null) {
            setError('Notifications could not be loaded. Please try again.');
            setNotifications([]);
          }
        } else {
          const fresh = (data ?? []) as Notification[];
          setNotifications(fresh);
          writeCache(user.id, CacheKey.notifications, fresh);
          void syncAppBadge(fresh.filter((n) => !n.read_at).length);
        }
      } catch {
        if (cached.data === null) {
          setError('Notifications could not be loaded. Please try again.');
          setNotifications([]);
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [user]
  );

  useEffect(() => {
    void load();
    const handlePush = () => void load(true);
    window.addEventListener('fs:push-received', handlePush);
    return () => window.removeEventListener('fs:push-received', handlePush);
  }, [load]);

  const markAllRead = async () => {
    if (!user) return;
    const readIso = new Date().toISOString();
    setNotifications((prev) => {
      const updated = prev.map((n) => (n.read_at ? n : { ...n, read_at: readIso }));
      writeCache(user.id, CacheKey.notifications, updated);
      return updated;
    });
    void syncAppBadge(0);

    try {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        await enqueueOfflineMutation(user.id, 'mark_notification_read', {
          markAll: true,
          readAt: readIso,
        });
        invalidateCache(user.id, CacheKey.homeBalances);
        return;
      }
      const { error: updateError } = await db
        .from('notifications')
        .update({ read_at: readIso })
        .eq('user_id', user.id)
        .is('read_at', null);
      if (updateError) {
        if (isOfflineNetworkError(updateError)) {
          await enqueueOfflineMutation(user.id, 'mark_notification_read', {
            markAll: true,
            readAt: readIso,
          });
          return;
        }
        setError('Notifications could not be updated. Please try again.');
        return;
      }
      invalidateCache(user.id, CacheKey.homeBalances);
    } catch (err) {
      if (isOfflineNetworkError(err)) {
        await enqueueOfflineMutation(user.id, 'mark_notification_read', {
          markAll: true,
          readAt: readIso,
        });
        return;
      }
      setError('Notifications could not be updated. Please try again.');
    }
  };

  const markRead = async (id: string) => {
    if (!user) return;
    const readIso = new Date().toISOString();
    setNotifications((prev) => {
      const updated = prev.map((n) => (n.id === id ? { ...n, read_at: readIso } : n));
      writeCache(user.id, CacheKey.notifications, updated);
      void syncAppBadge(updated.filter((n) => !n.read_at).length);
      return updated;
    });

    try {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        await enqueueOfflineMutation(user.id, 'mark_notification_read', {
          notificationId: id,
          readAt: readIso,
        });
        invalidateCache(user.id, CacheKey.homeBalances);
        return;
      }
      const { error: updateError } = await db
        .from('notifications')
        .update({ read_at: readIso })
        .eq('id', id)
        .is('read_at', null);
      if (updateError) {
        if (isOfflineNetworkError(updateError)) {
          await enqueueOfflineMutation(user.id, 'mark_notification_read', {
            notificationId: id,
            readAt: readIso,
          });
          return;
        }
        setError('Notification could not be updated. Please try again.');
        return;
      }
      invalidateCache(user.id, CacheKey.homeBalances);
    } catch (err) {
      if (isOfflineNetworkError(err)) {
        await enqueueOfflineMutation(user.id, 'mark_notification_read', {
          notificationId: id,
          readAt: readIso,
        });
        return;
      }
      setError('Notification could not be updated. Please try again.');
    }
  };

  const handleNotificationClick = (n: Notification) => {
    if (!n.read_at) {
      void markRead(n.id);
    }
    const dest = getNotificationDestination(n);
    if (dest) {
      navigate(dest);
    }
  };

  const hasUnread = notifications.some((n) => !n.read_at);

  return (
    <div>
      <PageHeader
        title="Notifications"
        subtitle={refreshing ? 'Refreshing…' : undefined}
        back
        actions={
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => void load(true)}
              className="btn-ghost h-9 min-h-9 w-9 min-w-9 rounded-full p-0"
              aria-label="Refresh notifications"
              disabled={refreshing}
            >
              <RefreshCw size={17} className={refreshing ? 'animate-spin' : ''} />
            </button>
            {hasUnread && (
              <button
                onClick={() => void markAllRead()}
                className="btn-ghost text-xs font-semibold"
              >
                <Check size={15} /> Mark all read
              </button>
            )}
          </div>
        }
      />

      <div className="page-content">
        {loading ? (
          <div className="flex justify-center py-10">
            <Spinner size={24} />
          </div>
        ) : error ? (
          <ErrorMessage message={error} retry={() => void load(true)} />
        ) : notifications.length === 0 ? (
          <EmptyState icon={Bell} title="No notifications" description="You're all caught up" />
        ) : (
          <div className="card overflow-hidden p-0">
            {notifications.map((n) => {
              const dest = getNotificationDestination(n);
              const isDebtReminder = String(n.type) === 'debt_reminder';
              return (
                <button
                  key={n.id}
                  type="button"
                  onClick={() => handleNotificationClick(n)}
                  className={`fs-list-item w-full text-left ${
                    !n.read_at ? 'bg-[rgb(var(--color-accent)/0.05)]' : ''
                  } ${isDebtReminder ? 'border-l-2 border-l-[rgb(var(--color-pending))]' : ''}`}
                >
                  {!n.read_at && (
                    <div
                      className={`h-2 w-2 flex-shrink-0 rounded-full ${
                        isDebtReminder
                          ? 'bg-[rgb(var(--color-pending))]'
                          : 'bg-[rgb(var(--color-accent))]'
                      }`}
                    />
                  )}
                  <div className="min-w-0 flex-1">
                    {isDebtReminder && (
                      <span className="mb-1 inline-flex items-center gap-1 rounded-full bg-[rgb(var(--color-pending)/0.14)] px-2 py-0.5 text-[11px] font-medium text-[rgb(var(--color-pending))]">
                        <BellRing size={11} aria-hidden="true" />
                        Payment nudge
                      </span>
                    )}
                    <p className="text-primary text-sm font-medium">{n.title}</p>
                    <p className="text-secondary text-xs">{n.body}</p>
                    <p className="text-muted mt-0.5 text-xs">
                      {format(new Date(n.created_at), 'MMM d, h:mm a')}
                    </p>
                  </div>
                  {dest && <ChevronRight size={16} className="text-muted flex-shrink-0" />}
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
