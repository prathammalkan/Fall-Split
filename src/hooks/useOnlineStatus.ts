import { useState, useEffect, useCallback, useRef } from 'react';
import {
  getOutboxSummaryForUser,
  hasOutboxOperations,
  syncPendingOperations,
} from '../lib/offlineQueue';
import { supabase } from '../lib/supabase';

export function useOnlineStatus(): {
  isOnline: boolean;
  syncError: string | null;
  pendingCount: number;
  retrySync: () => Promise<void>;
} {
  const [isOnline, setIsOnline] = useState(navigator.onLine);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [pendingCount, setPendingCount] = useState(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  const refreshPendingCount = useCallback(async () => {
    try {
      const hasAny = await hasOutboxOperations();
      if (!mountedRef.current) return;
      if (!hasAny) {
        setPendingCount(0);
        return;
      }
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!mountedRef.current) return;
      const userId = session?.user?.id;
      if (!userId) {
        setPendingCount(0);
        return;
      }
      const outbox = await getOutboxSummaryForUser(userId);
      if (!mountedRef.current) return;
      setPendingCount(outbox.pending + outbox.failed + outbox.conflicts);
    } catch {
      // Keep prior pendingCount cleanly if offline storage/auth fails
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
          setSyncError(null);
          return;
        }

        const result = await syncPendingOperations(supabase, { respectBackoff });
        if (!mountedRef.current) return;

        const {
          data: { user },
        } = await supabase.auth.getUser();
        if (!mountedRef.current) return;

        const outbox = user
          ? await getOutboxSummaryForUser(user.id)
          : { pending: 0, failed: 0, conflicts: 0, nextRetryDelayMs: null };
        if (!mountedRef.current) return;

        setPendingCount(outbox.pending + outbox.failed + outbox.conflicts);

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
                  void runSync(true);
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
      }
    },
    [clearRetryTimer]
  );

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
      void refreshPendingCount();
    };
    const handleQueueChanged = () => {
      void refreshPendingCount();
    };
    const handleVisibilityChange = () => {
      if (document.hidden) {
        clearRetryTimer();
      } else if (navigator.onLine) {
        void runSync(true);
      }
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('fs:offline-queue-changed', handleQueueChanged);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    if (navigator.onLine) {
      void runSync(false);
    } else {
      void refreshPendingCount();
    }
    return () => {
      mountedRef.current = false;
      clearRetryTimer();
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('fs:offline-queue-changed', handleQueueChanged);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [runSync, clearRetryTimer, refreshPendingCount]);

  return { isOnline, syncError, pendingCount, retrySync };
}
