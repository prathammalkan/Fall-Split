import { useEffect, useState, useCallback, useMemo } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import {
  Plus,
  Receipt,
  UserPlus,
  CheckSquare,
  Square,
  Trash2,
  X,
  ArrowRight,
  Archive,
  ArchiveRestore,
  LogOut,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { supabase, db } from '../../lib/supabase';
import { readCache, writeCache, invalidateLedgerCaches, CacheKey } from '../../lib/pageCache';
import { formatINR } from '../../lib/money';
import { parseLocalDate } from '../../lib/date';
import { toSafeErrorMessage } from '../../lib/errorMessages';
import { PageHeader } from '../../components/layout/PageHeader';
import { Avatar } from '../../components/ui/Avatar';
import { Spinner } from '../../components/ui/Spinner';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { EmptyState } from '../../components/ui/EmptyState';
import { SheetDialog } from '../../components/ui/SheetDialog';
import { ShareInviteModal } from '../../components/ui/ShareInviteModal';
import { format } from 'date-fns';
import type { Group, GroupMember, Profile, Expense } from '../../types';

function toGroupActionErrorMessage(error: unknown, fallback: string): string {
  const rawMessage =
    typeof error === 'object' && error !== null && 'message' in error
      ? String((error as { message: unknown }).message ?? '')
      : typeof error === 'string'
        ? error
        : '';
  if (
    /unsettled|balance|settle/i.test(rawMessage) &&
    !/select |insert |update |delete |pg_/i.test(rawMessage)
  ) {
    return rawMessage;
  }
  return toSafeErrorMessage(error, fallback);
}

export function GroupDetailPage() {
  const { groupId } = useParams<{ groupId: string }>();
  const { user } = useAuth();
  const navigate = useNavigate();
  const [group, setGroup] = useState<Group | null>(null);
  const [members, setMembers] = useState<Array<GroupMember & { profile: Profile }>>([]);
  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [groupBalances, setGroupBalances] = useState<
    Array<{ other_user_id: string; net_paise: number }>
  >([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [balanceError, setBalanceError] = useState<string | null>(null);
  const [showInviteModal, setShowInviteModal] = useState(false);

  // Bulk delete state
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [bulkDeleteError, setBulkDeleteError] = useState<string | null>(null);
  const [deleteResult, setDeleteResult] = useState<{ deleted: number; skipped: number } | null>(
    null
  );

  // Group lifecycle controls
  const [archiving, setArchiving] = useState(false);
  const [controlError, setControlError] = useState<string | null>(null);
  const [showLeaveConfirm, setShowLeaveConfirm] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [leaveError, setLeaveError] = useState<string | null>(null);

  const load = useCallback(
    async (forceRefresh = false) => {
      if (!groupId) return;
      const cacheUserId = user?.id ?? '';
      const cached = cacheUserId
        ? readCache<{
            group: Group;
            members: Array<GroupMember & { profile: Profile }>;
            expenses: Expense[];
            groupBalances: Array<{ other_user_id: string; net_paise: number }>;
          }>(cacheUserId, CacheKey.groupDetail(groupId))
        : { data: null, isStale: true };

      if (cached.data !== null) {
        setGroup(cached.data.group);
        setMembers(cached.data.members);
        setExpenses(cached.data.expenses);
        setGroupBalances(cached.data.groupBalances);
        setLoading(false);
        if (!cached.isStale && !forceRefresh) {
          return;
        }
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setError(null);
      setBalanceError(null);
      try {
        const balancesPromise: Promise<{ data: unknown; error: unknown }> =
          typeof db?.rpc === 'function'
            ? Promise.resolve(db.rpc('get_group_balances', { p_group_id: groupId })).catch(
                (err: unknown) => ({
                  data: null,
                  error: err,
                })
              )
            : Promise.resolve({ data: null, error: null });

        const [groupResult, membersResult, expensesResult, balancesResult] = await Promise.all([
          supabase.from('groups').select('*').eq('id', groupId).single(),
          supabase
            .from('group_members')
            .select('*, profile:user_id (id, display_name, avatar_url, username)')
            .eq('group_id', groupId)
            .is('removed_at', null),
          supabase
            .from('expenses')
            .select('id, title, amount_paise, expense_date, status, creator_id')
            .eq('group_id', groupId)
            .in('status', ['active', 'confirmed', 'pending_approval', 'disputed'])
            .order('expense_date', { ascending: false })
            .limit(30),
          balancesPromise,
        ]);
        if (groupResult.error || membersResult.error || expensesResult.error) {
          if (cached.data === null) {
            setGroup(null);
            setError('Group details could not be loaded. Please try again.');
          }
          return;
        }
        const { data: g } = groupResult;
        const { data: m } = membersResult;
        const { data: e } = expensesResult;
        if (!g) {
          if (cached.data === null) {
            setError('Group not found.');
          }
          return;
        }
        const typedMembers = (m ?? []) as unknown as Array<GroupMember & { profile: Profile }>;
        const typedExpenses = e ?? [];
        if (balancesResult?.error) {
          setBalanceError('Group balances could not be loaded.');
        }
        const typedBalances = balancesResult?.error
          ? []
          : (
              (balancesResult?.data ?? []) as Array<{
                other_user_id?: string;
                user_id?: string;
                net_paise: number;
              }>
            )
              .map((b) => ({
                other_user_id: b.other_user_id ?? b.user_id ?? '',
                net_paise: Number(b.net_paise),
              }))
              .filter((b) => b.other_user_id.length > 0 && Number.isFinite(b.net_paise));

        setGroup(g);
        setMembers(typedMembers);
        setExpenses(typedExpenses);
        setGroupBalances(typedBalances);

        if (cacheUserId) {
          writeCache(cacheUserId, CacheKey.groupDetail(groupId), {
            group: g,
            members: typedMembers,
            expenses: typedExpenses,
            groupBalances: typedBalances,
          });
        }
      } catch {
        if (cached.data === null) {
          setGroup(null);
          setError('Group details could not be loaded. Please try again.');
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [groupId, user?.id]
  );

  useEffect(() => {
    void load();
  }, [load]);

  const userId = user?.id;

  // Pairwise settlement suggestions directly derived from caller's balances in this group
  const simplifiedDebts = useMemo(() => {
    if (!userId || groupBalances.length === 0) return [];
    return groupBalances
      .filter((b) => b.net_paise !== 0 && b.other_user_id !== userId)
      .map((b) =>
        b.net_paise > 0
          ? { fromUserId: b.other_user_id, toUserId: userId, amountPaise: b.net_paise }
          : { fromUserId: userId, toUserId: b.other_user_id, amountPaise: Math.abs(b.net_paise) }
      )
      .sort((a, b) => b.amountPaise - a.amountPaise);
  }, [groupBalances, userId]);

  const ownedExpenseIds = expenses.filter((e) => e.creator_id === user?.id).map((e) => e.id);
  const memberProfileMap = useMemo(() => {
    const map = new Map<string, Profile>();
    for (const m of members) {
      if (m.profile) map.set(m.user_id, m.profile);
    }
    return map;
  }, [members]);
  const myNetPaise = useMemo(() => {
    if (!userId) return 0;
    return groupBalances
      .filter((b) => b.other_user_id !== userId)
      .reduce((sum, b) => sum + b.net_paise, 0);
  }, [groupBalances, userId]);

  const toggleSelect = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (selected.size === ownedExpenseIds.length) {
      setSelected(new Set());
    } else {
      setSelected(new Set(ownedExpenseIds));
    }
  };

  const exitSelectMode = () => {
    setSelectMode(false);
    setSelected(new Set());
    setDeleteResult(null);
    setBulkDeleteError(null);
  };

  const handleBulkDelete = async () => {
    if (selected.size === 0) return;
    setBulkDeleting(true);
    setBulkDeleteError(null);
    try {
      const ids = Array.from(selected);
      const { data, error: rpcError } = await db.rpc('bulk_delete_my_expenses', {
        p_expense_ids: ids,
      });
      if (rpcError) throw rpcError;
      const result = data as { deleted: number; skipped: number };
      setDeleteResult({ deleted: result.deleted, skipped: result.skipped });
      setSelected(new Set());
      setSelectMode(false);
      setShowDeleteConfirm(false);
      if (user?.id) invalidateLedgerCaches(user.id);
      await load(true);
    } catch (err) {
      setBulkDeleteError(
        toSafeErrorMessage(err, 'Could not delete selected expenses. Please try again.')
      );
    } finally {
      setBulkDeleting(false);
    }
  };

  const handleToggleArchive = async () => {
    if (!group || archiving || typeof db?.rpc !== 'function') return;
    setArchiving(true);
    setControlError(null);
    const nextArchived = !group.archived_at;
    try {
      const { error: rpcError } = await db.rpc('archive_group', {
        p_group_id: group.id,
        p_archived: nextArchived,
      });
      if (rpcError) throw rpcError;
      setGroup((prev) =>
        prev ? { ...prev, archived_at: nextArchived ? new Date().toISOString() : null } : prev
      );
      if (user?.id) invalidateLedgerCaches(user.id);
      await load(true);
    } catch (err) {
      setControlError(
        toGroupActionErrorMessage(
          err,
          nextArchived ? 'Could not archive group.' : 'Could not unarchive group.'
        )
      );
    } finally {
      setArchiving(false);
    }
  };

  const handleLeaveGroup = async () => {
    if (!group || leaving || typeof db?.rpc !== 'function') return;
    setLeaving(true);
    setLeaveError(null);
    try {
      const { error: rpcError } = await db.rpc('leave_group', {
        p_group_id: group.id,
      });
      if (rpcError) throw rpcError;
      setShowLeaveConfirm(false);
      if (user?.id) invalidateLedgerCaches(user.id);
      navigate('/groups');
    } catch (err) {
      setLeaveError(
        toGroupActionErrorMessage(
          err,
          'Could not leave this group. Please settle any open balances and try again.'
        )
      );
    } finally {
      setLeaving(false);
    }
  };

  if (loading)
    return (
      <div className="flex justify-center py-16">
        <Spinner size={32} />
      </div>
    );
  if (error || !group)
    return (
      <div className="p-4">
        <ErrorMessage
          message={error ?? 'Group not found.'}
          retry={
            error === 'Group details could not be loaded. Please try again.'
              ? () => void load()
              : undefined
          }
        />
      </div>
    );

  const confirmedExpenses = expenses.filter(
    (e) => e.status === 'active' || e.status === 'confirmed'
  );
  const pendingExpenses = expenses.filter(
    (e) => e.status === 'pending_approval' || e.status === 'disputed'
  );
  const confirmedTotalPaise = confirmedExpenses.reduce((a, e) => a + e.amount_paise, 0);
  const pendingTotalPaise = pendingExpenses.reduce((a, e) => a + e.amount_paise, 0);
  const isAdmin =
    members.some((m) => m.user_id === user?.id && m.role === 'admin') ||
    group.creator_id === user?.id;
  const isArchived = Boolean(group.archived_at);

  return (
    <div>
      <PageHeader
        title={group.name}
        subtitle={refreshing ? 'Refreshing…' : undefined}
        back
        actions={
          <div className="flex items-center gap-1.5">
            {isAdmin && (
              <button
                type="button"
                onClick={() => setShowInviteModal(true)}
                className="btn-secondary inline-flex min-h-10 items-center gap-1.5 px-2.5 py-1.5 text-xs sm:px-3 sm:text-sm"
                aria-label="Invite to group"
              >
                <UserPlus size={16} aria-hidden="true" />
                <span className="hidden sm:inline">Invite</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => navigate(`/expenses/new?groupId=${group.id}`)}
              className="btn-primary inline-flex min-h-10 items-center gap-1.5 px-2.5 py-1.5 text-xs sm:px-3 sm:text-sm"
            >
              <Plus size={16} aria-hidden="true" /> <span>Add</span>
            </button>
          </div>
        }
      />
      <div className="page-content space-y-4 pt-4">
        {isArchived && (
          <div className="flex items-center gap-2 rounded-xl border border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg-tertiary))] px-3 py-2 text-xs">
            <Archive size={14} className="text-muted flex-shrink-0" aria-hidden="true" />
            <span className="text-secondary font-medium">This group is archived.</span>
          </div>
        )}

        {/* Group Controls */}
        <div className="flex flex-wrap items-center gap-2" aria-label="Group controls">
          {isAdmin && (
            <button
              type="button"
              onClick={() => void handleToggleArchive()}
              disabled={archiving}
              className="btn-secondary inline-flex min-h-9 items-center gap-1.5 px-3 py-1.5 text-xs"
            >
              {isArchived ? (
                <ArchiveRestore size={14} aria-hidden="true" />
              ) : (
                <Archive size={14} aria-hidden="true" />
              )}
              {archiving
                ? isArchived
                  ? 'Unarchiving…'
                  : 'Archiving…'
                : isArchived
                  ? 'Unarchive group'
                  : 'Archive group'}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setLeaveError(null);
              setShowLeaveConfirm(true);
            }}
            className="btn-secondary inline-flex min-h-9 items-center gap-1.5 px-3 py-1.5 text-xs text-[rgb(var(--color-negative))]"
          >
            <LogOut size={14} aria-hidden="true" />
            Leave group
          </button>
        </div>
        {controlError && <ErrorMessage message={controlError} />}

        {group.description && <p className="text-secondary text-sm">{group.description}</p>}

        {/* Delete result banner */}
        {deleteResult && (
          <div
            className={`card flex items-center justify-between gap-3 border-l-4 ${deleteResult.deleted > 0 ? 'border-l-[rgb(var(--color-positive))]' : 'border-l-[rgb(var(--color-negative))]'}`}
          >
            <p className="text-primary text-sm">
              {deleteResult.deleted > 0
                ? `${deleteResult.deleted} expense${deleteResult.deleted !== 1 ? 's' : ''} deleted.`
                : 'No expenses deleted.'}
              {deleteResult.skipped > 0 &&
                ` ${deleteResult.skipped} skipped (settled or not owned).`}
            </p>
            <button
              type="button"
              onClick={() => setDeleteResult(null)}
              className="text-muted hover:text-primary flex-shrink-0"
              aria-label="Dismiss"
            >
              <X size={16} />
            </button>
          </div>
        )}

        {selectMode && ownedExpenseIds.length > 0 && (
          <div className="flex items-center justify-between">
            <p className="text-muted text-xs">
              {selected.size} of {ownedExpenseIds.length} selected
            </p>
            <button
              type="button"
              onClick={toggleSelectAll}
              className="text-accent text-xs font-medium"
            >
              {selected.size === ownedExpenseIds.length ? 'Deselect all' : 'Select all'}
            </button>
          </div>
        )}

        <div>
          <p className="section-title mb-2">Members ({members.length})</p>
          <div className="flex flex-wrap gap-2">
            {members.map((m) => (
              <div
                key={m.user_id}
                className="bg-tertiary flex items-center gap-1.5 rounded-full px-3 py-1.5"
              >
                <Avatar
                  src={m.profile?.avatar_url}
                  name={m.profile?.display_name ?? ''}
                  size={20}
                />
                <span className="text-primary text-xs">{m.profile?.display_name}</span>
              </div>
            ))}
          </div>
        </div>

        {/* Confirmed Ledger Total */}
        <div className="card">
          <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
            <p className="text-muted text-xs">Confirmed group expenses</p>
            <span
              className={
                myNetPaise > 0
                  ? 'badge-positive text-[11px] tabular-nums'
                  : myNetPaise < 0
                    ? 'badge-negative text-[11px] tabular-nums'
                    : 'badge-neutral text-[11px]'
              }
            >
              Your net in this group:{' '}
              {myNetPaise > 0
                ? `+${formatINR(myNetPaise)}`
                : myNetPaise < 0
                  ? `-${formatINR(Math.abs(myNetPaise))}`
                  : 'Settled'}
            </span>
          </div>
          <p className="text-primary text-2xl font-bold tabular-nums">
            {formatINR(confirmedTotalPaise)}
          </p>
          <p className="text-muted mt-1 text-xs">
            {confirmedExpenses.length} confirmed expense{confirmedExpenses.length !== 1 ? 's' : ''}
          </p>
        </div>

        {/* Requirement F: In-Flight & Pending Breakdown */}
        {pendingExpenses.length > 0 && (
          <div className="card space-y-1.5 border-l-4 border-l-[rgb(var(--color-pending))]">
            <p className="text-muted text-xs font-semibold tracking-wider uppercase">
              In-Flight & Pending Breakdown
            </p>
            <p className="text-secondary text-xs">
              {pendingExpenses.length} expense{pendingExpenses.length !== 1 ? 's' : ''} awaiting
              participant approval ({formatINR(pendingTotalPaise)}) — excluded from confirmed
              balances until accepted.
            </p>
          </div>
        )}

        {/* On-device simplified debt suggestions */}
        {balanceError && (
          <div
            className="rounded-lg border border-[rgb(var(--color-pending)/0.3)] bg-[rgb(var(--color-pending)/0.1)] p-3 text-xs text-[rgb(var(--color-pending))]"
            role="status"
          >
            {balanceError}
          </div>
        )}
        {simplifiedDebts.length > 0 && (
          <div className="card space-y-2.5">
            <div className="flex items-center justify-between">
              <p className="section-title">Suggested settlements</p>
              <span className="text-muted text-[11px]">Calculated on device</span>
            </div>
            <div className="space-y-2">
              {simplifiedDebts.map((debt) => {
                const fromName =
                  debt.fromUserId === user?.id
                    ? 'You'
                    : (memberProfileMap.get(debt.fromUserId)?.display_name ?? 'Member');
                const toName =
                  debt.toUserId === user?.id
                    ? 'You'
                    : (memberProfileMap.get(debt.toUserId)?.display_name ?? 'Member');
                const targetFriendId =
                  debt.fromUserId === user?.id
                    ? debt.toUserId
                    : debt.toUserId === user?.id
                      ? debt.fromUserId
                      : null;

                return (
                  <div
                    key={`${debt.fromUserId}-${debt.toUserId}`}
                    className="bg-tertiary flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
                  >
                    <div className="flex min-w-0 items-center gap-1.5 font-medium">
                      <span className="text-primary truncate">{fromName}</span>
                      <ArrowRight size={12} className="text-muted flex-shrink-0" />
                      <span className="text-primary truncate">{toName}</span>
                    </div>
                    <div className="flex flex-shrink-0 items-center gap-2">
                      <span className="text-primary font-bold tabular-nums">
                        {formatINR(debt.amountPaise)}
                      </span>
                      {targetFriendId && (
                        <Link
                          to={`/friends/${targetFriendId}?settle=1&amount=${(debt.amountPaise / 100).toFixed(2)}`}
                          className="font-semibold text-[rgb(var(--color-accent))] hover:underline"
                        >
                          Settle
                        </Link>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        <div>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <p className="section-title">Expenses</p>
            {(ownedExpenseIds.length > 0 || selectMode) && (
              <div className="flex items-center gap-2">
                {selectMode ? (
                  <>
                    <button
                      type="button"
                      onClick={exitSelectMode}
                      className="btn-secondary inline-flex min-h-8 items-center gap-1 px-2.5 py-1 text-xs"
                      aria-label="Cancel selection"
                    >
                      <X size={14} aria-hidden="true" /> Cancel
                    </button>
                    {selected.size > 0 && (
                      <button
                        type="button"
                        onClick={() => setShowDeleteConfirm(true)}
                        className="inline-flex min-h-8 items-center gap-1 rounded-lg bg-[rgb(var(--color-negative))] px-2.5 py-1 text-xs font-medium text-white"
                      >
                        <Trash2 size={14} aria-hidden="true" /> Delete ({selected.size})
                      </button>
                    )}
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={() => setSelectMode(true)}
                    className="btn-secondary inline-flex min-h-8 items-center gap-1.5 px-2.5 py-1 text-xs"
                    aria-label="Select expenses to delete"
                  >
                    <CheckSquare size={14} aria-hidden="true" /> Select
                  </button>
                )}
              </div>
            )}
          </div>
          {expenses.length === 0 ? (
            <EmptyState
              icon={Receipt}
              title="No expenses"
              description="Add the first expense for this group"
            />
          ) : (
            <div className="card overflow-hidden p-0">
              {expenses.map((e) => {
                const isOwned = e.creator_id === user?.id;
                if (selectMode) {
                  return (
                    <button
                      key={e.id}
                      type="button"
                      disabled={!isOwned}
                      onClick={() => isOwned && toggleSelect(e.id)}
                      className={`list-item w-full text-left ${!isOwned ? 'opacity-50' : ''}`}
                    >
                      <div className="mr-2 flex-shrink-0">
                        {isOwned ? (
                          selected.has(e.id) ? (
                            <CheckSquare size={18} className="text-accent" />
                          ) : (
                            <Square size={18} className="text-muted" />
                          )
                        ) : (
                          <Square size={18} className="text-muted opacity-30" />
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <p className="text-primary truncate text-sm font-medium">{e.title}</p>
                          {e.status === 'pending_approval' && (
                            <span className="badge-pending text-[10px]">Pending approval</span>
                          )}
                          {e.status === 'disputed' && (
                            <span className="badge-negative text-[10px]">Disputed</span>
                          )}
                        </div>
                        <p className="text-muted text-xs">
                          {format(
                            parseLocalDate(e.expense_date) ?? new Date(e.expense_date),
                            'MMM d'
                          )}
                        </p>
                      </div>
                      <p className="text-primary text-sm font-semibold tabular-nums">
                        {formatINR(e.amount_paise)}
                      </p>
                    </button>
                  );
                }
                return (
                  <Link key={e.id} to={`/expenses/${e.id}`} className="list-item">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <p className="text-primary truncate text-sm font-medium">{e.title}</p>
                        {e.status === 'pending_approval' && (
                          <span className="badge-pending text-[10px]">Pending approval</span>
                        )}
                        {e.status === 'disputed' && (
                          <span className="badge-negative text-[10px]">Disputed</span>
                        )}
                      </div>
                      <p className="text-muted text-xs">
                        {format(
                          parseLocalDate(e.expense_date) ?? new Date(e.expense_date),
                          'MMM d'
                        )}
                      </p>
                    </div>
                    <p className="text-primary text-sm font-semibold tabular-nums">
                      {formatINR(e.amount_paise)}
                    </p>
                  </Link>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {showInviteModal && (
        <ShareInviteModal
          type="group"
          groupId={group.id}
          onClose={() => setShowInviteModal(false)}
        />
      )}

      {/* Leave group confirmation dialog */}
      {showLeaveConfirm && (
        <SheetDialog title="Leave group" onClose={() => !leaving && setShowLeaveConfirm(false)}>
          <div className="space-y-4 p-6">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-full bg-[rgb(var(--color-negative)/0.1)]">
                <LogOut size={20} className="text-[rgb(var(--color-negative))]" />
              </div>
              <div>
                <h2 className="text-primary text-base font-semibold">Leave {group.name}?</h2>
                <p className="text-muted text-sm">
                  You will lose access to this group unless invited back.
                </p>
              </div>
            </div>

            {myNetPaise !== 0 && (
              <div className="rounded-xl border border-[rgb(var(--color-pending)/0.35)] bg-[rgb(var(--color-pending)/0.08)] p-3 text-xs text-[rgb(var(--color-pending))]">
                You currently have an unsettled balance of{' '}
                <span className="font-semibold tabular-nums">
                  {myNetPaise > 0
                    ? `+${formatINR(myNetPaise)}`
                    : `-${formatINR(Math.abs(myNetPaise))}`}
                </span>{' '}
                in this group.
              </div>
            )}

            {leaveError && <ErrorMessage message={leaveError} />}

            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => setShowLeaveConfirm(false)}
                disabled={leaving}
                className="btn-secondary flex-1"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleLeaveGroup()}
                disabled={leaving}
                className="btn-danger flex-1"
              >
                {leaving ? 'Leaving…' : 'Confirm leave'}
              </button>
            </div>
          </div>
        </SheetDialog>
      )}

      {/* Bulk delete confirmation dialog */}
      {showDeleteConfirm && (
        <SheetDialog
          title="Delete expenses"
          onClose={() => !bulkDeleting && setShowDeleteConfirm(false)}
        >
          <div className="space-y-4 p-6">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-full bg-[rgb(var(--color-negative)/0.1)]">
                <Trash2 size={20} className="text-[rgb(var(--color-negative))]" />
              </div>
              <div>
                <h2 className="text-primary text-base font-semibold">Delete expenses</h2>
                <p className="text-muted text-sm">This cannot be undone.</p>
              </div>
            </div>

            <div className="card">
              <p className="text-primary text-sm font-semibold">
                {selected.size} expense{selected.size !== 1 ? 's' : ''} will be deleted
              </p>
              <p className="text-muted mt-1 text-xs">
                Only expenses you created and that are not covered by a pending or subsequent
                confirmed settlement will be deleted.
              </p>
            </div>

            {bulkDeleteError && <ErrorMessage message={bulkDeleteError} />}

            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => setShowDeleteConfirm(false)}
                disabled={bulkDeleting}
                className="btn-secondary flex-1"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleBulkDelete()}
                disabled={bulkDeleting}
                className="flex-1 rounded-xl bg-[rgb(var(--color-negative))] px-4 py-2.5 text-sm font-medium text-white disabled:opacity-50"
              >
                {bulkDeleting ? 'Deleting…' : `Delete ${selected.size}`}
              </button>
            </div>
          </div>
        </SheetDialog>
      )}
    </div>
  );
}
