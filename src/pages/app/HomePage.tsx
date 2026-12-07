import { useEffect, useState, useCallback, useMemo } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { format } from 'date-fns';
import {
  ArrowLeftRight,
  Bell,
  ChevronRight,
  Plus,
  RefreshCw,
  Users,
  Layers,
  CheckCircle2,
  UserPlus,
  IndianRupee,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { readCache, writeCache, CacheKey } from '../../lib/pageCache';
import { supabase } from '../../lib/supabase';
import { formatINR } from '../../lib/formatINR';
import { parseLocalDate } from '../../lib/date';
import { syncAppBadge } from '../../lib/pushNotifications';
import { Avatar } from '../../components/ui/Avatar';
import { CategoryBadge, GroupBadge } from '../../components/ui/CategoryIcon';
import { LogoFull } from '../../components/brand/Logo';
import type { Group, Profile } from '../../types';

interface FriendBalance {
  userId: string;
  profile: Profile;
  netPaise: number;
  isGuest?: boolean;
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
          guestContactsRes,
          guestExpensesRes,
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
          Promise.resolve(
            supabase
              .from('guest_contacts')
              .select('id, display_name, claimed_by')
              .eq('owner_id', user.id)
          ).catch(() => ({ data: [], error: null })),
          Promise.resolve(
            supabase
              .from('guest_expenses')
              .select(
                'id, guest_id, title, total_paise, guest_share_paise, paid_by_owner, expense_date, category, settled_at, linked_expense_id'
              )
              .eq('owner_id', user.id)
              .is('settled_at', null)
              .order('expense_date', { ascending: false })
              .limit(20)
          ).catch(() => ({ data: [], error: null })),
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
        }

        // Include unclaimed off-app guest balances seamlessly
        type RawGuestContact = { id: string; display_name: string; claimed_by?: string | null };
        type RawGuestExp = {
          id: string;
          guest_id: string;
          title: string;
          total_paise: number;
          guest_share_paise: number;
          paid_by_owner: boolean;
          expense_date: string;
          category?: string | null;
          settled_at?: string | null;
          linked_expense_id?: string | null;
        };
        const rawGuestContacts = ((guestContactsRes as { data?: RawGuestContact[] | null }).data ??
          []).filter((g) => !g.claimed_by);
        const guestNameMap = new Map(rawGuestContacts.map((g) => [g.id, g.display_name]));
        const rawGuestExps = ((guestExpensesRes as { data?: RawGuestExp[] | null }).data ?? []).filter(
          (e) => !e.settled_at && guestNameMap.has(e.guest_id)
        );
        const guestNetMap = new Map<string, number>();
        for (const ge of rawGuestExps) {
          const delta = ge.paid_by_owner
            ? ge.guest_share_paise
            : -(ge.total_paise - ge.guest_share_paise);
          guestNetMap.set(ge.guest_id, (guestNetMap.get(ge.guest_id) ?? 0) + delta);
        }
        for (const [guestId, net] of guestNetMap.entries()) {
          if (Math.abs(net) < 1) continue;
          const displayName = guestNameMap.get(guestId) ?? 'Off-app friend';
          if (net > 0) owedToPaise += net;
          else owingPaise += Math.abs(net);
          friends.push({
            userId: `guest:${guestId}`,
            isGuest: true,
            netPaise: net,
            profile: {
              id: `guest:${guestId}`,
              username: 'off_app',
              display_name: displayName,
              avatar_url: null,
              bio: null,
              upi_id: null,
              created_at: '',
              updated_at: '',
              deleted_at: null,
            },
          });
        }
        friends.sort((a, b) => Math.abs(b.netPaise) - Math.abs(a.netPaise));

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
      <header className="mb-4 flex items-center justify-between gap-2 pt-0.5">
        <LogoFull />
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => void loadHomeData(true)}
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
            to="/notifications"
            className="btn-ghost relative h-9 min-h-9 w-9 min-w-9 rounded-full p-0"
            aria-label={unreadCount > 0 ? `Notifications (${unreadCount} unread)` : 'Notifications'}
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
      </header>

      {!emailVerified && (
        <div
          className="mb-4 flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-[rgb(var(--color-pending)/0.3)] bg-[rgb(var(--color-pending)/0.1)] p-3.5"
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
              className="btn-secondary min-h-8 rounded-full px-3 py-1 text-xs"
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
        <div className="card mb-4 py-8 text-center" role="alert">
          <p className="text-primary mb-1 text-sm font-semibold">Could not load balances</p>
          <p className="text-muted mb-3.5 text-xs">Check your internet connection and retry.</p>
          <button
            type="button"
            onClick={() => void loadHomeData(true)}
            className="btn-secondary rounded-full px-4 text-xs"
          >
            Try again
          </button>
        </div>
      )}

      {loadState === 'loading' && (
        <div className="space-y-4" aria-label="Loading balances" role="status">
          <div className="skeleton h-40 w-full rounded-[24px]" />
          <div className="grid grid-cols-4 gap-3 px-1">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="flex flex-col items-center gap-2">
                <div className="skeleton h-12 w-12 rounded-2xl" />
                <div className="skeleton h-2.5 w-11 rounded-full" />
              </div>
            ))}
          </div>
          <div className="card space-y-3">
            <div className="skeleton h-11 w-full" />
            <div className="skeleton h-11 w-full" />
          </div>
        </div>
      )}

      {loadState === 'loaded' && data && (
        <div className="space-y-6">
          {/* Apple Wallet Titanium & Ember Balance Card */}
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
                onClick={() => navigate('/expenses/new')}
                className="inline-flex min-h-9 flex-shrink-0 items-center gap-1.5 rounded-full bg-white/14 px-3.5 py-2 text-xs font-semibold text-white ring-1 ring-white/20 backdrop-blur-md transition-all hover:bg-white/22 active:scale-95"
              >
                <Plus size={14} strokeWidth={2.5} aria-hidden="true" />
                Split bill
              </button>
            </div>

            <div className="mt-5 grid grid-cols-2 gap-4 border-t border-white/10 pt-3.5">
              <div className="stat-item">
                <p className="text-[11px] font-medium text-white/60">Owed to you</p>
                <p className="mt-0.5 text-[15px] font-semibold text-emerald-300 tabular-nums">
                  {formatINR(data.owedToPaise)}
                </p>
              </div>
              <div className="stat-item border-l border-white/10 pl-4">
                <p className="text-[11px] font-medium text-white/60">You owe</p>
                <p className="mt-0.5 text-[15px] font-semibold text-rose-300 tabular-nums">
                  {formatINR(data.owingPaise)}
                </p>
              </div>
            </div>
          </section>

          {/* Airy Apple-Style Circular/Squircle Quick Actions */}
          <div className="grid grid-cols-4 gap-2 px-0.5">
            <Link
              to="/expenses/new"
              className="group flex flex-col items-center gap-1.5 py-1 text-center transition-transform duration-150 active:scale-95"
            >
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-[rgb(var(--color-accent)/0.14)] text-[rgb(var(--color-accent-text))] transition-colors group-hover:bg-[rgb(var(--color-accent)/0.2)]">
                <Plus size={20} strokeWidth={2.3} aria-hidden="true" />
              </div>
              <span className="text-secondary text-[11.5px] font-medium">Add bill</span>
            </Link>
            <Link
              to="/friends"
              className="group flex flex-col items-center gap-1.5 py-1 text-center transition-transform duration-150 active:scale-95"
            >
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-sky-500/12 text-sky-600 transition-colors group-hover:bg-sky-500/20 dark:bg-sky-400/15 dark:text-sky-400">
                <UserPlus size={19} strokeWidth={2.1} aria-hidden="true" />
              </div>
              <span className="text-secondary text-[11.5px] font-medium">Friends</span>
            </Link>
            <Link
              to="/groups/new"
              className="group flex flex-col items-center gap-1.5 py-1 text-center transition-transform duration-150 active:scale-95"
            >
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-500/12 text-indigo-600 transition-colors group-hover:bg-indigo-500/20 dark:bg-indigo-400/15 dark:text-indigo-400">
                <Layers size={19} strokeWidth={2.1} aria-hidden="true" />
              </div>
              <span className="text-secondary text-[11.5px] font-medium">New group</span>
            </Link>
            <Link
              to="/activity"
              className="group flex flex-col items-center gap-1.5 py-1 text-center transition-transform duration-150 active:scale-95"
            >
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-emerald-500/12 text-emerald-600 transition-colors group-hover:bg-emerald-500/20 dark:bg-emerald-400/15 dark:text-emerald-400">
                <ArrowLeftRight size={19} strokeWidth={2.1} aria-hidden="true" />
              </div>
              <span className="text-secondary text-[11.5px] font-medium">Activity</span>
            </Link>
          </div>

          {/* Friends Balance Rows */}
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
                <Link to="/friends" className="accent text-xs font-semibold hover:underline">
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
                      to={item.isGuest ? '/friends' : `/friends/${item.userId}`}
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
                        <p className="text-muted truncate text-xs">
                          {item.isGuest ? 'Off-app contact · tap to invite' : `@${item.profile.username}`}
                        </p>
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
                <Link to="/friends" className="fs-list-item">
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

          {/* Groups Summary */}
          <section>
            <div className="mb-2 flex items-center justify-between gap-2 px-1">
              <h2 className="section-title">Groups</h2>
              <Link to="/groups" className="accent text-xs font-semibold hover:underline">
                See all
              </Link>
            </div>
            {data.groups.length > 0 ? (
              <div className="card overflow-hidden p-0">
                {data.groups.map((g) => (
                  <Link key={g.id} to={`/groups/${g.id}`} className="fs-list-item">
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
                      <span className="text-muted flex-shrink-0 text-xs font-medium">Settled</span>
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
                <Link to="/groups/new" className="fs-list-item">
                  <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl bg-indigo-500/12 text-indigo-600 dark:bg-indigo-400/15 dark:text-indigo-400">
                    <Layers size={18} aria-hidden="true" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-primary text-[14px] font-medium">Create a group</p>
                    <p className="text-muted text-xs">Keep trips, roommates, or dinners organized</p>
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

          {/* Recent Splits */}
          <section>
            <div className="mb-2 flex items-center justify-between gap-2 px-1">
              <h2 className="section-title">Recent splits</h2>
              <Link to="/activity" className="accent text-xs font-semibold hover:underline">
                View activity
              </Link>
            </div>
            {data.recentExpenses.length > 0 ? (
              <div className="card overflow-hidden p-0">
                {data.recentExpenses.map((exp) => {
                  const dateObj = parseLocalDate(exp.expenseDate);
                  return (
                    <Link key={exp.id} to={`/expenses/${exp.id}`} className="fs-list-item">
                      <CategoryBadge category={exp.category} size={38} />
                      <div className="min-w-0 flex-1">
                        <p className="text-primary truncate text-[14.5px] font-medium">
                          {exp.title}
                        </p>
                        <p className="text-muted text-xs">
                          {dateObj ? format(dateObj, 'MMM d, yyyy') : exp.expenseDate}
                          {' · '}
                          {formatINR(exp.totalPaise)}
                        </p>
                      </div>
                      {exp.userNetPaise !== 0 ? (
                        <div className="flex-shrink-0 text-right">
                          <p
                            className={`text-sm font-semibold tabular-nums ${
                              exp.userNetPaise > 0 ? 'amount-positive' : 'amount-negative'
                            }`}
                          >
                            {formatINR(Math.abs(exp.userNetPaise))}
                          </p>
                          <p className="text-muted text-[11px]">
                            {exp.userNetPaise > 0 ? 'you lent' : 'you owe'}
                          </p>
                        </div>
                      ) : (
                        <span className="text-muted flex-shrink-0 text-xs">Personal</span>
                      )}
                    </Link>
                  );
                })}
              </div>
            ) : (
              <div className="card overflow-hidden p-0">
                <Link to="/expenses/new" className="fs-list-item">
                  <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl bg-[rgb(var(--color-accent)/0.12)] text-[rgb(var(--color-accent-text))]">
                    <IndianRupee size={18} aria-hidden="true" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-primary text-[14px] font-medium">No splits recorded yet</p>
                    <p className="text-muted text-xs">Tap to add your first shared expense</p>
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
        </div>
      )}
    </div>
  );
}
