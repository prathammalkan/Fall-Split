import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { format } from 'date-fns';
import {
  Activity,
  Bell,
  CheckCircle2,
  ChevronRight,
  Layers,
  Plus,
  RefreshCw,
  Users,
} from 'lucide-react';
import { useAuth } from '../auth/AuthContext';
import { useHomeData } from './useHomeData';
import { ROUTES } from '../../app/routes';
import { formatINR } from '../../lib/formatINR';
import { parseLocalDate } from '../../lib/date';
import { Avatar } from '../../components/ui/Avatar';
import { CategoryBadge, GroupBadge } from '../../components/ui/CategoryIcon';
import { LogoFull } from '../../components/brand/Logo';

export function HomePage() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const { data, unreadCount, loadState, refreshing, reload } = useHomeData(user?.id);
  const [balanceFilter, setBalanceFilter] = useState<'all' | 'owe' | 'owed'>('all');

  const visibleFriends = useMemo(() => {
    if (!data) return [];
    if (balanceFilter === 'owe') return data.friends.filter((f) => f.netPaise < 0);
    if (balanceFilter === 'owed') return data.friends.filter((f) => f.netPaise > 0);
    return data.friends;
  }, [data, balanceFilter]);

  const showFilterTabs = Boolean(
    data && data.friends.length > 2 && data.owedToPaise > 0 && data.owingPaise > 0
  );

  return (
    <div>
      <header className="page-header">
        <div className="flex min-h-[52px] items-center justify-between gap-2 px-4 py-2">
          <LogoFull />
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => void reload(true)}
              className="btn-ghost h-9 min-h-9 w-9 min-w-9 rounded-full p-0"
              aria-label="Refresh balances"
              disabled={loadState === 'loading' || refreshing}
            >
              <RefreshCw
                size={17}
                className={loadState === 'loading' || refreshing ? 'animate-spin' : ''}
              />
            </button>
            <Link
              to={ROUTES.activity}
              className="btn-ghost h-9 min-h-9 w-9 min-w-9 rounded-full p-0"
              aria-label="Activity"
              title="Activity"
            >
              <Activity size={18} aria-hidden="true" />
            </Link>
            <Link
              to={ROUTES.notifications}
              className="btn-ghost relative h-9 min-h-9 w-9 min-w-9 rounded-full p-0"
              aria-label={
                unreadCount > 0 ? `Notifications (${unreadCount} unread)` : 'Notifications'
              }
            >
              <Bell size={18} aria-hidden="true" />
              {unreadCount > 0 && (
                <span
                  className="absolute top-2 right-2 h-2 w-2 rounded-full bg-[rgb(var(--color-accent))] ring-2 ring-[rgb(var(--color-bg))]"
                  aria-hidden="true"
                />
              )}
            </Link>
          </div>
        </div>
      </header>

      <div className="page-content">
        {loadState === 'error' && (
          <div className="card mb-4 py-8 text-center" role="alert">
            <p className="text-primary mb-1 text-sm font-semibold">Could not load balances</p>
            <p className="text-muted mb-3.5 text-xs">Check your internet connection and retry.</p>
            <button
              type="button"
              onClick={() => void reload(true)}
              className="btn-secondary rounded-full px-4 text-xs"
            >
              Try again
            </button>
          </div>
        )}

        {loadState === 'loading' && (
          <div className="space-y-4" aria-label="Loading balances" role="status">
            <div className="skeleton h-40 w-full rounded-[24px]" />
            <div className="card space-y-3">
              <div className="skeleton h-11 w-full" />
              <div className="skeleton h-11 w-full" />
            </div>
            <div className="card space-y-3">
              <div className="skeleton h-11 w-full" />
              <div className="skeleton h-11 w-full" />
            </div>
          </div>
        )}

        {loadState === 'loaded' && data && (
          <div className="space-y-6">
            <section className="balance-hero" aria-live="polite">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-xs font-medium tracking-wide text-white/65">Overall balance</p>
                  {data.netPaise > 0 ? (
                    <div className="mt-1.5">
                      <p className="text-[28px] leading-none font-extrabold tracking-[-0.03em] text-white tabular-nums">
                        +{formatINR(data.netPaise)}
                      </p>
                      <p className="mt-1.5 text-xs font-medium text-emerald-300">Owed to you</p>
                    </div>
                  ) : data.netPaise < 0 ? (
                    <div className="mt-1.5">
                      <p className="text-[28px] leading-none font-extrabold tracking-[-0.03em] text-white tabular-nums">
                        -{formatINR(Math.abs(data.netPaise))}
                      </p>
                      <p className="mt-1.5 text-xs font-medium text-rose-300">You owe overall</p>
                    </div>
                  ) : (
                    <div className="mt-2 flex items-center gap-2">
                      <CheckCircle2
                        size={20}
                        className="flex-shrink-0 text-emerald-400"
                        aria-hidden="true"
                      />
                      <p className="text-[20px] font-bold tracking-tight text-white">
                        All settled up
                      </p>
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => navigate(ROUTES.newExpense)}
                  className="inline-flex min-h-9 flex-shrink-0 items-center gap-1.5 rounded-full bg-white/14 px-3.5 py-2 text-xs font-semibold text-white ring-1 ring-white/20 backdrop-blur-md transition-all hover:bg-white/22 active:scale-95"
                >
                  <Plus size={14} strokeWidth={2.5} aria-hidden="true" />
                  Split bill
                </button>
              </div>

              <div className="mt-5 grid grid-cols-2 gap-4 border-t border-white/10 pt-3.5">
                <div className="text-left">
                  <p className="text-[11px] font-medium text-white/60">Owed to you</p>
                  <p className="mt-0.5 text-[15px] font-semibold text-emerald-300 tabular-nums">
                    {formatINR(data.owedToPaise)}
                  </p>
                </div>
                <div className="border-l border-white/10 pl-4 text-left">
                  <p className="text-[11px] font-medium text-white/60">You owe</p>
                  <p className="mt-0.5 text-[15px] font-semibold text-rose-300 tabular-nums">
                    {formatINR(data.owingPaise)}
                  </p>
                </div>
              </div>
            </section>

            {/* Unsettled Friends */}
            <section>
              <div className="mb-2 flex items-center justify-between gap-2 px-1">
                <h2 className="section-title">Friends</h2>
                {showFilterTabs ? (
                  <div className="segmented grid-cols-3 text-[11px]" role="tablist">
                    {(
                      [
                        ['all', 'All'],
                        ['owe', 'You owe'],
                        ['owed', 'Owed'],
                      ] as const
                    ).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        role="tab"
                        aria-selected={balanceFilter === key}
                        onClick={() => setBalanceFilter(key)}
                        className={`segmented-item px-2.5 py-1 ${
                          balanceFilter === key ? 'segmented-item-active' : 'text-muted'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                ) : (
                  <Link
                    to={ROUTES.friends}
                    className="accent text-xs font-semibold hover:underline"
                  >
                    View all
                  </Link>
                )}
              </div>

              {data.friends.length > 0 ? (
                <div className="card overflow-hidden p-0">
                  {visibleFriends.map((item) => {
                    const theyOweYou = item.netPaise > 0;
                    return (
                      <Link
                        key={item.userId}
                        to={ROUTES.friendDetail(item.userId)}
                        className="fs-list-item"
                      >
                        <Avatar
                          src={item.profile.avatar_url}
                          name={item.profile.display_name}
                          size={40}
                        />
                        <div className="min-w-0 flex-1">
                          <p className="text-primary truncate text-[14.5px] font-medium">
                            {item.profile.display_name}
                          </p>
                          <p className="text-muted truncate text-xs">@{item.profile.username}</p>
                        </div>
                        <div className="flex-shrink-0 text-right">
                          <p
                            className={`text-sm font-semibold tabular-nums ${
                              theyOweYou ? 'amount-positive' : 'amount-negative'
                            }`}
                          >
                            {formatINR(Math.abs(item.netPaise))}
                          </p>
                          <p className="text-muted text-[11px]">
                            {theyOweYou ? 'owes you' : 'you owe'}
                          </p>
                        </div>
                        <ChevronRight
                          size={16}
                          className="text-muted/70 flex-shrink-0"
                          aria-hidden="true"
                        />
                      </Link>
                    );
                  })}
                </div>
              ) : (
                <div className="card overflow-hidden p-0">
                  <Link to={ROUTES.friends} className="fs-list-item">
                    <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl bg-[rgb(var(--color-accent)/0.12)] text-[rgb(var(--color-accent-text))]">
                      <Users size={18} aria-hidden="true" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-primary text-[14px] font-medium">
                        No unsettled friend balances
                      </p>
                      <p className="text-muted text-xs">Find friends or share your invite QR</p>
                    </div>
                    <ChevronRight
                      size={16}
                      className="text-muted/70 flex-shrink-0"
                      aria-hidden="true"
                    />
                  </Link>
                </div>
              )}
            </section>

            {/* Groups */}
            <section>
              <div className="mb-2 flex items-center justify-between gap-2 px-1">
                <h2 className="section-title">Groups</h2>
                <Link to={ROUTES.groups} className="accent text-xs font-semibold hover:underline">
                  See all
                </Link>
              </div>
              {data.groups.length > 0 ? (
                <div className="card overflow-hidden p-0">
                  {data.groups.map((g) => (
                    <Link key={g.id} to={ROUTES.groupDetail(g.id)} className="fs-list-item">
                      <GroupBadge type={g.type} size={40} />
                      <p className="text-primary min-w-0 flex-1 truncate text-[14.5px] font-medium">
                        {g.name}
                      </p>
                      {g.netPaise !== 0 ? (
                        <div className="flex-shrink-0 text-right">
                          <p
                            className={`text-sm font-semibold tabular-nums ${
                              g.netPaise > 0 ? 'amount-positive' : 'amount-negative'
                            }`}
                          >
                            {formatINR(Math.abs(g.netPaise))}
                          </p>
                          <p className="text-muted text-[11px]">
                            {g.netPaise > 0 ? 'owed' : 'you owe'}
                          </p>
                        </div>
                      ) : (
                        <span className="text-muted flex-shrink-0 text-xs font-medium">
                          Settled
                        </span>
                      )}
                      <ChevronRight
                        size={16}
                        className="text-muted/70 flex-shrink-0"
                        aria-hidden="true"
                      />
                    </Link>
                  ))}
                </div>
              ) : (
                <div className="card overflow-hidden p-0">
                  <Link to={ROUTES.newGroup} className="fs-list-item">
                    <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl bg-indigo-500/12 text-indigo-600 dark:bg-indigo-400/15 dark:text-indigo-400">
                      <Layers size={18} aria-hidden="true" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-primary text-[14px] font-medium">Create a group</p>
                      <p className="text-muted text-xs">
                        Keep trips, roommates, or dinners organized
                      </p>
                    </div>
                    <ChevronRight
                      size={16}
                      className="text-muted/70 flex-shrink-0"
                      aria-hidden="true"
                    />
                  </Link>
                </div>
              )}
            </section>

            {/* Recent Activity */}
            {data.recentExpenses.length > 0 && (
              <section>
                <div className="mb-2 flex items-center justify-between gap-2 px-1">
                  <h2 className="section-title">Recent activity</h2>
                  <Link
                    to={ROUTES.activity}
                    className="accent text-xs font-semibold hover:underline"
                  >
                    See all
                  </Link>
                </div>
                <div className="card overflow-hidden p-0">
                  {data.recentExpenses.map((exp) => (
                    <Link key={exp.id} to={ROUTES.expenseDetail(exp.id)} className="fs-list-item">
                      <CategoryBadge category={exp.category} size={38} />
                      <div className="min-w-0 flex-1">
                        <p className="text-primary truncate text-[14.5px] font-medium">
                          {exp.title}
                        </p>
                        <p className="text-muted text-xs">
                          {format(
                            parseLocalDate(exp.expenseDate) ?? new Date(exp.expenseDate),
                            'MMM d'
                          )}
                          {exp.category ? ` · ${exp.category}` : ''}
                        </p>
                      </div>
                      <div className="flex-shrink-0 text-right">
                        {exp.userNetPaise !== 0 ? (
                          <>
                            <p
                              className={`text-sm font-semibold tabular-nums ${
                                exp.userNetPaise > 0 ? 'amount-positive' : 'amount-negative'
                              }`}
                            >
                              {exp.userNetPaise > 0 ? '+' : '-'}
                              {formatINR(Math.abs(exp.userNetPaise))}
                            </p>
                            <p className="text-muted text-[11px] tabular-nums">
                              of {formatINR(exp.totalPaise)}
                            </p>
                          </>
                        ) : (
                          <p className="text-secondary text-sm font-medium tabular-nums">
                            {formatINR(exp.totalPaise)}
                          </p>
                        )}
                      </div>
                      <ChevronRight
                        size={16}
                        className="text-muted/70 flex-shrink-0"
                        aria-hidden="true"
                      />
                    </Link>
                  ))}
                </div>
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
