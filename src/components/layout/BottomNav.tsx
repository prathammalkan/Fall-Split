import { Link, useLocation } from 'react-router-dom';
import { Home, Users, Activity, User, Plus } from 'lucide-react';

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

const leftNavItems = [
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
] as const;

const rightNavItems = [
  {
    to: '/activity',
    icon: Activity,
    label: 'Activity',
    matchPaths: ['/activity'] as const,
    exact: false,
    preload: () => import('../../pages/app/ActivityPage'),
  },
  {
    to: '/profile',
    icon: User,
    label: 'Account',
    matchPaths: ['/profile'] as const,
    exact: false,
    preload: () => import('../../pages/app/ProfilePage'),
  },
] as const;

const preloadAddExpense = () => {
  if (shouldPrefetchOnInteraction()) {
    void import('../../pages/app/AddExpensePage');
  }
};

export function BottomNav() {
  const location = useLocation();

  const renderTab = ({
    to,
    icon: Icon,
    label,
    matchPaths,
    exact,
    preload,
  }: (typeof leftNavItems)[number] | (typeof rightNavItems)[number]) => {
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
        className={`flex min-h-[46px] flex-1 flex-col items-center justify-center gap-1 rounded-2xl px-1 py-1 transition-all duration-150 active:scale-95 ${
          isActive
            ? 'text-[rgb(var(--color-accent-text))]'
            : 'text-muted hover:text-primary'
        }`}
        aria-label={label}
        aria-current={isActive ? 'page' : undefined}
      >
        <Icon size={20} strokeWidth={isActive ? 2.35 : 1.75} aria-hidden="true" />
        <span
          className={`text-[10.5px] leading-none tracking-tight ${
            isActive ? 'font-semibold' : 'font-medium'
          }`}
        >
          {label}
        </span>
      </Link>
    );
  };

  return (
    <nav className="bottom-nav select-none" aria-label="Main navigation">
      <div className="bottom-nav-inner">
        {leftNavItems.map(renderTab)}

        <Link
          to="/expenses/new"
          onPointerDown={preloadAddExpense}
          onTouchStart={preloadAddExpense}
          onMouseEnter={preloadAddExpense}
          className="btn-fab mx-2 flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-full transition-transform duration-150 hover:brightness-105 active:scale-92"
          aria-label="Add expense"
          title="Add expense"
        >
          <Plus size={21} strokeWidth={2.5} aria-hidden="true" />
        </Link>

        {rightNavItems.map(renderTab)}
      </div>
    </nav>
  );
}
