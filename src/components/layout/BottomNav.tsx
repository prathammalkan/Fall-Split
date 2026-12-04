import { NavLink, useLocation } from 'react-router-dom';
import { Home, Users, Layers, Activity, User } from 'lucide-react';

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
    exact: true,
    preload: () => import('../../pages/app/HomePage'),
  },
  {
    to: '/friends',
    icon: Users,
    label: 'Friends',
    exact: false,
    preload: () => import('../../pages/app/FriendsPage'),
  },
  {
    to: '/groups',
    icon: Layers,
    label: 'Groups',
    exact: false,
    preload: () => import('../../pages/app/GroupsPage'),
  },
  {
    to: '/activity',
    icon: Activity,
    label: 'Activity',
    exact: false,
    preload: () => import('../../pages/app/ActivityPage'),
  },
  {
    to: '/profile',
    icon: User,
    label: 'Profile',
    exact: false,
    preload: () => import('../../pages/app/ProfilePage'),
  },
] as const;

export function BottomNav() {
  const location = useLocation();

  return (
    <nav className="bottom-nav select-none" aria-label="Main navigation">
      <div className="mx-auto flex max-w-screen-md items-stretch justify-around">
        {navItems.map(({ to, icon: Icon, label, exact, preload }) => {
          const isActive = exact ? location.pathname === to : location.pathname.startsWith(to);
          const warmChunk = () => {
            if (shouldPrefetchOnInteraction()) {
              void preload();
            }
          };
          return (
            <NavLink
              key={to}
              to={to}
              onPointerDown={warmChunk}
              onTouchStart={warmChunk}
              onMouseEnter={warmChunk}
              className={`group flex min-h-[58px] flex-1 flex-col items-center justify-center gap-1 px-2 py-2 transition-transform duration-100 active:scale-95 ${
                isActive
                  ? 'text-[rgb(var(--color-accent-text))]'
                  : 'text-muted hover:text-secondary'
              }`}
              aria-label={label}
              aria-current={isActive ? 'page' : undefined}
            >
              <span
                className={`flex h-7 w-12 items-center justify-center rounded-full transition-colors duration-150 ${
                  isActive
                    ? 'bg-[rgb(var(--color-accent-bright)/0.2)] ring-1 ring-[rgb(var(--color-accent-bright)/0.3)]'
                    : 'group-hover:bg-[var(--surface-control)]'
                }`}
              >
                <Icon size={20} strokeWidth={isActive ? 2.4 : 1.75} aria-hidden="true" />
              </span>
              <span
                className={`text-[11px] leading-none ${isActive ? 'font-bold' : 'font-medium'}`}
              >
                {label}
              </span>
            </NavLink>
          );
        })}
      </div>
    </nav>
  );
}
