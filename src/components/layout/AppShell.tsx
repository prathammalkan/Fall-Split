import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { RefreshCw, WifiOff, AlertCircle, Inbox } from 'lucide-react';
import { BottomNav } from './BottomNav';
import { OfflineOutboxModal } from '../ui/OfflineOutboxModal';
import { Spinner } from '../ui/Spinner';
import { useOnlineStatus } from '../../hooks/useOnlineStatus';

const QuickSplitModal = lazy(() =>
  import('../ui/QuickSplitModal').then((m) => ({ default: m.QuickSplitModal }))
);

interface QuickSplitTriggerDetail {
  friendId?: string;
  groupId?: string;
}

function shouldHideBottomNav(pathname: string): boolean {
  return (
    pathname === '/expenses/new' ||
    pathname === '/groups/new' ||
    /^\/expenses\/[^/]+\/edit\/?$/.test(pathname)
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const { isOnline, syncError, pendingCount, conflictCount, retrySync, refreshQueueStatus } =
    useOnlineStatus();
  const [syncing, setSyncing] = useState(false);
  const [outboxOpen, setOutboxOpen] = useState(false);
  const [quickSplitDetail, setQuickSplitDetail] = useState<QuickSplitTriggerDetail | null>(null);

  useEffect(() => {
    const handleOpen = () => setOutboxOpen(true);
    const handleOpenQuickSplit = (event: Event) => {
      const custom = event as CustomEvent<QuickSplitTriggerDetail | undefined>;
      setQuickSplitDetail(custom.detail ?? {});
    };
    window.addEventListener('fs:open-outbox-inspector', handleOpen);
    window.addEventListener('fs:open-quick-split', handleOpenQuickSplit);
    return () => {
      window.removeEventListener('fs:open-outbox-inspector', handleOpen);
      window.removeEventListener('fs:open-quick-split', handleOpenQuickSplit);
    };
  }, []);

  const handleSyncNow = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      await retrySync();
    } finally {
      setSyncing(false);
    }
  };

  const hideBottomNav = shouldHideBottomNav(pathname);

  return (
    <div className="app-shell">
      {!isOnline && (
        <div
          role="status"
          className="relative z-30 flex flex-wrap items-center justify-center gap-2 border-b border-white/10 bg-[rgb(var(--color-pending))] px-3 py-2 text-center text-xs font-medium text-white shadow-xs"
        >
          <span className="inline-flex items-center gap-1.5">
            <WifiOff size={14} aria-hidden="true" />
            Offline — expenses saved on this device will sync when you reconnect
          </span>
          {(pendingCount > 0 || conflictCount > 0) && (
            <button
              type="button"
              onClick={() => setOutboxOpen(true)}
              className="rounded-full bg-white/20 px-2.5 py-0.5 text-[11px] font-semibold tabular-nums hover:bg-white/30"
            >
              {pendingCount + conflictCount} in outbox
            </button>
          )}
        </div>
      )}

      {isOnline && syncError && (
        <div
          role="alert"
          className="relative z-30 flex flex-wrap items-center justify-center gap-2 border-b border-white/10 bg-[rgb(var(--color-negative))] px-3 py-2 text-center text-xs font-medium text-white shadow-xs"
        >
          <span className="inline-flex items-center gap-1.5">
            <AlertCircle size={14} aria-hidden="true" />
            {syncError}
            {pendingCount > 0 ? ` (${pendingCount} queued)` : ''}
          </span>
          <button
            type="button"
            disabled={syncing}
            className="rounded-md bg-white/15 px-2.5 py-1 text-xs font-semibold hover:bg-white/25 disabled:opacity-60"
            onClick={() => void handleSyncNow()}
          >
            {syncing ? 'Syncing…' : 'Retry now'}
          </button>
          <button
            type="button"
            onClick={() => setOutboxOpen(true)}
            className="rounded-md bg-white/15 px-2.5 py-1 text-xs font-semibold hover:bg-white/25"
          >
            Review
          </button>
        </div>
      )}

      {isOnline && !syncError && pendingCount > 0 && (
        <div
          role="status"
          className="relative z-30 flex flex-wrap items-center justify-center gap-2.5 border-b border-white/10 bg-[rgb(var(--color-accent))] px-3 py-2 text-center text-xs font-medium text-white shadow-xs"
        >
          <span className="inline-flex items-center gap-1.5 tabular-nums">
            <RefreshCw size={13} className={syncing ? 'animate-spin' : ''} aria-hidden="true" />
            Sync {pendingCount} queued {pendingCount === 1 ? 'item' : 'items'}
          </span>
          <button
            type="button"
            disabled={syncing}
            onClick={() => void handleSyncNow()}
            className="rounded-md bg-white/20 px-2.5 py-1 text-xs font-semibold hover:bg-white/30 disabled:opacity-60"
          >
            {syncing ? 'Syncing…' : 'Sync now'}
          </button>
          <button
            type="button"
            onClick={() => setOutboxOpen(true)}
            className="rounded-md bg-white/15 px-2.5 py-1 text-xs font-semibold hover:bg-white/25"
          >
            Inspect
          </button>
        </div>
      )}

      {isOnline && !syncError && conflictCount > 0 && (
        <div
          role="alert"
          className="relative z-30 flex flex-wrap items-center justify-center gap-2.5 border-b border-white/10 bg-[rgb(var(--color-negative))] px-3 py-2 text-center text-xs font-medium text-white shadow-xs"
        >
          <span className="inline-flex items-center gap-1.5 tabular-nums">
            <Inbox size={13} aria-hidden="true" />
            {conflictCount} offline {conflictCount === 1 ? 'expense needs' : 'expenses need'}{' '}
            attention
          </span>
          <button
            type="button"
            onClick={() => setOutboxOpen(true)}
            className="rounded-md bg-white/20 px-2.5 py-1 text-xs font-semibold hover:bg-white/30"
          >
            Review
          </button>
        </div>
      )}

      <main className="flex-1">{children}</main>
      {!hideBottomNav && <BottomNav />}

      <OfflineOutboxModal
        open={outboxOpen}
        isOnline={isOnline}
        onClose={() => setOutboxOpen(false)}
        onSyncNow={handleSyncNow}
        onQueueUpdated={refreshQueueStatus}
      />

      {quickSplitDetail !== null && (
        <Suspense
          fallback={
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45">
              <Spinner size={28} />
            </div>
          }
        >
          <QuickSplitModal
            initialFriendId={quickSplitDetail.friendId}
            initialGroupId={quickSplitDetail.groupId}
            onClose={() => setQuickSplitDetail(null)}
          />
        </Suspense>
      )}
    </div>
  );
}
