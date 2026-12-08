import { useEffect, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { WifiOff } from 'lucide-react';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { BottomNav } from './BottomNav';
import { shouldHideBottomNav } from './routes';

export function AppShell({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const isOnline = useOnlineStatus();
  const hideBottomNav = shouldHideBottomNav(pathname);

  useEffect(() => {
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
    if (typeof window.scrollTo === 'function') {
      window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
    }
  }, [pathname]);

  return (
    <div className={`app-shell${hideBottomNav ? 'app-shell-no-nav' : ''}`}>
      {!isOnline && (
        <div
          role="status"
          className="relative z-40 flex items-center justify-center gap-1.5 border-b border-black/10 bg-[rgb(var(--color-pending))] px-3 py-1.5 text-center text-xs font-medium text-white"
        >
          <WifiOff size={13} aria-hidden="true" />
          <span>You&apos;re offline — reconnect to sync changes</span>
        </div>
      )}

      <main className="flex-1" id="main-content">
        {children}
      </main>

      {!hideBottomNav && <BottomNav />}
    </div>
  );
}
