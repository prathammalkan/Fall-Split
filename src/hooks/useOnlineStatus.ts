import { useState, useEffect, useCallback, useRef } from 'react';
import {
  getOutboxSummaryForUser,
  hasOutboxOperations,
  syncPendingOperations,
} from '../lib/offlineQueue';
import { supabase } from '../lib/supabase';

export function useOnlineStatus(): {
  isOnline: boolean;
  isSyncing: boolean;
  pendingCount: number;
  conflictCount: number;
  syncError: string | null;
  lastSyncCount: number;
  retrySync: () => Promise<void>;
  refreshQueueStatus: () => Promise<void>;
  refreshPendingCount: () => Promise<void>;
} {
  const [isOnline, setIsOnline] = useState(navigator.onLine);
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [pendingCount, setPendingCount] = useState(0);
  const [conflictCount, setConflictCount] = useState(0);
  const [lastSyncCount, setLastSyncCount] = useState(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const runSyncRef = useRef<(respectBackoff: boolean) => Promise<void>>(async () => {});

  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  const refreshQueueStatus = useCallback(async () => {
    try {
      const hasAny = await hasOutboxOperations();
      if (!mountedRef.current) return;
      if (!hasAny) {
        setPendingCount(0);
        setConflictCount(0);
        setSyncError(null);
        return;
      }
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!mountedRef.current) return;
      const userId = session?.user?.id;
      if (!userId) {
        setPendingCount(0);
        setConflictCount(0);
        return;
      }
      const outbox = await getOutboxSummaryForUser(userId);
      if (!mountedRef.current) return;
      setPendingCount(outbox.pending + outbox.failed);
      setConflictCount(outbox.conflicts);
      if (outbox.failed === 0 && outbox.conflicts === 0) {
        setSyncError(null);
      }
    } catch {
      // Keep prior counts cleanly if offline storage/auth fails
    }
  }, []);

  const runSync = useCallback(
    async (respectBackoff: boolean) => {
      clearRetryTimer();
      if (respectBackoff && typeof document !== 'undefined' && document.hidden) {
        return;
      }
      try {
        const hasAny = await hasOutboxOperations();
        if (!mountedRef.current) return;
        if (!hasAny) {
          setPendingCount(0);
          setConflictCount(0);
          setSyncError(null);
          return;
        }

        setIsSyncing(true);
        const result = await syncPendingOperations(supabase, { respectBackoff });
        if (!mountedRef.current) return;

        if (result.synced > 0) {
          setLastSyncCount(result.synced);
        }

        const {
          data: { user },
        } = await supabase.auth.getUser();
        if (!mountedRef.current) return;

        const outbox = user
          ? await getOutboxSummaryForUser(user.id)
          : { pending: 0, failed: 0, conflicts: 0, nextRetryDelayMs: null };
        if (!mountedRef.current) return;

        setPendingCount(outbox.pending + outbox.failed);
        setConflictCount(outbox.conflicts);

        if (result.failed || result.conflicts) {
          const firstError = result.errors[0]?.message;
          setSyncError(
            `Expense sync needs attention (${result.failed} failed, ${result.conflicts} conflicts).${firstError ? ` ${firstError}` : ''}`
          );
          const isVisible = typeof document === 'undefined' || !document.hidden;
          if (
            user &&
            isVisible &&
            result.failed > 0 &&
            navigator.onLine &&
            outbox.nextRetryDelayMs !== null &&
            import.meta.env.MODE !== 'test'
          ) {
            retryTimerRef.current = setTimeout(
              () => {
                const stillVisible = typeof document === 'undefined' || !document.hidden;
                if (mountedRef.current && navigator.onLine && stillVisible) {
                  void runSyncRef.current(true);
                }
              },
              Math.max(1000, outbox.nextRetryDelayMs)
            );
          }
        } else if (outbox.failed === 0 && outbox.conflicts === 0) {
          setSyncError(null);
        }
      } catch (error) {
        if (!mountedRef.current) return;
        setSyncError(
          error instanceof Error ? error.message : 'Expense synchronization could not be completed.'
        );
      } finally {
        if (mountedRef.current) {
          setIsSyncing(false);
        }
      }
    },
    [clearRetryTimer]
  );

  useEffect(() => {
    runSyncRef.current = runSync;
  }, [runSync]);

  const retrySync = useCallback(async () => {
    await runSync(false);
  }, [runSync]);

  useEffect(() => {
    mountedRef.current = true;
    const handleOnline = () => {
      setIsOnline(true);
      void runSync(false);
    };
    const handleOffline = () => {
      setIsOnline(false);
      clearRetryTimer();
      void refreshQueueStatus();
    };
    const handleQueueChanged = () => {
      void refreshQueueStatus();
    };
    const handleVisibilityChange = () => {
      if (document.hidden) {
        clearRetryTimer();
      } else if (navigator.onLine) {
        void runSync(true);
      }
    };
    const handleSwMessage = (event: MessageEvent) => {
      if (
        event.data &&
        typeof event.data === 'object' &&
        event.data.type === 'OFFLINE_SYNC_TRIGGER'
      ) {
        if (navigator.onLine) {
          void runSync(false);
        }
      }
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('fs:offline-queue-changed', handleQueueChanged);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    const sw = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined;
    if (sw && typeof sw.addEventListener === 'function') {
      sw.addEventListener('message', handleSwMessage);
    }

    queueMicrotask(() => {
      if (!mountedRef.current) return;
      if (navigator.onLine) {
        void runSync(false);
      } else {
        void refreshQueueStatus();
      }
    });

    return () => {
      mountedRef.current = false;
      clearRetryTimer();
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('fs:offline-queue-changed', handleQueueChanged);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (sw && typeof sw.removeEventListener === 'function') {
        sw.removeEventListener('message', handleSwMessage);
      }
    };
  }, [runSync, clearRetryTimer, refreshQueueStatus]);

  return {
    isOnline,
    isSyncing,
    pendingCount,
    conflictCount,
    syncError,
    lastSyncCount,
    retrySync,
    refreshQueueStatus,
    refreshPendingCount: refreshQueueStatus,
  };
}
