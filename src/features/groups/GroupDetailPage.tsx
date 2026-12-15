import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  ArrowRight,
  BellRing,
  Check,
  Download,
  Plus,
  QrCode,
  Receipt,
  RefreshCw,
  Search,
  Settings,
  UserPlus,
} from 'lucide-react';
import { useAuth } from '../auth/AuthContext';
import { PageHeader } from '../../app/PageHeader';
import { ROUTES } from '../../app/routes';
import { Avatar } from '../../components/ui/Avatar';
import { CategoryBadge } from '../../components/ui/CategoryIcon';
import { EmptyState } from '../../components/ui/EmptyState';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { Spinner } from '../../components/ui/Spinner';
import { simplifyDebts } from '../../lib/balances';
import { CATEGORIES } from '../../lib/categories';
import { buildCsvDocument } from '../../lib/csv';
import { formatDate, getLocalDateKey } from '../../lib/date';
import { toSafeErrorMessage } from '../../lib/errorMessages';
import { formatINR } from '../../lib/formatINR';
import {
  CacheKey,
  STALE_TTL_MS,
  invalidateLedgerCaches,
  readCache,
  writeCache,
} from '../../lib/pageCache';
import { exportCsvDocument } from '../../lib/platform';
import { db, supabase } from '../../lib/supabase';
import type { Expense, Group, GroupBalanceItem, Profile, SimplifiedDebt } from '../../types';
import { ShareInviteModal } from '../friends/ShareInviteModal';
import {
  AddFriendToGroupSheet,
  ManageMemberSheet,
  type GroupMemberWithProfile,
} from './GroupMembersSheet';
import { GroupSettingsSheet } from './GroupSettingsSheet';

interface MemberBalanceEdge {
  from_user_id: string;
  to_user_id: string;
  amount_paise: number;
}

interface GroupDetailSnapshot {
  group: Group;
  members: GroupMemberWithProfile[];
  expenses: Expense[];
  hasMoreExpenses: boolean;
  groupBalances: GroupBalanceItem[];
  memberBalances: MemberBalanceEdge[];
}

const EXPENSE_PAGE_SIZE = 30;

/**
 * Group workspace displaying member balances, simplified debts, nudges, and group expenses.
 */
