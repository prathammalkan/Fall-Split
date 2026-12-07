import { useEffect, useState, useCallback, useMemo } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Plus, Layers, Search, Archive, RefreshCw, ChevronRight } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { supabase } from '../../lib/supabase';
import { readCache, writeCache, CacheKey } from '../../lib/pageCache';
import { formatINR } from '../../lib/formatINR';
import { PageHeader } from '../../components/layout/PageHeader';
import { EmptyState } from '../../components/ui/EmptyState';
import { GroupBadge } from '../../components/ui/CategoryIcon';
import { Spinner } from '../../components/ui/Spinner';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import type { Group } from '../../types';

interface GroupWithBalance extends Group {
  netPaise?: number;
}

export function GroupsPage({ embedded = false }: { embedded?: boolean } = {}) {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [groups, setGroups] = useState<GroupWithBalance[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filterQuery, setFilterQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'active' | 'archived'>('active');

  const load = useCallback(
    async (forceRefresh = false) => {
      if (!user) return;
      const userId = user.id;
      const cached = readCache<GroupWithBalance[]>(userId, CacheKey.groupsList);
      if (cached.data !== null) {
        setGroups(cached.data);
        setLoading(false);
        if (!cached.isStale && !forceRefresh) {
          return;
        }
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setError(null);
      try {
        const [membersRes, balancesRes] = await Promise.all([
          supabase
            .from('group_members')
            .select('group_id, groups (*)')
            .eq('user_id', user.id)
            .is('removed_at', null),
          Promise.resolve(supabase.rpc('get_user_group_net_balances')).catch(() => ({
            data: [],
            error: null,
          })),
        ]);
        if (membersRes.error) {
          if (cached.data === null) {
            setGroups([]);
            setError('Groups could not be loaded. Please try again.');
          }
          return;
        }
        const netMap = new Map<string, number>();
        for (const row of (
          (balancesRes as { data?: { group_id: string; net_paise: number }[] | null }).data ?? []
        )) {
          netMap.set(row.group_id, row.net_paise);
        }

        const rows = (membersRes.data ?? []) as unknown as { groups: Group | null }[];
        const freshGroups: GroupWithBalance[] = rows
          .map((d) => d.groups)
          .filter((g): g is Group => g !== null)
          .map((g) => ({
            ...g,
            netPaise: netMap.get(g.id) ?? 0,
          }))
          .sort((a, b) => Math.abs(b.netPaise ?? 0) - Math.abs(a.netPaise ?? 0));
        setGroups(freshGroups);
        writeCache(userId, CacheKey.groupsList, freshGroups);
      } catch {
        if (cached.data === null) {
          setGroups([]);
          setError('Groups could not be loaded. Please try again.');
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [user]
  );

  useEffect(() => {
    void Promise.resolve().then(() => load());
  }, [load]);

  const activeGroups = useMemo(
    () => groups.filter((g) => g.archived_at === null || g.archived_at === undefined),
    [groups]
  );

  const archivedGroups = useMemo(
    () => groups.filter((g) => g.archived_at !== null && g.archived_at !== undefined),
    [groups]
  );

  const filteredGroups = useMemo(() => {
    const scoped = statusFilter === 'archived' ? archivedGroups : activeGroups;
    const q = filterQuery.trim().toLowerCase();
    if (!q) return scoped;
    return scoped.filter(
      (g) =>
        g.name.toLowerCase().includes(q) ||
        (g.description?.toLowerCase().includes(q) ?? false) ||
        g.type.toLowerCase().includes(q)
    );
  }, [activeGroups, archivedGroups, statusFilter, filterQuery]);

  return (
    <div>
      {!embedded && (
        <PageHeader
          title="Groups"
          subtitle={refreshing ? 'Refreshing…' : undefined}
          actions={
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => void load(true)}
                className="btn-ghost h-9 min-h-9 w-9 min-w-9 rounded-full p-0"
                aria-label="Refresh groups"
                disabled={refreshing}
              >
                <RefreshCw size={17} className={refreshing ? 'animate-spin' : ''} />
              </button>
              <button
                type="button"
                onClick={() => navigate('/groups/new')}
                className="btn-primary min-h-9 gap-1.5 rounded-full px-3.5 py-1.5 text-xs"
                aria-label="New group"
              >
                <Plus size={15} /> New
              </button>
            </div>
          }
        />
      )}
      <div className={embedded ? 'space-y-0' : 'page-content pt-4'}>
        {loading ? (
          <div className="flex justify-center py-8">
            <Spinner size={24} />
          </div>
        ) : error ? (
          <ErrorMessage message={error} retry={() => void load(true)} />
        ) : groups.length === 0 ? (
          <EmptyState
            icon={Layers}
            title="No groups yet"
            description="Create a group for trips, roommates, events, or anything"
            action={
              <button onClick={() => navigate('/groups/new')} className="btn-primary rounded-full">
                <Plus size={16} /> Create group
              </button>
            }
          />
        ) : (
          <div className="space-y-3.5">
            <div className="segmented grid-cols-2" role="tablist" aria-label="Group status filter">
              <button
                type="button"
                role="tab"
                aria-selected={statusFilter === 'active'}
                onClick={() => setStatusFilter('active')}
                className={`segmented-item flex items-center justify-center gap-1.5 ${
                  statusFilter === 'active' ? 'segmented-item-active' : 'text-secondary'
                }`}
              >
                Active ({activeGroups.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={statusFilter === 'archived'}
                onClick={() => setStatusFilter('archived')}
                className={`segmented-item flex items-center justify-center gap-1.5 ${
                  statusFilter === 'archived' ? 'segmented-item-active' : 'text-secondary'
                }`}
              >
                <Archive size={12} aria-hidden="true" />
                Archived ({archivedGroups.length})
              </button>
            </div>

            {groups.length >= 4 && (
              <div className="relative">
                <Search
                  size={15}
                  className="text-muted absolute top-1/2 left-3.5 -translate-y-1/2"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  value={filterQuery}
                  onChange={(e) => setFilterQuery(e.target.value)}
                  placeholder="Filter your groups…"
                  className="input pl-9"
                  aria-label="Filter groups"
                />
              </div>
            )}
            {filteredGroups.length === 0 ? (
              <div className="card py-8 text-center">
                <p className="text-secondary text-sm font-medium">
                  {filterQuery.trim()
                    ? `No ${statusFilter} groups match "${filterQuery}"`
                    : statusFilter === 'archived'
                      ? 'No archived groups'
                      : 'No active groups'}
                </p>
                {!filterQuery.trim() && statusFilter === 'active' && archivedGroups.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setStatusFilter('archived')}
                    className="accent mt-2 text-xs font-semibold hover:underline"
                  >
                    View {archivedGroups.length} archived group
                    {archivedGroups.length !== 1 ? 's' : ''}
                  </button>
                )}
              </div>
            ) : (
              <div className="card overflow-hidden p-0">
                {filteredGroups.map((g) => {
                  const net = g.netPaise ?? 0;
                  return (
                    <Link key={g.id} to={`/groups/${g.id}`} className="fs-list-item">
                      <GroupBadge type={g.type} size={40} />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <p className="text-primary truncate text-[14.5px] font-medium">
                            {g.name}
                          </p>
                          {g.archived_at && (
                            <span className="badge-neutral flex-shrink-0 text-[10px]">
                              Archived
                            </span>
                          )}
                        </div>
                        {g.description && (
                          <p className="text-muted truncate text-xs">{g.description}</p>
                        )}
                      </div>
                      {net !== 0 ? (
                        <div className="text-right">
                          <p
                            className={`text-sm font-semibold tabular-nums ${
                              net > 0 ? 'amount-positive' : 'amount-negative'
                            }`}
                          >
                            {formatINR(Math.abs(net))}
                          </p>
                          <p className="text-muted text-[11px]">
                            {net > 0 ? 'owed' : 'you owe'}
                          </p>
                        </div>
                      ) : (
                        <span className="text-muted text-xs">Settled</span>
                      )}
                      <ChevronRight
                        size={16}
                        className="text-muted/70 flex-shrink-0"
                        aria-hidden="true"
                      />
                    </Link>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
