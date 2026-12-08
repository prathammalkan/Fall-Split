import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { BellRing, X } from 'lucide-react';
import { useAuth } from '../features/auth/AuthContext';
import { db } from '../lib/supabase';
import { CacheKey, invalidateCache, invalidateLedgerCaches } from '../lib/pageCache';
import { syncAppBadge, syncExistingPushSubscription } from '../lib/pushNotifications';
import { isSafeRedirect, sanitizeRedirect } from '../lib/safeRedirect';
import { isNativePlatform } from '../lib/platform';
import { ROUTES } from './routes';

interface LivePushBanner {
  id: string;
  title: string;
  body: string;
  url: string;
  notificationId?: string;
}

export function ServiceWorkerBridge() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const [liveToast, setLiveToast] = useState<LivePushBanner | null>(null);

  useEffect(() => {
    if (!isNativePlatform()) return;

    const handleNativePush = (event: Event) => {
      const custom = event as CustomEvent<{
        title?: string;
        body?: string;
        data?: { url?: string; notificationId?: string; notification_id?: string };
      }>;
      const detail = custom.detail;
      if (!detail) return;
      if (user?.id) {
        invalidateCache(user.id, CacheKey.notifications);
        invalidateLedgerCaches(user.id);
      }
      const targetUrl = sanitizeRedirect(detail.data?.url, ROUTES.notifications);
      const notificationId = detail.data?.notificationId ?? detail.data?.notification_id;
      setLiveToast({
        id: notificationId || String(Date.now()),
        title: detail.title || 'Fall Split alert',
        body: detail.body || 'Tap to view update.',
        url: targetUrl,
        notificationId,
      });
    };

    window.addEventListener('fs:push-received', handleNativePush);
    return () => window.removeEventListener('fs:push-received', handleNativePush);
  }, [user?.id]);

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
        const targetUrl = sanitizeRedirect(msg.payload.url, ROUTES.notifications);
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
