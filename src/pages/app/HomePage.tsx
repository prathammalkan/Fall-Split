import { useEffect, useState, useCallback, useMemo } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { format } from 'date-fns';
import {
  Bell,
  ChevronRight,
  Plus,
  RefreshCw,
  Users,
  Layers,
  Receipt,
  CheckCircle2,
  UserPlus,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { readCache, writeCache, CacheKey } from '../../lib/pageCache';
import { supabase } from '../../lib/supabase';
import { formatINR } from '../../lib/formatINR';
import { parseLocalDate } from '../../lib/date';
import { syncAppBadge } from '../../lib/pushNotifications';
import { Avatar } from '../../components/ui/Avatar';
import { Spinner } from '../../components/ui/Spinner';
import { LogoFull } from '../../components/brand/Logo';
import type { Group, Profile } from '../../types';

interface FriendBalance {
  userId: string;
  profile: Profile;
  netPaise: number;
}

interface HomeGroupItem {
  id: string;
  name: string;
  type: Group['type'];
  netPaise: number;
}

interface HomeExpenseItem {
  id: string;
  title: string;
  expenseDate: string;
  category: string | null;
  totalPaise: number;
  userNetPaise: number;
}

interface HomeData {
  netPaise: number;
  owedToPaise: number;
  owingPaise: number;
  friends: FriendBalance[];
  groups: HomeGroupItem[];
  recentExpenses: HomeExpenseItem[];
}

interface HomeSnapshot {
  data: HomeData;
  unreadCount: number;
  refreshedAt: number;
}

type LoadState = 'loading' | 'loaded' | 'error';

const GROUP_ICONS: Record<string, string> = {
  trip: '🌊',
  household: '🏠',
  event: '🎉',
  custom: '📋',
};

function normalizeHomeData(raw: Partial<HomeData> | null | undefined): HomeData {
  return {
    netPaise: typeof raw?.netPaise === 'number' ? raw.netPaise : 0,
    owedToPaise: typeof raw?.owedToPaise === 'number' ? raw.owedToPaise : 0,
    owingPaise: typeof raw?.owingPaise === 'number' ? raw.owingPaise : 0,
    friends: Array.isArray(raw?.friends) ? raw.friends : [],
    groups: Array.isArray(raw?.groups) ? raw.groups : [],
    recentExpenses: Array.isArray(raw?.recentExpenses) ? raw.recentExpenses : [],
  };
}

export function HomePage() {
  const { user, emailVerified, resendVerificationEmail } = useAuth();
  const navigate = useNavigate();
  const [data, setData] = useState<HomeData | null>(null);
  const [loadState, setLoadState] = useState<LoadState>('loading');
  const [refreshing, setRefreshing] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [balanceFilter, setBalanceFilter] = useState<'all' | 'owe' | 'owed'>('all');
  const [resendState, setResendState] = useState<'idle' | 'sending' | 'sent' | 'error'>('idle');
  const [resendMessage, setResendMessage] = useState<string | null>(null);

  const loadHomeData = useCallback(
    async (forceRefresh = false) => {
      if (!user) return;
      const userId = user.id;
      const { data: cached, isStale } = readCache<HomeSnapshot>(userId, CacheKey.homeBalances);
      const hasLegacyCacheShape =
        cached !== null &&
        (!Array.isArray(cached.data?.groups) || !Array.isArray(cached.data?.recentExpenses));
      if (cached !== null) {
        setData(normalizeHomeData(cached.data));
        setUnreadCount(typeof cached.unreadCount === 'number' ? cached.unreadCount : 0);
        setLoadState('loaded');
        if (!isStale && !hasLegacyCacheShape && !forceRefresh) {
          return;
        }
        setRefreshing(true);
      } else {
        setLoadState('loading');
      }

      try {
        const [
          balancesRes,
          groupMembersRes,
          groupBalancesRes,
          paidRes,
          sharesRes,
          unreadRes,
        ] = await Promise.all([
          supabase.rpc('get_friend_balances'),
          Promise.resolve(
            supabase
              .from('group_members')
              .select('group_id, groups (id, name, type, archived_at)')
              .eq('user_id', user.id)
              .is('removed_at', null)
          ).catch(() => ({ data: [], error: null })),
          Promise.resolve(supabase.rpc('get_user_group_net_balances')).catch(() => ({
            data: [],
            error: null,
          })),
          Promise.resolve(
            supabase
              .from('expense_payers')
              .select(
                'expense_id, amount_paise, expenses (id, title, amount_paise, expense_date, status, category)'
              )
              .eq('user_id', user.id)
              .order('expense_date', { referencedTable: 'expenses', ascending: false })
              .limit(6)
          ).catch(() => ({ data: [], error: null })),
          Promise.resolve(
            supabase
              .from('expense_shares')
              .select(
                'expense_id, amount_paise, expenses (id, title, amount_paise, expense_date, status, category)'
              )
              .eq('user_id', user.id)
              .order('expense_date', { referencedTable: 'expenses', ascending: false })
              .limit(6)
          ).catch(() => ({ data: [], error: null })),
          Promise.resolve(
            supabase
              .from('notifications')
              .select('id', { count: 'exact', head: true })
              .eq('user_id', user.id)
              .is('read_at', null)
          ).catch((err: unknown) => ({ count: 0, error: err })),
        ]);

        if (balancesRes.error) throw balancesRes.error;

        const rawBalances = (balancesRes.data ?? []) as {
          other_user_id: string;
          net_paise: number;
        }[];

        const friends: FriendBalance[] = [];
        let owedToPaise = 0;
        let owingPaise = 0;

        if (rawBalances.length > 0) {
          const otherIds = rawBalances.map((b) => b.other_user_id);
          const { data: profileData, error: profileError } = await supabase
            .from('discoverable_profiles')
            .select('id, username, display_name, avatar_url')
            .in('id', otherIds);
          if (profileError) throw profileError;

          const profiles = (profileData ?? []) as unknown as Profile[];
          const profileMap = new Map<string, Profile>();
          for (const prof of profiles) {
            profileMap.set(prof.id, prof);
          }

          for (const b of rawBalances) {
            if (Math.abs(b.net_paise) < 1) continue;
            const prof = profileMap.get(b.other_user_id) ?? {
              id: b.other_user_id,
              username: 'deleted',
              display_name: 'Deleted User',
              avatar_url: null,
              bio: null,
              upi_id: null,
              created_at: '',
              updated_at: '',
              deleted_at: null,
            };

            if (b.net_paise > 0) owedToPaise += b.net_paise;
            else owingPaise += Math.abs(b.net_paise);

            friends.push({
              userId: b.other_user_id,
              profile: prof,
              netPaise: b.net_paise,
            });
          }

          friends.sort((a, b) => Math.abs(b.netPaise) - Math.abs(a.netPaise));
        }

        // Group balances
        const groupNetMap = new Map<string, number>();
        const rawGroupBalances = (
          (groupBalancesRes as { data?: { group_id: string; net_paise: number }[] | null }).data ??
          []
        );
        for (const gb of rawGroupBalances) {
          groupNetMap.set(gb.group_id, gb.net_paise);
        }

        const rawGroups = (
          (groupMembersRes as { data?: { groups: Group | null }[] | null }).data ?? []
        );
        const groups: HomeGroupItem[] = rawGroups
          .map((row) => row.groups)
          .filter((g): g is Group => Boolean(g) && g?.archived_at == null)
          .map((g) => ({
            id: g.id,
            name: g.name,
            type: g.type,
            netPaise: groupNetMap.get(g.id) ?? 0,
          }))
          .sort((a, b) => Math.abs(b.netPaise) - Math.abs(a.netPaise))
          .slice(0, 4);

        // Recent expenses with signed user impact
        const expenseAcc = new Map<
          string,
          {
            id: string;
            title: string;
            expenseDate: string;
            category: string | null;
            totalPaise: number;
            paidPaise: number;
            sharePaise: number;
          }
        >();

        type JoinedExpenseRow = {
          expense_id: string;
          amount_paise: number;
          expenses: {
            id: string;
            title: string;
            amount_paise: number;
            expense_date: string;
            status?: string;
            category: string | null;
          } | null;
        };

        for (const row of ((paidRes as { data?: JoinedExpenseRow[] | null }).data ?? [])) {
          const exp = row.expenses;
          if (!exp || (exp.status !== 'active' && exp.status !== 'confirmed')) continue;
          const cur = expenseAcc.get(exp.id) ?? {
            id: exp.id,
            title: exp.title,
            expenseDate: exp.expense_date,
            category: exp.category,
            totalPaise: exp.amount_paise,
            paidPaise: 0,
            sharePaise: 0,
          };
          cur.paidPaise += row.amount_paise;
          expenseAcc.set(exp.id, cur);
        }

        for (const row of ((sharesRes as { data?: JoinedExpenseRow[] | null }).data ?? [])) {
          const exp = row.expenses;
          if (!exp || (exp.status !== 'active' && exp.status !== 'confirmed')) continue;
          const cur = expenseAcc.get(exp.id) ?? {
            id: exp.id,
            title: exp.title,
            expenseDate: exp.expense_date,
            category: exp.category,
            totalPaise: exp.amount_paise,
            paidPaise: 0,
            sharePaise: 0,
          };
          cur.sharePaise += row.amount_paise;
          expenseAcc.set(exp.id, cur);
        }

        const recentExpenses: HomeExpenseItem[] = Array.from(expenseAcc.values())
          .sort((a, b) => b.expenseDate.localeCompare(a.expenseDate))
          .slice(0, 4)
          .map((e) => ({
            id: e.id,
            title: e.title,
            expenseDate: e.expenseDate,
            category: e.category,
            totalPaise: e.totalPaise,
            userNetPaise: e.paidPaise - e.sharePaise,
          }));

        const nextData: HomeData = {
          netPaise: owedToPaise - owingPaise,
          owedToPaise,
          owingPaise,
          friends,
          groups,
          recentExpenses,
        };
        const nextUnreadCount = (unreadRes as { count?: number | null }).count ?? 0;

        writeCache<HomeSnapshot>(userId, CacheKey.homeBalances, {
          data: nextData,
          unreadCount: nextUnreadCount,
          refreshedAt: Date.now(),
        });

        setData(nextData);
        setUnreadCount(nextUnreadCount);
        setLoadState('loaded');
        void syncAppBadge(nextUnreadCount);
      } catch {
        if (cached === null) {
          setLoadState('error');
        }
      } finally {
        setRefreshing(false);
      }
    },
    [user]
  );

  useEffect(() => {
    void loadHomeData();
  }, [loadHomeData]);

  useEffect(() => {
    const handleRefresh = () => {
      void loadHomeData(true);
    };
    window.addEventListener('fs:offline-queue-synced', handleRefresh);
    window.addEventListener('fs:push-received', handleRefresh);
    window.addEventListener('fs:ledger-updated', handleRefresh);
    return () => {
      window.removeEventListener('fs:offline-queue-synced', handleRefresh);
      window.removeEventListener('fs:push-received', handleRefresh);
      window.removeEventListener('fs:ledger-updated', handleRefresh);
    };
  }, [loadHomeData]);

  const handleResendVerification = async () => {
    if (!user?.email || resendState === 'sending') return;
    setResendState('sending');
    setResendMessage(null);
    const { error } = await resendVerificationEmail(user.email, '/');
    if (error) {
      setResendState('error');
      setResendMessage('Could not send verification email. Please retry shortly.');
      return;
    }
    setResendState('sent');
    setResendMessage('Verification email sent. Check your inbox.');
  };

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
    <div className="page-content">
      <header className="mb-4 flex items-center justify-between gap-2">
        <LogoFull />
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => void loadHomeData(true)}
            className="btn-ghost min-h-10 min-w-10 rounded-full p-2"
            aria-label="Refresh balances"
            disabled={loadState === 'loading' || refreshing}
          >
            <RefreshCw
              size={18}
              className={loadState === 'loading' || refreshing ? 'animate-spin' : ''}
            />
          </button>
          <Link
            to="/notifications"
            className="btn-ghost relative min-h-10 min-w-10 rounded-full p-2"
            aria-label={unreadCount > 0 ? `Notifications (${unreadCount} unread)` : 'Notifications'}
          >
            <Bell size={19} aria-hidden="true" />
            {unreadCount > 0 && (
              <span
                className="absolute top-1.5 right-1.5 h-2 w-2 rounded-full bg-[rgb(var(--color-accent))]"
                aria-hidden="true"
              />
            )}
          </Link>
        </div>
      </header>

      {!emailVerified && (
        <div
          className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[rgb(var(--color-pending)/0.35)] bg-[rgb(var(--color-pending)/0.1)] p-3"
          role="alert"
        >
          <div className="min-w-0 flex-1">
            <p className="text-xs font-medium text-[rgb(var(--color-pending))]">
              Verify your email to send invites and split expenses.
            </p>
            {resendMessage && (
              <p
                className={`mt-1 text-xs ${
                  resendState === 'error'
                    ? 'text-[rgb(var(--color-negative))]'
                    : 'text-[rgb(var(--color-positive))]'
                }`}
              >
                {resendMessage}
              </p>
            )}
          </div>
          {user?.email && (
            <button
              type="button"
              onClick={() => void handleResendVerification()}
              disabled={resendState === 'sending' || resendState === 'sent'}
              className="btn-secondary min-h-9 px-3 py-1 text-xs"
            >
              {resendState === 'sending'
                ? 'Sending…'
                : resendState === 'sent'
                  ? 'Sent'
                  : 'Resend link'}
            </button>
          )}
        </div>
      )}

      {loadState === 'error' && (
        <div className="card mb-4 text-center" role="alert">
          <p className="text-primary mb-1 text-sm font-medium">Could not load balances</p>
          <p className="text-muted mb-3 text-xs">Check your internet connection and retry.</p>
          <button
            type="button"
            onClick={() => void loadHomeData(true)}
            className="btn-secondary text-xs"
          >
            Try again
          </button>
        </div>
      )}

      {loadState === 'loading' && (
        <div className="space-y-3 py-6" aria-label="Loading balances" role="status">
          <div className="card flex items-center justify-center py-8">
            <Spinner size={24} />
          </div>
        </div>
      )}

      {loadState === 'loaded' && data && (
        <div className="space-y-5">
          {/* Signature Glossy Obsidian & Ember Balance Hero */}
          <section className="balance-hero" aria-live="polite">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-xs font-medium text-white/75">Overall balance</p>
                {data.netPaise > 0 ? (
                  <p className="mt-1 text-2xl font-extrabold tracking-tight text-white tabular-nums">
                    +{formatINR(data.netPaise)}
                    <span className="ml-2 text-xs font-medium text-emerald-300">owed to you</span>
                  </p>
                ) : data.netPaise < 0 ? (
                  <p className="mt-1 text-2xl font-extrabold tracking-tight text-white tabular-nums">
                    -{formatINR(Math.abs(data.netPaise))}
                    <span className="ml-2 text-xs font-medium text-rose-200">you owe</span>
                  </p>
                ) : (
                  <p className="mt-1 flex items-center gap-2 text-xl font-bold text-white">
                    <CheckCircle2 size={20} className="text-emerald-300" aria-hidden="true" />
                    All settled up
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => navigate('/expenses/new')}
                className="inline-flex min-h-10 items-center gap-1.5 rounded-xl bg-white/95 px-3.5 py-2 text-xs font-bold text-[#1b120e] shadow-sm transition-opacity hover:opacity-95"
              >
                <Plus size={15} strokeWidth={2.5} /> Split bill
              </button>
            </div>

            <div className="mt-4 grid grid-cols-2 gap-3 border-t border-white/15 pt-3">
              <div className="stat-item">
                <p className="text-[11px] text-white/70">Owed to you</p>
                <p className="mt-0.5 text-sm font-semibold text-emerald-300 tabular-nums">
                  {formatINR(data.owedToPaise)}
                </p>
              </div>
              <div className="stat-item border-l border-white/15 pl-3">
                <p className="text-[11px] text-white/70">You owe</p>
                <p className="mt-0.5 text-sm font-semibold text-rose-200 tabular-nums">
                  {formatINR(data.owingPaise)}
                </p>
              </div>
            </div>
          </section>

          {/* Quick Actions */}
          <div className="grid grid-cols-4 gap-2">
            <Link
              to="/expenses/new"
              className="card-interactive flex flex-col items-center justify-center gap-1.5 px-2 py-3 text-center"
            >
              <Plus size={18} className="accent" aria-hidden="true" />
              <span className="text-primary text-[11px] font-semibold">Add bill</span>
            </Link>
            <Link
              to="/friends"
              className="card-interactive flex flex-col items-center justify-center gap-1.5 px-2 py-3 text-center"
            >
              <UserPlus size={18} className="accent" aria-hidden="true" />
              <span className="text-primary text-[11px] font-semibold">Friends</span>
            </Link>
            <Link
              to="/groups/new"
              className="card-interactive flex flex-col items-center justify-center gap-1.5 px-2 py-3 text-center"
            >
              <Layers size={18} className="accent" aria-hidden="true" />
              <span className="text-primary text-[11px] font-semibold">New group</span>
            </Link>
            <Link
              to="/activity"
              className="card-interactive flex flex-col items-center justify-center gap-1.5 px-2 py-3 text-center"
            >
              <Receipt size={18} className="accent" aria-hidden="true" />
              <span className="text-primary text-[11px] font-semibold">Activity</span>
            </Link>
          </div>

          {/* Friends Balance Rows */}
          <section>
            <div className="mb-2 flex items-center justify-between gap-2">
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
                <Link to="/friends" className="accent text-xs font-medium">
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
                      to={`/friends/${item.userId}`}
                      className="fs-list-item"
                    >
                      <Avatar
                        src={item.profile.avatar_url}
                        name={item.profile.display_name}
                        size={40}
                      />
                      <div className="min-w-0 flex-1">
                        <p className="text-primary truncate text-sm font-medium">
                          {item.profile.display_name}
                        </p>
                        <p className="text-muted truncate text-xs">@{item.profile.username}</p>
                      </div>
                      <div className="text-right">
                        <p className="text-muted text-[11px]">
                          {theyOweYou ? 'owes you' : 'you owe'}
                        </p>
                        <p
                          className={`text-sm font-semibold tabular-nums ${
                            theyOweYou ? 'amount-positive' : 'amount-negative'
                          }`}
                        >
                          {formatINR(Math.abs(item.netPaise))}
                        </p>
                      </div>
                      <ChevronRight
                        size={16}
                        className="text-muted flex-shrink-0"
                        aria-hidden="true"
                      />
                    </Link>
                  );
                })}
              </div>
            ) : (
              <Link to="/friends" className="card-interactive flex items-center gap-3">
                <div className="bg-tertiary flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl">
                  <Users size={18} className="accent" aria-hidden="true" />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-primary text-sm font-medium">No unsettled friend balances</p>
                  <p className="text-muted text-xs">Find friends or share your invite QR</p>
                </div>
                <ChevronRight size={16} className="text-muted flex-shrink-0" aria-hidden="true" />
              </Link>
            )}
          </section>

          {/* Groups Summary */}
          <section>
            <div className="mb-2 flex items-center justify-between gap-2">
              <h2 className="section-title">Groups</h2>
              <Link to="/groups" className="accent text-xs font-medium">
                See all
              </Link>
            </div>
            {data.groups.length > 0 ? (
              <div className="card overflow-hidden p-0">
                {data.groups.map((g) => (
                  <Link key={g.id} to={`/groups/${g.id}`} className="fs-list-item">
                    <div className="bg-tertiary flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-xl text-base">
                      {GROUP_ICONS[g.type] ?? '📋'}
                    </div>
                    <p className="text-primary min-w-0 flex-1 truncate text-sm font-medium">
                      {g.name}
                    </p>
                    {g.netPaise !== 0 ? (
                      <div className="text-right">
                        <p className="text-muted text-[11px]">
                          {g.netPaise > 0 ? 'owed' : 'you owe'}
                        </p>
                        <p
                          className={`text-sm font-semibold tabular-nums ${
                            g.netPaise > 0 ? 'amount-positive' : 'amount-negative'
                          }`}
                        >
                          {formatINR(Math.abs(g.netPaise))}
                        </p>
                      </div>
                    ) : (
                      <span className="text-muted text-xs">Settled</span>
                    )}
                    <ChevronRight
                      size={16}
                      className="text-muted flex-shrink-0"
                      aria-hidden="true"
                    />
                  </Link>
                ))}
              </div>
            ) : (
              <Link to="/groups/new" className="card-interactive flex items-center gap-3">
                <div className="bg-tertiary flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl">
                  <Layers size={18} className="accent" aria-hidden="true" />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-primary text-sm font-medium">Create a group</p>
                  <p className="text-muted text-xs">Keep trips, roommates, or dinners organized</p>
                </div>
                <ChevronRight size={16} className="text-muted flex-shrink-0" aria-hidden="true" />
              </Link>
            )}
          </section>

          {/* Recent Splits */}
          <section>
            <div className="mb-2 flex items-center justify-between gap-2">
              <h2 className="section-title">Recent splits</h2>
              <Link to="/activity" className="accent text-xs font-medium">
                View activity
              </Link>
            </div>
            {data.recentExpenses.length > 0 ? (
              <div className="card overflow-hidden p-0">
                {data.recentExpenses.map((exp) => {
                  const dateObj = parseLocalDate(exp.expenseDate);
                  return (
                    <Link key={exp.id} to={`/expenses/${exp.id}`} className="fs-list-item">
                      <div className="bg-tertiary flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-xl">
                        <Receipt size={16} className="text-muted" aria-hidden="true" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="text-primary truncate text-sm font-medium">{exp.title}</p>
                        <p className="text-muted text-xs">
                          {dateObj ? format(dateObj, 'MMM d, yyyy') : exp.expenseDate}
                          {' · '}Total {formatINR(exp.totalPaise)}
                        </p>
                      </div>
                      {exp.userNetPaise !== 0 ? (
                        <div className="text-right">
                          <p className="text-muted text-[11px]">
                            {exp.userNetPaise > 0 ? 'you lent' : 'you owe'}
                          </p>
                          <p
                            className={`text-sm font-semibold tabular-nums ${
                              exp.userNetPaise > 0 ? 'amount-positive' : 'amount-negative'
                            }`}
                          >
                            {formatINR(Math.abs(exp.userNetPaise))}
                          </p>
                        </div>
                      ) : (
                        <span className="text-muted text-xs">Personal</span>
                      )}
                    </Link>
                  );
                })}
              </div>
            ) : (
              <Link to="/expenses/new" className="card-interactive flex items-center gap-3">
                <div className="bg-tertiary flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl">
                  <Receipt size={18} className="accent" aria-hidden="true" />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-primary text-sm font-medium">No splits recorded yet</p>
                  <p className="text-muted text-xs">Tap to add your first shared expense</p>
                </div>
                <ChevronRight size={16} className="text-muted flex-shrink-0" aria-hidden="true" />
              </Link>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
