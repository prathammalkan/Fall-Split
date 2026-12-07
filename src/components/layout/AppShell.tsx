import { useEffect, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { RefreshCw, WifiOff, AlertCircle, Inbox } from 'lucide-react';
import { BottomNav } from './BottomNav';
import { OfflineOutboxModal } from '../ui/OfflineOutboxModal';
import { useOnlineStatus } from '../../hooks/useOnlineStatus';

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

  useEffect(() => {
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
    if (typeof window.scrollTo === 'function') {
      window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
    }
  }, [pathname]);

  useEffect(() => {
    const handleOpen = () => setOutboxOpen(true);
    window.addEventListener('fs:open-outbox-inspector', handleOpen);
    return () => {
      window.removeEventListener('fs:open-outbox-inspector', handleOpen);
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
    <div className={`app-shell${hideBottomNav ? ' app-shell-no-nav' : ''}`}>
      <div
        aria-hidden="true"
        className="chrome-bar pointer-events-none fixed inset-x-0 top-0 z-40 h-[env(safe-area-inset-top)]"
      />
      {!isOnline && (
        <div
          role="status"
          className="relative z-30 flex flex-wrap items-center justify-center gap-2 border-b border-black/10 bg-[rgb(var(--color-pending))] px-3 py-2 text-center text-xs font-medium text-white"
        >
          <span className="inline-flex items-center gap-1.5">
            <WifiOff size={14} aria-hidden="true" />
            Offline — changes saved on device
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
          className="relative z-30 flex flex-wrap items-center justify-center gap-2 border-b border-black/10 bg-[rgb(var(--color-negative))] px-3 py-2 text-center text-xs font-medium text-white"
        >
          <span className="inline-flex items-center gap-1.5">
            <AlertCircle size={14} aria-hidden="true" />
            {syncError}
            {pendingCount > 0 ? ` (${pendingCount} queued)` : ''}
          </span>
          <button
            type="button"
            disabled={syncing}
            className="rounded-full bg-white/20 px-2.5 py-0.5 text-xs font-semibold hover:bg-white/30 disabled:opacity-60"
            onClick={() => void handleSyncNow()}
          >
            {syncing ? 'Syncing…' : 'Retry now'}
          </button>
          <button
            type="button"
            onClick={() => setOutboxOpen(true)}
            className="rounded-full bg-white/20 px-2.5 py-0.5 text-xs font-semibold hover:bg-white/30"
          >
            Review
          </button>
        </div>
      )}

      {isOnline && !syncError && pendingCount > 0 && (
        <div
          role="status"
          className="relative z-30 flex flex-wrap items-center justify-center gap-2.5 border-b border-black/10 bg-[rgb(var(--color-accent))] px-3 py-2 text-center text-xs font-medium text-white"
        >
          <span className="inline-flex items-center gap-1.5 tabular-nums">
            <RefreshCw size={13} className={syncing ? 'animate-spin' : ''} aria-hidden="true" />
            Sync {pendingCount} queued {pendingCount === 1 ? 'item' : 'items'}
          </span>
          <button
            type="button"
            disabled={syncing}
            className="rounded-full bg-white/20 px-2.5 py-0.5 text-xs font-semibold hover:bg-white/30 disabled:opacity-60"
            onClick={() => void handleSyncNow()}
          >
            {syncing ? 'Syncing…' : 'Sync now'}
          </button>
          <button
            type="button"
            onClick={() => setOutboxOpen(true)}
            className="rounded-full bg-white/20 px-2.5 py-0.5 text-xs font-semibold hover:bg-white/30"
          >
            Details
          </button>
        </div>
      )}

      {isOnline && !syncError && pendingCount === 0 && conflictCount > 0 && (
        <div
          role="alert"
          className="relative z-30 flex flex-wrap items-center justify-center gap-2.5 border-b border-black/10 bg-[rgb(var(--color-pending))] px-3 py-2 text-center text-xs font-medium text-white"
        >
          <span className="inline-flex items-center gap-1.5 tabular-nums">
            <Inbox size={13} aria-hidden="true" />
            {conflictCount} offline {conflictCount === 1 ? 'expense' : 'expenses'} needs attention
          </span>
          <button
            type="button"
            onClick={() => setOutboxOpen(true)}
            className="rounded-full bg-white/20 px-2.5 py-0.5 text-xs font-semibold hover:bg-white/30"
          >
            Review
          </button>
        </div>
      )}

      <main className="flex-1" id="main-content">
        {children}
      </main>

      {!hideBottomNav && <BottomNav />}

      {outboxOpen && (
        <OfflineOutboxModal
          open={outboxOpen}
          isOnline={isOnline}
          onClose={() => setOutboxOpen(false)}
          onSyncNow={handleSyncNow}
          onQueueUpdated={refreshQueueStatus}
        />
      )}
    </div>
  );
}
