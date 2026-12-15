import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Archive, FolderOpen, Plus, Search, Users } from 'lucide-react';
import { useAuth } from '../auth/AuthContext';
import { PageHeader } from '../../app/PageHeader';
import { ROUTES } from '../../app/routes';
import { GroupBadge } from '../../components/ui/CategoryIcon';
import { EmptyState } from '../../components/ui/EmptyState';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { Spinner } from '../../components/ui/Spinner';
import { formatINR } from '../../lib/formatINR';
import { CacheKey, STALE_TTL_MS, readCache, writeCache } from '../../lib/pageCache';
import { computeOfflineBalanceDeltas, getCachedOfflineMutations } from '../../lib/offlineSyncQueue';
import { db, supabase } from '../../lib/supabase';
import type { Group, GroupWithBalance } from '../../types';

/**
 * Groups directory showing Active and Archived groups with net balance and fast creation.
 */
export function GroupsPage() {
  const { user } = useAuth();
  const [groups, setGroups] = useState<GroupWithBalance[]>([]);
  const [tab, setTab] = useState<'active' | 'archived'>('active');
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (forceNetwork = false) => {
      if (!user) return;

      const cached = readCache<GroupWithBalance[]>(user.id, CacheKey.groupsList, STALE_TTL_MS);
      if (cached.data !== null) {
        setGroups(cached.data);
        setLoading(false);
        if (
          (!cached.isStale && !forceNetwork) ||
          (typeof navigator !== 'undefined' && navigator.onLine === false)
        ) {
          return;
        }
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setError(null);

      try {
        const [membersRes, netBalancesRes] = await Promise.all([
          db
            .from('group_members')
            .select('group_id, group:groups(*)')
            .eq('user_id', user.id)
            .is('removed_at', null),
          supabase.rpc('get_user_group_net_balances'),
        ]);

        if (membersRes.error) throw membersRes.error;
        if (netBalancesRes.error) throw netBalancesRes.error;

        const netMap = new Map<string, number>();
        for (const row of (netBalancesRes.data ?? []) as Array<{
          group_id: string;
          net_paise: number;
        }>) {
          netMap.set(row.group_id, Number(row.net_paise ?? 0));
        }

        const loaded: GroupWithBalance[] = [];
        for (const row of (membersRes.data ?? []) as Array<{
          group?: Group | Group[] | null;
        }>) {
          const grp = Array.isArray(row.group) ? row.group[0] : row.group;
          if (!grp) continue;
          loaded.push({
            ...grp,
            memberCount: 0,
            netPaise: netMap.get(grp.id) ?? 0,
          });
        }

        loaded.sort(
          (a, b) => Math.abs(b.netPaise) - Math.abs(a.netPaise) || a.name.localeCompare(b.name)
        );

        setGroups(loaded);
        writeCache(user.id, CacheKey.groupsList, loaded);
      } catch {
        if (cached.data === null) {
          setError('Could not load groups. Check your connection and try again.');
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [user]
  );

  useEffect(() => {
    void load();
  }, [load]);

  const [queueEpoch, setQueueEpoch] = useState(0);
  useEffect(() => {
    const bump = () => setQueueEpoch((n) => n + 1);
    const onLedger = () => void load(true);
    window.addEventListener('fs:offline-queue-changed', bump);
    window.addEventListener('fs:ledger-updated', onLedger);
    return () => {
      window.removeEventListener('fs:offline-queue-changed', bump);
      window.removeEventListener('fs:ledger-updated', onLedger);
    };
  }, [load]);

  const overlaidGroups = useMemo(() => {
    if (!user?.id) return groups;
    const mutations = getCachedOfflineMutations(user.id);
    if (mutations.length === 0) return groups;
    const { groupDeltaById } = computeOfflineBalanceDeltas(user.id, mutations);
    return groups.map((g) => ({
      ...g,
      netPaise: g.netPaise + (groupDeltaById.get(g.id) ?? 0),
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groups, user?.id, queueEpoch]);

  const activeGroups = useMemo(
    () => overlaidGroups.filter((g) => !g.archived_at),
    [overlaidGroups]
  );
  const archivedGroups = useMemo(
    () => overlaidGroups.filter((g) => Boolean(g.archived_at)),
    [overlaidGroups]
  );

  const visibleGroups = useMemo(() => {
    const base = tab === 'archived' ? archivedGroups : activeGroups;
    const q = searchQuery.trim().toLowerCase();
    if (!q) return base;
    return base.filter(
      (g) => g.name.toLowerCase().includes(q) || (g.description?.toLowerCase().includes(q) ?? false)
    );
  }, [activeGroups, archivedGroups, searchQuery, tab]);

  return (
    <div>
      <PageHeader
        title="Groups"
        subtitle={refreshing ? 'Refreshing…' : undefined}
        actions={
          <Link
            to={ROUTES.newGroup}
            className="btn-primary min-h-9 rounded-full px-3 text-xs font-semibold"
          >
            <Plus size={15} aria-hidden="true" />
            New
          </Link>
        }
      />

      <div className="page-content space-y-4 pt-4">
        <div
          className="segmented grid-cols-2"
          role="tablist"
          aria-label="Filter active or archived groups"
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'active'}
            onClick={() => setTab('active')}
            className={`segmented-item flex items-center justify-center gap-1.5 ${
              tab === 'active' ? 'segmented-item-active' : 'text-secondary'
            }`}
          >
            <FolderOpen size={14} aria-hidden="true" />
            <span>Active ({activeGroups.length})</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'archived'}
            onClick={() => setTab('archived')}
            className={`segmented-item flex items-center justify-center gap-1.5 ${
              tab === 'archived' ? 'segmented-item-active' : 'text-secondary'
            }`}
          >
            <Archive size={14} aria-hidden="true" />
            <span>Archived ({archivedGroups.length})</span>
          </button>
        </div>

        {(tab === 'active' ? activeGroups : archivedGroups).length >= 4 && (
          <div className="relative">
            <Search
              size={15}
              className="text-muted pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2"
              aria-hidden="true"
            />
            <input
              type="search"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder="Search groups…"
              aria-label="Search groups"
              className="input py-2.5 pl-9 text-sm"
            />
          </div>
        )}

        {loading ? (
          <div className="flex justify-center py-14">
            <Spinner size={28} />
          </div>
        ) : error ? (
          <ErrorMessage message={error} retry={() => void load(true)} />
        ) : visibleGroups.length === 0 ? (
          tab === 'archived' ? (
            <EmptyState
              icon={Archive}
              title="No archived groups"
              description="Settled trips or events you archive will appear here."
            />
          ) : (
            <EmptyState
              icon={Users}
              title="No groups yet"
              description="Create a group for trips, flatmates, or events to split and simplify debts."
              action={
                <Link to={ROUTES.newGroup} className="btn-primary">
                  <Plus size={16} aria-hidden="true" />
                  Create group
                </Link>
              }
            />
          )
        ) : (
          <div className="card-grouped divide-y divide-[rgb(var(--color-border)/0.7)]">
            {visibleGroups.map((group) => (
              <Link key={group.id} to={ROUTES.groupDetail(group.id)} className="list-row">
                <GroupBadge type={group.type} size={42} />
                <div className="min-w-0 flex-1">
                  <p className="text-primary truncate text-[15px] font-medium">{group.name}</p>
                  <p className="text-muted truncate text-xs capitalize">
                    {group.description || group.type}
                  </p>
                </div>
                <div className="text-right">
                  {group.netPaise > 0 ? (
                    <>
                      <p className="text-positive text-sm font-semibold tabular-nums">
                        {formatINR(group.netPaise)}
                      </p>
                      <p className="text-muted text-[11px]">owed to you</p>
                    </>
                  ) : group.netPaise < 0 ? (
                    <>
                      <p className="text-negative text-sm font-semibold tabular-nums">
                        {formatINR(Math.abs(group.netPaise))}
                      </p>
                      <p className="text-muted text-[11px]">you owe</p>
                    </>
                  ) : (
                    <span className="text-muted text-xs font-medium">Settled</span>
                  )}
                </div>
              </Link>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
