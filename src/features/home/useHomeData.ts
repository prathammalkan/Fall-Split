import { useCallback, useEffect, useState } from 'react';
import { readCache, writeCache, CacheKey } from '../../lib/pageCache';
import { supabase } from '../../lib/supabase';
import { syncAppBadge } from '../../lib/pushNotifications';
import type { Group, Profile } from '../../types';

export interface HomeFriendBalance {
  userId: string;
  profile: Profile;
  netPaise: number;
}

export interface HomeGroupItem {
  id: string;
  name: string;
  type: Group['type'];
  netPaise: number;
}

export interface HomeExpenseItem {
  id: string;
  title: string;
  expenseDate: string;
  category: string | null;
  totalPaise: number;
  userNetPaise: number;
}

export interface HomeData {
  netPaise: number;
  owedToPaise: number;
  owingPaise: number;
  friends: HomeFriendBalance[];
  groups: HomeGroupItem[];
  recentExpenses: HomeExpenseItem[];
}

interface HomeSnapshot {
  data: HomeData;
  unreadCount: number;
  refreshedAt: number;
}

export type LoadState = 'loading' | 'loaded' | 'error';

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

export function useHomeData(userId: string | undefined) {
  const [data, setData] = useState<HomeData | null>(null);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loadState, setLoadState] = useState<LoadState>('loading');
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(
    async (forceRefresh = false) => {
      if (!userId) return;
      const { data: cached, isStale } = readCache<HomeSnapshot>(userId, CacheKey.homeBalances);
      const hasValidShape =
        cached !== null &&
        Array.isArray(cached.data?.friends) &&
        Array.isArray(cached.data?.groups) &&
        Array.isArray(cached.data?.recentExpenses);

      if (cached !== null) {
        setData(normalizeHomeData(cached.data));
        setUnreadCount(typeof cached.unreadCount === 'number' ? cached.unreadCount : 0);
        setLoadState('loaded');
        if (!isStale && hasValidShape && !forceRefresh) {
          return;
        }
        setRefreshing(true);
      } else {
        setLoadState('loading');
      }

      try {
        const [balancesRes, groupMembersRes, groupBalancesRes, paidRes, sharesRes, unreadRes] =
          await Promise.all([
            supabase.rpc('get_friend_balances'),
            Promise.resolve(
              supabase
                .from('group_members')
                .select('group_id, groups (id, name, type, archived_at)')
                .eq('user_id', userId)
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
                  'expense_id, amount_paise, expenses!inner (id, title, amount_paise, expense_date, status, category)'
                )
                .eq('user_id', userId)
                .in('expenses.status', ['active', 'confirmed'])
                .is('expenses.deleted_at', null)
                .order('expense_date', { referencedTable: 'expenses', ascending: false })
                .limit(6)
            ).catch(() => ({ data: [], error: null })),
            Promise.resolve(
              supabase
                .from('expense_shares')
                .select(
                  'expense_id, amount_paise, expenses!inner (id, title, amount_paise, expense_date, status, category)'
                )
                .eq('user_id', userId)
                .in('expenses.status', ['active', 'confirmed'])
                .is('expenses.deleted_at', null)
                .order('expense_date', { referencedTable: 'expenses', ascending: false })
                .limit(6)
            ).catch(() => ({ data: [], error: null })),
            Promise.resolve(
              supabase
                .from('notifications')
                .select('id', { count: 'exact', head: true })
                .eq('user_id', userId)
                .is('read_at', null)
            ).catch(() => ({ count: 0, error: null })),
          ]);

        if (balancesRes.error) throw balancesRes.error;

        const rawBalances = (balancesRes.data ?? []) as {
          other_user_id: string;
          net_paise: number;
        }[];

        const friends: HomeFriendBalance[] = [];
        let owedToPaise = 0;
        let owingPaise = 0;

        if (rawBalances.length > 0) {
          const otherIds = rawBalances.map((b) => b.other_user_id);
          const { data: profileData, error: profileError } = await supabase
            .from('discoverable_profiles')
            .select('id, username, display_name, avatar_url')
            .in('id', otherIds);
          if (profileError) throw profileError;

          const profileMap = new Map<string, Profile>();
          for (const prof of (profileData ?? []) as unknown as Profile[]) {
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

        const groupNetMap = new Map<string, number>();
        for (const gb of (
          groupBalancesRes as { data?: { group_id: string; net_paise: number }[] | null }
        ).data ?? []) {
          groupNetMap.set(gb.group_id, gb.net_paise);
        }

        const rawGroups =
          (groupMembersRes as { data?: { groups: Group | null }[] | null }).data ?? [];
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

        for (const row of (paidRes as { data?: JoinedExpenseRow[] | null }).data ?? []) {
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

        for (const row of (sharesRes as { data?: JoinedExpenseRow[] | null }).data ?? []) {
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
    [userId]
  );

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const handleRefresh = () => {
      void load(true);
    };
    window.addEventListener('fs:push-received', handleRefresh);
    window.addEventListener('fs:ledger-updated', handleRefresh);
    return () => {
      window.removeEventListener('fs:push-received', handleRefresh);
      window.removeEventListener('fs:ledger-updated', handleRefresh);
    };
  }, [load]);

  return { data, unreadCount, loadState, refreshing, reload: load };
}