export function GroupDetailPage() {
  const { groupId } = useParams<{ groupId: string }>();
  const { user } = useAuth();
  const navigate = useNavigate();

  const [group, setGroup] = useState<Group | null>(null);
  const [members, setMembers] = useState<GroupMemberWithProfile[]>([]);
  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [expenseLimit, setExpenseLimit] = useState(EXPENSE_PAGE_SIZE);
  const [hasMoreExpenses, setHasMoreExpenses] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);

  const [groupBalances, setGroupBalances] = useState<GroupBalanceItem[]>([]);
  const [memberBalances, setMemberBalances] = useState<MemberBalanceEdge[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [balanceError, setBalanceError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('all');

  const [showInvite, setShowInvite] = useState(false);
  const [showAddFriend, setShowAddFriend] = useState(false);
  const [loadingFriends, setLoadingFriends] = useState(false);
  const [availableFriends, setAvailableFriends] = useState<Profile[]>([]);
  const [addingFriendId, setAddingFriendId] = useState<string | null>(null);
  const [addFriendError, setAddFriendError] = useState<string | null>(null);

  const [selectedMember, setSelectedMember] = useState<GroupMemberWithProfile | null>(null);
  const [memberActionLoading, setMemberActionLoading] = useState(false);
  const [memberActionError, setMemberActionError] = useState<string | null>(null);

  const [showSettings, setShowSettings] = useState(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const [remindingId, setRemindingId] = useState<string | null>(null);
  const [remindedIds, setRemindedIds] = useState<Set<string>>(new Set());
  const [reminderError, setReminderError] = useState<string | null>(null);

  const load = useCallback(
    async (forceNetwork = false, targetLimit = EXPENSE_PAGE_SIZE) => {
      if (!groupId) return;

      const cacheUserId = user?.id;
      const cached = cacheUserId
        ? readCache<GroupDetailSnapshot>(cacheUserId, CacheKey.groupDetail(groupId), STALE_TTL_MS)
        : { data: null, isStale: false };

      if (cached.data !== null && targetLimit === EXPENSE_PAGE_SIZE) {
        setGroup(cached.data.group);
        setMembers(cached.data.members);
        setExpenses(cached.data.expenses);
        setHasMoreExpenses(cached.data.hasMoreExpenses);
        setGroupBalances(cached.data.groupBalances);
        setMemberBalances(cached.data.memberBalances);
        setLoading(false);
        if (
          (!cached.isStale && !forceNetwork) ||
          (typeof navigator !== 'undefined' && navigator.onLine === false)
        ) {
          return;
        }
        setRefreshing(true);
      } else if (targetLimit === EXPENSE_PAGE_SIZE) {
        setLoading(true);
      }
      setError(null);
      setBalanceError(null);

      try {
        const balancesPromise =
          typeof db?.rpc === 'function'
            ? db.rpc('get_group_balances', { p_group_id: groupId })
            : Promise.resolve({ data: [], error: null });
        const memberBalancesPromise =
          typeof db?.rpc === 'function'
            ? db.rpc('get_group_member_balances', { p_group_id: groupId })
            : Promise.resolve({ data: [], error: null });

        const [groupRes, membersRes, expensesRes, balancesRes, memberBalancesRes] =
          await Promise.all([
            supabase
              .from('groups')
              .select('id, name, description, type, created_by, archived_at, created_at')
              .eq('id', groupId)
              .single(),
            supabase
              .from('group_members')
              .select(
                'group_id, user_id, role, joined_at, profile:profiles!group_members_user_id_fkey(id, username, display_name, avatar_url, upi_id, deleted_at)'
              )
              .eq('group_id', groupId)
              .is('removed_at', null),
            supabase
              .from('expenses')
              .select('id, title, amount_paise, expense_date, status, creator_id, category')
              .eq('group_id', groupId)
              .in('status', ['active', 'confirmed'])
              .is('deleted_at', null)
              .order('expense_date', { ascending: false })
              .limit(targetLimit + 1),
            balancesPromise,
            memberBalancesPromise,
          ]);

        if (groupRes.error || membersRes.error || expensesRes.error) {
          if (cached.data === null) {
            setGroup(null);
            setError('Could not load group details. Please try again.');
          }
          return;
        }

        const loadedGroup = groupRes.data as Group | null;
        if (!loadedGroup) {
          if (cached.data === null) setError('Group not found.');
          return;
        }

        const loadedMembers = (
          (membersRes.data ?? []) as unknown as Array<
            GroupMemberWithProfile & { profile: Profile | Profile[] | null }
          >
        ).map((m) => ({
          ...m,
          profile: (Array.isArray(m.profile) ? m.profile[0] : m.profile) as Profile,
        }));

        const rawExpenses = (expensesRes.data ?? []) as Expense[];
        const nextHasMore = rawExpenses.length > targetLimit;
        const loadedExpenses = nextHasMore ? rawExpenses.slice(0, targetLimit) : rawExpenses;

        if (balancesRes?.error) {
          setBalanceError('Group balances could not be refreshed.');
        }

        const loadedBalances: GroupBalanceItem[] = balancesRes?.error
          ? []
          : (
              (balancesRes?.data ?? []) as Array<{
                other_user_id?: string;
                user_id?: string;
                net_paise: number;
              }>
            )
              .map((row) => ({
                other_user_id: row.other_user_id ?? row.user_id ?? '',
                net_paise: Number(row.net_paise),
              }))
              .filter((row) => row.other_user_id && Number.isFinite(row.net_paise));

        const loadedEdges: MemberBalanceEdge[] = memberBalancesRes?.error
          ? []
          : ((memberBalancesRes?.data ?? []) as Array<Partial<MemberBalanceEdge>>)
              .map((edge) => ({
                from_user_id: String(edge.from_user_id ?? ''),
                to_user_id: String(edge.to_user_id ?? ''),
                amount_paise: Number(edge.amount_paise ?? 0),
              }))
              .filter(
                (edge) =>
                  edge.from_user_id &&
                  edge.to_user_id &&
                  edge.from_user_id !== edge.to_user_id &&
                  Number.isSafeInteger(edge.amount_paise) &&
                  edge.amount_paise !== 0
              );

        setGroup(loadedGroup);
        setMembers(loadedMembers);
        setExpenses(loadedExpenses);
        setHasMoreExpenses(nextHasMore);
        setGroupBalances(loadedBalances);
        setMemberBalances(loadedEdges);

        if (cacheUserId) {
          writeCache<GroupDetailSnapshot>(cacheUserId, CacheKey.groupDetail(groupId), {
            group: loadedGroup,
            members: loadedMembers,
            expenses: loadedExpenses,
            hasMoreExpenses: nextHasMore,
            groupBalances: loadedBalances,
            memberBalances: loadedEdges,
          });
        }
      } catch {
        if (cached.data === null) {
          setGroup(null);
          setError('Could not load group details. Please try again.');
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
        setLoadingMore(false);
      }
    },
    [groupId, user?.id]
  );

  useEffect(() => {
    void load(false, EXPENSE_PAGE_SIZE);
  }, [load]);

  const userId = user?.id;
  const isAdmin = useMemo(
    () =>
      Boolean(
        userId &&
        (group?.creator_id === userId ||
          members.some((m) => m.user_id === userId && m.role === 'admin'))
      ),
    [group?.creator_id, members, userId]
  );

  const memberProfileMap = useMemo(() => {
    const map = new Map<string, Profile>();
    for (const member of members) {
      if (member.profile) map.set(member.user_id, member.profile);
    }
    return map;
  }, [members]);

  const callerBalanceByMember = useMemo(() => {
    const map = new Map<string, number>();
    for (const row of groupBalances) {
      map.set(row.other_user_id, row.net_paise);
    }
    return map;
  }, [groupBalances]);

  const simplifiedDebts = useMemo<SimplifiedDebt[]>(() => {
    if (memberBalances.length > 0) {
      const netMap = new Map<string, number>();
      for (const edge of memberBalances) {
        netMap.set(edge.from_user_id, (netMap.get(edge.from_user_id) ?? 0) - edge.amount_paise);
        netMap.set(edge.to_user_id, (netMap.get(edge.to_user_id) ?? 0) + edge.amount_paise);
      }
      const list = Array.from(netMap.entries())
        .filter(([, netPaise]) => netPaise !== 0)
        .map(([id, netPaise]) => ({ userId: id, netPaise }));
      if (list.length > 0) {
        try {
          return simplifyDebts(list).sort((a, b) => b.amountPaise - a.amountPaise);
        } catch {
          // Fall through to caller pair balances
        }
      }
    }

    if (!userId || groupBalances.length === 0) return [];
    return groupBalances
      .filter((b) => b.net_paise !== 0 && b.other_user_id !== userId)
      .map((b) =>
        b.net_paise > 0
          ? { fromUserId: b.other_user_id, toUserId: userId, amountPaise: b.net_paise }
          : { fromUserId: userId, toUserId: b.other_user_id, amountPaise: Math.abs(b.net_paise) }
      )
      .sort((a, b) => b.amountPaise - a.amountPaise);
  }, [groupBalances, memberBalances, userId]);

  const myNetPaise = useMemo(() => {
    if (!userId) return 0;
    return groupBalances
      .filter((b) => b.other_user_id !== userId)
      .reduce((sum, b) => sum + b.net_paise, 0);
  }, [groupBalances, userId]);

  const memberHasUnsettledBalance = useCallback(
    (targetUserId: string) =>
      memberBalances.some(
        (edge) =>
          (edge.from_user_id === targetUserId || edge.to_user_id === targetUserId) &&
          edge.amount_paise !== 0
      ) || (callerBalanceByMember.get(targetUserId) ?? 0) !== 0,
    [callerBalanceByMember, memberBalances]
  );

  const usedCategories = useMemo(() => {
    const present = new Set(expenses.map((e) => e.category).filter(Boolean) as string[]);
    return CATEGORIES.filter((c) => present.has(c));
  }, [expenses]);

  const filteredExpenses = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return expenses.filter((exp) => {
      if (categoryFilter !== 'all' && exp.category !== categoryFilter) return false;
      if (q && !exp.title.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [categoryFilter, expenses, searchQuery]);

  const exportCSV = () => {
    if (!group) return;
    const csv = buildCsvDocument(
      ['Date', 'Title', 'Category', 'Amount (INR)'],
      filteredExpenses.map((exp) => [
        exp.expense_date.slice(0, 10),
        exp.title,
        exp.category ?? '',
        (exp.amount_paise / 100).toFixed(2),
      ])
    );
    const slug = group.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '');
    void exportCsvDocument(`fall-split-${slug || 'group'}-${getLocalDateKey()}.csv`, csv);
  };

  const openAddFriend = async () => {
    if (!user) return;
    setShowAddFriend(true);
    setAddFriendError(null);
    setLoadingFriends(true);
    try {
      const { data: reqData, error: reqErr } = await supabase
        .from('friend_requests')
        .select('sender_id, receiver_id')
        .eq('status', 'accepted')
        .or(`sender_id.eq.${user.id},receiver_id.eq.${user.id}`);
      if (reqErr) throw reqErr;

      const existingIds = new Set(members.map((m) => m.user_id));
      const candidateIds = ((reqData ?? []) as Array<{ sender_id: string; receiver_id: string }>)
        .map((r) => (r.sender_id === user.id ? r.receiver_id : r.sender_id))
        .filter((id) => id && !existingIds.has(id));

      if (candidateIds.length === 0) {
        setAvailableFriends([]);
        return;
      }

      const { data: profiles, error: profErr } = await supabase
        .from('discoverable_profiles')
        .select('id, username, display_name, avatar_url')
        .in('id', candidateIds);
      if (profErr) throw profErr;

      setAvailableFriends(
        ((profiles ?? []) as unknown as Profile[]).sort((a, b) =>
          a.display_name.localeCompare(b.display_name)
        )
      );
    } catch (err) {
      setAddFriendError(toSafeErrorMessage(err, 'Could not load friends.'));
    } finally {
      setLoadingFriends(false);
    }
  };

  const handleAddFriend = async (friendId: string) => {
    if (!group || addingFriendId) return;
    setAddingFriendId(friendId);
    setAddFriendError(null);
    try {
      const { error: rpcErr } = await db.rpc('add_friend_to_group', {
        p_group_id: group.id,
        p_friend_id: friendId,
      });
      if (rpcErr) throw rpcErr;
      setAvailableFriends((curr) => curr.filter((f) => f.id !== friendId));
      if (userId) invalidateLedgerCaches(userId);
      await load(true, expenseLimit);
    } catch (err) {
      setAddFriendError(toSafeErrorMessage(err, 'Could not add friend to group.'));
    } finally {
      setAddingFriendId(null);
    }
  };

  const handleSetRole = async (nextRole: 'admin' | 'member') => {
    if (!group || !selectedMember || memberActionLoading) return;
    setMemberActionLoading(true);
    setMemberActionError(null);
    try {
      const { error: rpcErr } = await db.rpc('set_group_member_role', {
        p_group_id: group.id,
        p_member_id: selectedMember.user_id,
        p_role: nextRole,
      });
      if (rpcErr) throw rpcErr;
      setSelectedMember(null);
      if (userId) invalidateLedgerCaches(userId);
      await load(true, expenseLimit);
    } catch (err) {
      setMemberActionError(toSafeErrorMessage(err, 'Could not update role.'));
    } finally {
      setMemberActionLoading(false);
    }
  };

  const handleRemoveMember = async () => {
    if (!group || !selectedMember || memberActionLoading) return;
    setMemberActionLoading(true);
    setMemberActionError(null);
    try {
      const { error: rpcErr } = await db.rpc('remove_group_member', {
        p_group_id: group.id,
        p_member_id: selectedMember.user_id,
      });
      if (rpcErr) throw rpcErr;
      setSelectedMember(null);
      if (userId) invalidateLedgerCaches(userId);
      await load(true, expenseLimit);
    } catch (err) {
      setMemberActionError(
        toSafeErrorMessage(err, 'Could not remove member. Settle balances first.')
      );
    } finally {
      setMemberActionLoading(false);
    }
  };

  const handleSaveDetails = async (details: {
    name: string;
    description: string | null;
    type: Group['type'];
  }) => {
    if (!group || savingEdit) return;
    setSavingEdit(true);
    setSettingsError(null);
    try {
      const { error: rpcErr } = await db.rpc('update_group_details', {
        p_group_id: group.id,
        p_name: details.name,
        p_description: details.description,
        p_type: details.type,
      });
      if (rpcErr) throw rpcErr;
      setShowSettings(false);
      if (userId) invalidateLedgerCaches(userId);
      await load(true, expenseLimit);
    } catch (err) {
      setSettingsError(toSafeErrorMessage(err, 'Could not update group details.'));
    } finally {
      setSavingEdit(false);
    }
  };

  const handleToggleArchive = async () => {
    if (!group || archiving) return;
    setArchiving(true);
    setSettingsError(null);
    try {
      const nextArchived = !group.archived_at;
      const { error: rpcErr } = await db.rpc('archive_group', {
        p_group_id: group.id,
        p_archived: nextArchived,
      });
      if (rpcErr) throw rpcErr;
      setShowSettings(false);
      if (userId) invalidateLedgerCaches(userId);
      await load(true, expenseLimit);
    } catch (err) {
      setSettingsError(toSafeErrorMessage(err, 'Could not update archive status.'));
    } finally {
      setArchiving(false);
    }
  };

  const handleLeaveGroup = async () => {
    if (!group || leaving) return;
    setLeaving(true);
    setSettingsError(null);
    try {
      const { error: rpcErr } = await db.rpc('leave_group', { p_group_id: group.id });
      if (rpcErr) throw rpcErr;
      setShowSettings(false);
      if (userId) invalidateLedgerCaches(userId);
      navigate(ROUTES.groups, { replace: true });
    } catch (err) {
      setSettingsError(
        toSafeErrorMessage(err, 'Could not leave group. Settle any open balances first.')
      );
    } finally {
      setLeaving(false);
    }
  };

  const handleDeleteGroup = async () => {
    if (!group || deleting) return;
    setDeleting(true);
    setSettingsError(null);
    try {
      const { error: rpcErr } = await db.rpc('delete_group', { p_group_id: group.id });
      if (rpcErr) throw rpcErr;
      setShowSettings(false);
      if (userId) invalidateLedgerCaches(userId);
      navigate(ROUTES.groups, { replace: true });
    } catch (err) {
      setSettingsError(
        toSafeErrorMessage(err, 'Could not delete group. Settle any open balances first.')
      );
    } finally {
      setDeleting(false);
    }
  };

  const handleSendNudge = async (friendId: string) => {
    if (!group || remindingId || remindedIds.has(friendId)) return;
    setRemindingId(friendId);
    setReminderError(null);
    try {
      const { error: rpcErr } = await db.rpc('send_payment_reminder', {
        p_friend_id: friendId,
        p_group_id: group.id,
      });
      if (rpcErr) {
        const msg =
          typeof rpcErr === 'object' && rpcErr !== null && 'message' in rpcErr
            ? String((rpcErr as { message: unknown }).message ?? '')
            : '';
        if (/already sent|cooldown|12 hour/i.test(msg)) {
          setRemindedIds((prev) => new Set(prev).add(friendId));
          setReminderError('Reminder already sent recently. Try again in 12 hours.');
        } else {
          setReminderError(toSafeErrorMessage(rpcErr, 'Could not send reminder.'));
        }
        return;
      }
      setRemindedIds((prev) => new Set(prev).add(friendId));
    } catch (err) {
      setReminderError(toSafeErrorMessage(err, 'Could not send reminder.'));
    } finally {
      setRemindingId(null);
    }
  };

  if (loading) {
    return (
      <div className="flex justify-center py-16">
        <Spinner size={30} />
      </div>
    );
  }

  if (error || !group) {
    return (
      <div className="p-4">
        <ErrorMessage message={error ?? 'Group not found.'} />
      </div>
    );
  }

  return (
    <div>
      <PageHeader
        title={group.name}
        subtitle={refreshing ? 'Refreshing…' : group.description || undefined}
        back={ROUTES.groups}
        actions={
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => void load(true, expenseLimit)}
              className="btn-ghost min-h-9 rounded-full p-2"
              aria-label="Refresh group"
              disabled={refreshing}
            >
              <RefreshCw size={17} className={refreshing ? 'animate-spin' : ''} />
            </button>
            <button
              type="button"
              onClick={() => setShowInvite(true)}
              className="btn-ghost min-h-9 rounded-full p-2"
              aria-label="Share group invite QR"
            >
              <QrCode size={17} />
            </button>
            <button
              type="button"
              onClick={() => {
                setSettingsError(null);
                setShowSettings(true);
              }}
              className="btn-ghost min-h-9 rounded-full p-2"
              aria-label="Group settings"
            >
              <Settings size={17} />
            </button>
          </div>
        }
      />

      <div className="page-content space-y-5 pt-4">
        {group.archived_at && (
          <div className="flex items-center justify-between gap-3 rounded-2xl border border-[rgb(var(--color-pending)/0.3)] bg-[rgb(var(--color-pending)/0.08)] px-4 py-3 text-xs">
            <span className="text-primary font-medium">This group is archived.</span>
            {isAdmin && (
              <button
                type="button"
                onClick={() => void handleToggleArchive()}
                disabled={archiving}
                className="font-semibold text-[rgb(var(--color-accent))]"
              >
                Unarchive
              </button>
            )}
          </div>
        )}

        {/* Group Net Balance Hero */}
        <section className="card-elevated space-y-3.5 text-center">
          <div>
            <p className="text-muted text-xs font-medium tracking-wider uppercase">
              Your group balance
            </p>
            {myNetPaise === 0 ? (
              <p className="text-secondary mt-1 text-lg font-semibold">All settled up</p>
            ) : myNetPaise > 0 ? (
              <p className="text-positive mt-1 text-2xl font-bold tabular-nums">
                +{formatINR(myNetPaise)}
              </p>
            ) : (
              <p className="text-negative mt-1 text-2xl font-bold tabular-nums">
                -{formatINR(Math.abs(myNetPaise))}
              </p>
            )}
          </div>
          <Link
            to={`${ROUTES.newExpense}?groupId=${encodeURIComponent(group.id)}`}
            className="btn-primary w-full"
          >
            <Plus size={16} aria-hidden="true" />
            Add group expense
          </Link>
        </section>

        {balanceError && <ErrorMessage message={balanceError} />}

        {/* Simplified Debts */}
        {simplifiedDebts.length > 0 && (
          <section aria-labelledby="simplified-debts-heading">
            <h2 id="simplified-debts-heading" className="section-label">
              Suggested Settlements
            </h2>
            <div className="card-grouped divide-y divide-[rgb(var(--color-border)/0.7)]">
              {simplifiedDebts.map((debt) => {
                const fromName =
                  debt.fromUserId === userId
                    ? 'You'
                    : (memberProfileMap.get(debt.fromUserId)?.display_name ?? 'Member');
                const toName =
                  debt.toUserId === userId
                    ? 'you'
                    : (memberProfileMap.get(debt.toUserId)?.display_name ?? 'Member');
                const involvesMe = debt.fromUserId === userId || debt.toUserId === userId;
                const counterpartyId = debt.fromUserId === userId ? debt.toUserId : debt.fromUserId;

                return (
                  <div
                    key={`${debt.fromUserId}-${debt.toUserId}`}
                    className="flex items-center justify-between gap-3 px-4 py-3"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-primary flex flex-wrap items-center gap-1.5 text-sm font-medium">
                        <span className="truncate">{fromName}</span>
                        <ArrowRight
                          size={13}
                          className="text-muted flex-shrink-0"
                          aria-hidden="true"
                        />
                        <span className="truncate">{toName}</span>
                      </p>
                      <p className="text-muted text-xs tabular-nums">
                        {formatINR(debt.amountPaise)}
                      </p>
                    </div>
                    {involvesMe && (
                      <Link
                        to={`${ROUTES.friendDetail(counterpartyId)}?settle=1&amount=${(
                          debt.amountPaise / 100
                        ).toFixed(2)}&groupId=${encodeURIComponent(group.id)}`}
                        className="btn-secondary min-h-8 rounded-full px-3 text-xs font-semibold"
                      >
                        Settle
                      </Link>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* Members */}
        <section aria-labelledby="group-members-heading">
          <div className="mb-2 flex items-center justify-between px-1">
            <h2 id="group-members-heading" className="section-label !mb-0 !px-0">
              Members ({members.length})
            </h2>
            {isAdmin && (
              <button
                type="button"
                onClick={() => void openAddFriend()}
                className="inline-flex items-center gap-1 text-xs font-medium text-[rgb(var(--color-accent))]"
              >
                <UserPlus size={13} aria-hidden="true" />
                Add member
              </button>
            )}
          </div>

          {reminderError && <ErrorMessage message={reminderError} />}

          <div className="card-grouped divide-y divide-[rgb(var(--color-border)/0.7)]">
            {members.map((member) => {
              const pairNet = callerBalanceByMember.get(member.user_id) ?? 0;
              const isMe = member.user_id === userId;
              const canRemind = !isMe && pairNet > 0 && !member.profile?.deleted_at;

              return (
                <div
                  key={member.user_id}
                  className="flex items-center justify-between gap-3 px-4 py-2.5"
                >
                  <button
                    type="button"
                    onClick={() => {
                      if (isAdmin && !isMe) {
                        setMemberActionError(null);
                        setSelectedMember(member);
                      } else if (!isMe) {
                        navigate(ROUTES.friendDetail(member.user_id));
                      }
                    }}
                    disabled={isMe}
                    className="flex min-w-0 flex-1 items-center gap-3 text-left disabled:cursor-default"
                  >
                    <Avatar
                      src={member.profile?.avatar_url}
                      name={member.profile?.display_name ?? 'Member'}
                      size={36}
                    />
                    <div className="min-w-0">
                      <p className="text-primary truncate text-sm font-medium">
                        {isMe ? 'You' : (member.profile?.display_name ?? 'Member')}
                        {member.role === 'admin' && (
                          <span className="text-muted ml-1.5 text-[11px] font-normal">Admin</span>
                        )}
                      </p>
                      <p className="text-muted truncate text-xs">
                        @{member.profile?.username ?? 'member'}
                      </p>
                    </div>
                  </button>

                  <div className="flex items-center gap-2">
                    {!isMe && pairNet !== 0 && (
                      <span
                        className={`text-xs font-semibold tabular-nums ${
                          pairNet > 0 ? 'text-positive' : 'text-negative'
                        }`}
                      >
                        {pairNet > 0
                          ? `+${formatINR(pairNet)}`
                          : `-${formatINR(Math.abs(pairNet))}`}
                      </span>
                    )}
                    {canRemind && (
                      <button
                        type="button"
                        onClick={() => void handleSendNudge(member.user_id)}
                        disabled={remindingId === member.user_id || remindedIds.has(member.user_id)}
                        className="btn-ghost min-h-8 rounded-full px-2.5 text-xs"
                        aria-label={`Remind ${member.profile?.display_name ?? 'member'}`}
                      >
                        {remindedIds.has(member.user_id) ? (
                          <Check size={14} className="text-[rgb(var(--color-positive))]" />
                        ) : (
                          <BellRing size={14} />
                        )}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* Expenses */}
        <section aria-labelledby="group-expenses-heading" className="space-y-2.5">
          <div className="flex items-center justify-between px-1">
            <h2 id="group-expenses-heading" className="section-label !mb-0 !px-0">
              Expenses ({expenses.length})
            </h2>
            {filteredExpenses.length > 0 && (
              <button
                type="button"
                onClick={exportCSV}
                className="text-muted hover:text-primary inline-flex items-center gap-1 text-xs font-medium"
              >
                <Download size={13} aria-hidden="true" />
                CSV
              </button>
            )}
          </div>

          {expenses.length >= 4 && (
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
                placeholder="Search group expenses…"
                aria-label="Search group expenses"
                className="input py-2 pl-9 text-sm"
              />
            </div>
          )}

          {usedCategories.length > 1 && (
            <div className="flex gap-1.5 overflow-x-auto pb-1">
              <button
                type="button"
                onClick={() => setCategoryFilter('all')}
                className={`chip cursor-pointer text-xs ${
                  categoryFilter === 'all'
                    ? 'border-[rgb(var(--color-accent))] bg-[rgb(var(--color-accent)/0.12)] text-[rgb(var(--color-accent))]'
                    : ''
                }`}
              >
                All
              </button>
              {usedCategories.map((cat) => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setCategoryFilter(cat)}
                  className={`chip cursor-pointer text-xs capitalize ${
                    categoryFilter === cat
                      ? 'border-[rgb(var(--color-accent))] bg-[rgb(var(--color-accent)/0.12)] text-[rgb(var(--color-accent))]'
                      : ''
                  }`}
                >
                  {cat}
                </button>
              ))}
            </div>
          )}

          {filteredExpenses.length === 0 ? (
            <EmptyState
              icon={Receipt}
              title="No expenses yet"
              description="Add the first shared expense for this group."
            />
          ) : (
            <div className="card-grouped divide-y divide-[rgb(var(--color-border)/0.7)]">
              {filteredExpenses.map((exp) => (
                <Link key={exp.id} to={ROUTES.expenseDetail(exp.id)} className="list-row">
                  <CategoryBadge category={exp.category} size={38} />
                  <div className="min-w-0 flex-1">
                    <p className="text-primary truncate text-sm font-medium">{exp.title}</p>
                    <p className="text-muted text-xs">{formatDate(exp.expense_date)}</p>
                  </div>
                  <p className="text-primary text-sm font-semibold tabular-nums">
                    {formatINR(exp.amount_paise)}
                  </p>
                </Link>
              ))}
            </div>
          )}

          {hasMoreExpenses && (
            <button
              type="button"
              onClick={() => {
                const next = expenseLimit + EXPENSE_PAGE_SIZE;
                setExpenseLimit(next);
                setLoadingMore(true);
                void load(true, next);
              }}
              disabled={loadingMore}
              className="btn-secondary w-full text-xs"
            >
              {loadingMore ? <Spinner size={14} /> : 'Load older expenses'}
            </button>
          )}
        </section>
      </div>

      {showInvite && (
        <ShareInviteModal type="group" groupId={group.id} onClose={() => setShowInvite(false)} />
      )}

      <AddFriendToGroupSheet
        open={showAddFriend}
        onClose={() => setShowAddFriend(false)}
        loading={loadingFriends}
        availableFriends={availableFriends}
        addingFriendId={addingFriendId}
        error={addFriendError}
        onAddFriend={(id) => void handleAddFriend(id)}
        onOpenInvite={() => setShowInvite(true)}
      />

      <ManageMemberSheet
        member={selectedMember}
        onClose={() => setSelectedMember(null)}
        hasUnsettledBalance={
          selectedMember ? memberHasUnsettledBalance(selectedMember.user_id) : false
        }
        actionLoading={memberActionLoading}
        error={memberActionError}
        onSetRole={(role) => void handleSetRole(role)}
        onRemove={() => void handleRemoveMember()}
      />

      <GroupSettingsSheet
        open={showSettings}
        onClose={() => setShowSettings(false)}
        group={group}
        isAdmin={isAdmin}
        actionError={settingsError}
        savingEdit={savingEdit}
        archiving={archiving}
        leaving={leaving}
        deleting={deleting}
        onSaveDetails={(details) => void handleSaveDetails(details)}
        onToggleArchive={() => void handleToggleArchive()}
        onLeaveGroup={() => void handleLeaveGroup()}
        onDeleteGroup={() => void handleDeleteGroup()}
      />
    </div>
  );
}
