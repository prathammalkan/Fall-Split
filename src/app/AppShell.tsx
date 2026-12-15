import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { AlertCircle, RefreshCw, WifiOff, X } from 'lucide-react';
import { useAuth } from '../features/auth/AuthContext';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import type { OfflineMutationRecord } from '../lib/deviceDb';
import {
  flushOfflineMutations,
  getCachedOfflineMutations,
  removeOfflineMutation,
  retryFailedOfflineMutations,
} from '../lib/offlineSyncQueue';
import { BottomNav } from './BottomNav';
import { shouldHideBottomNav } from './routes';

export function AppShell({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const isOnline = useOnlineStatus();
  const auth = useAuth() as { user?: { id?: string } | null } | undefined;
  const userId = auth?.user?.id ?? '';
  const hideBottomNav = shouldHideBottomNav(pathname);

  const [queuedMutations, setQueuedMutations] = useState<OfflineMutationRecord[]>(() =>
    userId ? getCachedOfflineMutations(userId) : []
  );
  const [syncing, setSyncing] = useState(false);

  const refreshQueue = useCallback(() => {
    setQueuedMutations(userId ? getCachedOfflineMutations(userId) : []);
  }, [userId]);

  const triggerSync = useCallback(async () => {
    if (!userId || !isOnline || syncing) return;
    const current = getCachedOfflineMutations(userId);
    if (!current.some((item) => item.status === 'pending')) return;
    setSyncing(true);
    try {
      await flushOfflineMutations(userId);
    } finally {
      refreshQueue();
      setSyncing(false);
    }
  }, [isOnline, refreshQueue, syncing, userId]);

  useEffect(() => {
    refreshQueue();
  }, [refreshQueue]);

  useEffect(() => {
    if (isOnline && userId) {
      void triggerSync();
    }
  }, [isOnline, triggerSync, userId]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleQueueChange = () => {
      refreshQueue();
      if (isOnline && userId) {
        void triggerSync();
      }
    };
    const handleFocusOrVisible = () => {
      if (document.visibilityState === 'visible' && isOnline && userId) {
        void triggerSync();
      }
    };

    window.addEventListener('fs:offline-queue-changed', handleQueueChange);
    window.addEventListener('online', handleQueueChange);
    window.addEventListener('focus', handleFocusOrVisible);
    document.addEventListener('visibilitychange', handleFocusOrVisible);
    return () => {
      window.removeEventListener('fs:offline-queue-changed', handleQueueChange);
      window.removeEventListener('online', handleQueueChange);
      window.removeEventListener('focus', handleFocusOrVisible);
      document.removeEventListener('visibilitychange', handleFocusOrVisible);
    };
  }, [isOnline, refreshQueue, triggerSync, userId]);

  useEffect(() => {
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
    if (typeof window.scrollTo === 'function') {
      window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
    }
  }, [pathname]);

  const pendingCount = queuedMutations.filter((item) => item.status === 'pending').length;
  const failedItems = queuedMutations.filter((item) => item.status === 'failed');

  return (
    <div className={`app-shell${hideBottomNav ? 'app-shell-no-nav' : ''}`}>
      {!isOnline && (
        <div
          role="status"
          className="relative z-40 flex items-center justify-center gap-1.5 border-b border-black/10 bg-[rgb(var(--color-pending))] px-3 py-1.5 text-center text-xs font-medium text-white"
        >
          <WifiOff size={13} aria-hidden="true" />
          <span>
            {pendingCount > 0
              ? `Offline · ${pendingCount} change${pendingCount === 1 ? '' : 's'} queued on device`
              : "You're offline — cached ledger ready"}
          </span>
        </div>
      )}

      {isOnline && (syncing || pendingCount > 0) && (
        <div
          role="status"
          className="relative z-40 flex items-center justify-center gap-1.5 border-b border-black/10 bg-[rgb(var(--color-accent))] px-3 py-1.5 text-center text-xs font-medium text-white"
        >
          <RefreshCw size={12} className="animate-spin" aria-hidden="true" />
          <span>
            Syncing {pendingCount || 1} offline change{pendingCount === 1 ? '' : 's'}…
          </span>
        </div>
      )}

      {isOnline && !syncing && pendingCount === 0 && failedItems.length > 0 && (
        <div
          role="alert"
          className="relative z-40 flex items-center justify-between gap-2 border-b border-black/10 bg-[rgb(var(--color-negative))] px-3 py-1.5 text-xs font-medium text-white"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <AlertCircle size={13} className="flex-shrink-0" aria-hidden="true" />
            <span className="truncate">
              {failedItems[0]?.errorMessage ?? 'Offline change could not sync.'}
            </span>
          </div>
          <div className="flex flex-shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => void retryFailedOfflineMutations(userId)}
              className="rounded-full bg-white/20 px-2 py-0.5 text-[11px] font-semibold hover:bg-white/30"
            >
              Retry
            </button>
            <button
              type="button"
              onClick={() => void removeOfflineMutation(userId, failedItems[0]!.id)}
              aria-label="Dismiss failed offline change"
              className="rounded-full p-0.5 hover:bg-white/20"
            >
              <X size={13} />
            </button>
          </div>
        </div>
      )}

      <main className="flex-1" id="main-content">
        {children}
      </main>

      {!hideBottomNav && <BottomNav />}
    </div>
  );
}
