import { useState, type ReactNode } from 'react';
import { RefreshCw, WifiOff, AlertCircle } from 'lucide-react';
import { BottomNav } from './BottomNav';
import { useOnlineStatus } from '../../hooks/useOnlineStatus';

export function AppShell({ children }: { children: ReactNode }) {
  const { isOnline, syncError, pendingCount, retrySync } = useOnlineStatus();
  const [syncing, setSyncing] = useState(false);

  const handleSyncNow = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      await retrySync();
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div className="app-shell">
      {!isOnline && (
        <div
          role="status"
          className="sticky top-0 z-40 flex flex-wrap items-center justify-center gap-2 bg-[rgb(var(--color-pending))] px-3 py-2 text-center text-xs font-medium text-white"
        >
          <span className="inline-flex items-center gap-1.5">
            <WifiOff size={14} aria-hidden="true" />
            Offline — expenses saved on this device will sync when you reconnect
          </span>
          {pendingCount > 0 && (
            <span className="rounded-full bg-white/20 px-2 py-0.5 text-[11px] font-semibold tabular-nums">
              {pendingCount} queued
            </span>
          )}
        </div>
      )}
      {isOnline && syncError && (
        <div
          role="alert"
          className="sticky top-0 z-40 flex flex-wrap items-center justify-center gap-2 bg-[rgb(var(--color-negative))] px-3 py-2 text-center text-xs font-medium text-white"
        >
          <span className="inline-flex items-center gap-1.5">
            <AlertCircle size={14} aria-hidden="true" />
            {syncError}
            {pendingCount > 0 ? ` (${pendingCount} queued)` : ''}
          </span>
          <button
            type="button"
            disabled={syncing}
            className="rounded-md bg-white/15 px-2.5 py-1 text-xs font-semibold underline-offset-2 hover:bg-white/25 disabled:opacity-60"
            onClick={() => void handleSyncNow()}
          >
            {syncing ? 'Syncing…' : 'Retry now'}
          </button>
        </div>
      )}
      {isOnline && !syncError && pendingCount > 0 && (
        <div
          role="status"
          className="sticky top-0 z-40 flex flex-wrap items-center justify-center gap-2.5 bg-[rgb(var(--color-accent))] px-3 py-2 text-center text-xs font-medium text-white"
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
        </div>
      )}
      <main className="flex-1">{children}</main>
      <BottomNav />
    </div>
  );
}
