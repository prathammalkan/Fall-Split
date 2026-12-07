import { useEffect, useState, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { Bell, BellRing, Check, ChevronRight } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { supabase, db } from '../../lib/supabase';
import { readCache, writeCache, invalidateCache, CacheKey } from '../../lib/pageCache';
import { syncAppBadge } from '../../lib/pushNotifications';
import { PageHeader } from '../../components/layout/PageHeader';
import { EmptyState } from '../../components/ui/EmptyState';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { Spinner } from '../../components/ui/Spinner';
import { RefreshCw } from 'lucide-react';
import { format } from 'date-fns';
import type { Notification } from '../../types';

function getNowIso(): string {
  return new Date().toISOString();
}

function getNotificationDestination(n: Notification): string | null {
  const data =
    typeof n.data === 'object' && n.data !== null ? (n.data as Record<string, unknown>) : null;
  const expenseId = (data?.expense_id ?? data?.expenseId) as string | undefined;
  const settlementId = (data?.settlement_id ?? data?.settlementId) as string | undefined;
  const groupId = (data?.group_id ?? data?.groupId) as string | undefined;
  const friendId = (data?.friend_id ??
    data?.friendId ??
    data?.sender_id ??
    data?.senderId ??
    data?.user_id) as string | undefined;

  const typeStr = String(n.type);
  if (typeStr === 'expense_deleted') {
    return groupId ? `/groups/${groupId}` : '/activity';
  }
  if (typeStr === 'group_member_removed') {
    return '/groups';
  }
  if (typeStr === 'friend_request') {
    return '/friends';
  }
  if (typeStr === 'debt_reminder') {
    return friendId ? `/friends/${friendId}` : '/friends';
  }

  if (expenseId) return `/expenses/${expenseId}`;
  if (settlementId) return `/settlements`;
  if (groupId) return `/groups/${groupId}`;
  if (friendId) return `/friends/${friendId}`;

  // Fallback by notification type
  if (typeStr.startsWith('expense_')) {
    return expenseId ? `/expenses/${expenseId}` : '/activity';
  }
  if (typeStr.startsWith('settlement_')) {
    return '/settlements';
  }
  if (typeStr.startsWith('group_')) {
    return groupId ? `/groups/${groupId}` : '/groups';
  }
  if (typeStr.startsWith('friend_')) {
    return '/friends';
  }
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
      const userId = user.id;
      // Serve cached notifications immediately (stale-while-revalidate)
      const cached = readCache<Notification[]>(userId, CacheKey.notifications);
      if (cached.data !== null) {
        setNotifications(cached.data);
        setLoading(false);
        if (!cached.isStale && !forceRefresh) {
          return;
        }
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
          writeCache(userId, CacheKey.notifications, fresh);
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
    void Promise.resolve().then(() => load());
    const handlePush = () => {
      void load(true);
    };
    window.addEventListener('fs:push-received', handlePush);
    return () => window.removeEventListener('fs:push-received', handlePush);
  }, [load]);

  const markAllRead = async () => {
    if (!user) return;
    try {
      const { error: updateError } = await db
        .from('notifications')
        .update({ read_at: getNowIso() })
        .eq('user_id', user.id)
        .is('read_at', null);
      if (updateError) {
        setError('Notifications could not be updated. Please try again.');
        return;
      }
      invalidateCache(user.id, CacheKey.notifications);
      invalidateCache(user.id, CacheKey.homeBalances);
      void syncAppBadge(0);
      void load(true);
    } catch {
      setError('Notifications could not be updated. Please try again.');
    }
  };

  const markRead = async (id: string) => {
    if (!user) return;
    const readIso = getNowIso();
    try {
      const { error: updateError } = await db
        .from('notifications')
        .update({ read_at: readIso })
        .eq('id', id)
        .is('read_at', null);
      if (updateError) {
        setError('Notification could not be updated. Please try again.');
        return;
      }
      setNotifications((prev) => {
        const updated = prev.map((n) => (n.id === id ? { ...n, read_at: readIso } : n));
        writeCache(user.id, CacheKey.notifications, updated);
        void syncAppBadge(updated.filter((n) => !n.read_at).length);
        return updated;
      });
      invalidateCache(user.id, CacheKey.homeBalances);
    } catch {
      setError('Notification could not be updated. Please try again.');
    }
  };

  const handleNotificationClick = async (n: Notification) => {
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
              className="btn-ghost min-h-10 rounded-full p-2"
              aria-label="Refresh notifications"
              disabled={refreshing}
            >
              <RefreshCw size={18} className={refreshing ? 'animate-spin' : ''} />
            </button>
            {hasUnread && (
              <button onClick={() => void markAllRead()} className="btn-ghost text-sm">
                <Check size={16} /> Mark all read
              </button>
            )}
          </div>
        }
      />
      <div className="page-content pt-4">
        {loading ? (
          <div className="flex justify-center py-8">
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
                  onClick={() => void handleNotificationClick(n)}
                  className={`fs-list-item w-full text-left ${!n.read_at ? 'bg-[rgb(var(--color-accent)/0.05)]' : ''} ${isDebtReminder ? 'border-l-2 border-l-[rgb(var(--color-pending))]' : ''}`}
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
