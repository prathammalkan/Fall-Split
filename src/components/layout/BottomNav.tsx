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
              className={`flex min-h-[56px] flex-1 flex-col items-center justify-center gap-1 px-3 py-2.5 transition-transform duration-75 active:scale-95 ${
                isActive
                  ? 'text-[rgb(var(--color-accent-text))]'
                  : 'text-muted hover:text-secondary'
              }`}
              aria-label={label}
              aria-current={isActive ? 'page' : undefined}
            >
              <Icon size={22} strokeWidth={isActive ? 2.5 : 1.75} aria-hidden="true" />
              <span className={`text-[10px] font-medium ${isActive ? 'font-semibold' : ''}`}>
                {label}
              </span>
            </NavLink>
          );
        })}
      </div>
    </nav>
  );
}
