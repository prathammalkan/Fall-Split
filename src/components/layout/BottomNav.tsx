import { Link, useLocation } from 'react-router-dom';
import { Home, Users, Activity, Plus } from 'lucide-react';

interface NetworkInformationLike {
  saveData?: boolean;
  effectiveType?: string;
}

function shouldPrefetchOnInteraction(): boolean {
  if (typeof navigator === 'undefined') return true;
  const conn = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
  if (!conn) return true;
  if (conn.saveData) return false;
  return conn.effectiveType !== '2g' && conn.effectiveType !== 'slow-2g';
}

const navItems = [
  {
    to: '/',
    icon: Home,
    label: 'Home',
    matchPaths: ['/'] as const,
    exact: true,
    preload: () => import('../../pages/app/HomePage'),
  },
  {
    to: '/people',
    icon: Users,
    label: 'People',
    matchPaths: ['/people', '/friends', '/groups'] as const,
    exact: false,
    preload: () => import('../../pages/app/PeoplePage'),
  },
  {
    to: '/activity',
    icon: Activity,
    label: 'Activity',
    matchPaths: ['/activity'] as const,
    exact: false,
    preload: () => import('../../pages/app/ActivityPage'),
  },
] as const;

const preloadQuickSplit = () => {
  if (shouldPrefetchOnInteraction()) {
    void import('../ui/QuickSplitModal');
    void import('../../pages/app/AddExpensePage');
  }
};

export function BottomNav() {
  const location = useLocation();

  return (
    <nav className="bottom-nav select-none" aria-label="Main navigation">
      <div className="bottom-nav-inner">
        {navItems.map(({ to, icon: Icon, label, matchPaths, exact, preload }) => {
          const isActive = exact
            ? location.pathname === to
            : matchPaths.some((prefix) => location.pathname.startsWith(prefix));
          const warmChunk = () => {
            if (shouldPrefetchOnInteraction()) {
              void preload();
            }
          };
          return (
            <Link
              key={to}
              to={to}
              onPointerDown={warmChunk}
              onTouchStart={warmChunk}
              onMouseEnter={warmChunk}
              className={`group flex min-h-[48px] flex-1 flex-col items-center justify-center gap-0.5 rounded-[20px] px-2 py-1.5 transition-all duration-150 active:scale-95 ${
                isActive
                  ? 'bg-[rgb(var(--color-accent-bright)/0.2)] text-[rgb(var(--color-accent-text))] ring-1 ring-[rgb(var(--color-accent-bright)/0.3)]'
                  : 'text-muted hover:text-secondary hover:bg-[var(--surface-control)]'
              }`}
              aria-label={label}
              aria-current={isActive ? 'page' : undefined}
            >
              <Icon size={19} strokeWidth={isActive ? 2.4 : 1.85} aria-hidden="true" />
              <span
                className={`text-[10px] leading-none ${isActive ? 'font-bold' : 'font-medium'}`}
              >
                {label}
              </span>
            </Link>
          );
        })}

        <button
          type="button"
          onClick={() => window.dispatchEvent(new CustomEvent('fs:open-quick-split'))}
          onPointerDown={preloadQuickSplit}
          onTouchStart={preloadQuickSplit}
          onMouseEnter={preloadQuickSplit}
          className="btn-primary min-h-[48px] flex-shrink-0 gap-1.5 rounded-[20px] px-4 py-2 text-xs font-bold shadow-md"
          aria-label="Quick split expense"
        >
          <Plus size={17} strokeWidth={2.6} aria-hidden="true" />
          <span>Split</span>
        </button>
      </div>
    </nav>
  );
}
