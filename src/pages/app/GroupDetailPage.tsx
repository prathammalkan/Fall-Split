import { lazy, Suspense, useEffect, useState, useCallback, useMemo } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import {
  Plus,
  IndianRupee,
  UserPlus,
  CheckSquare,
  Square,
  Trash2,
  X,
  ArrowRight,
  Archive,
  ArchiveRestore,
  LogOut,
  RefreshCw,
  Pencil,
  Users,
  Shield,
  ShieldOff,
  UserMinus,
  Download,
  Search,
  Bell,
  Check,
  Settings,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { supabase, db } from '../../lib/supabase';
import { readCache, writeCache, invalidateLedgerCaches, CacheKey } from '../../lib/pageCache';
import { formatINR } from '../../lib/formatINR';
import { simplifyDebts } from '../../lib/balances';
import { CATEGORIES } from '../../lib/categories';
import { parseLocalDate } from '../../lib/date';
import { toSafeErrorMessage } from '../../lib/errorMessages';
import { exportCsvDocument } from '../../lib/platform';
import { PageHeader } from '../../components/layout/PageHeader';
import { Avatar } from '../../components/ui/Avatar';
import { CategoryBadge, GroupBadge } from '../../components/ui/CategoryIcon';
import { Spinner } from '../../components/ui/Spinner';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { EmptyState } from '../../components/ui/EmptyState';
import { SheetDialog } from '../../components/ui/SheetDialog';
import { format } from 'date-fns';
import type { Group, GroupMember, Profile, Expense, SimplifiedDebt } from '../../types';

const ShareInviteModal = lazy(() =>
  import('../../components/ui/ShareInviteModal').then((m) => ({ default: m.ShareInviteModal }))
);

const EXPENSE_PAGE_SIZE = 30;

interface MemberBalanceEdge {
  from_user_id: string;
  to_user_id: string;
  amount_paise: number;
}

interface GroupDetailCache {
  group: Group;
  members: Array<GroupMember & { profile: Profile }>;
  expenses: Expense[];
  hasMoreExpenses: boolean;
  groupBalances: Array<{ other_user_id: string; net_paise: number }>;
  memberBalances: MemberBalanceEdge[];
}

function getNowIso(): string {
  return new Date().toISOString();
}

function sanitizeCsvCell(value: string): string {
  const neutralized = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${neutralized.replace(/"/g, '""')}"`;
}

function toGroupActionErrorMessage(error: unknown, fallback: string): string {
  const rawMessage =
    typeof error === 'object' && error !== null && 'message' in error
      ? String((error as { message: unknown }).message ?? '')
      : typeof error === 'string'
        ? error
        : '';
  if (
    /unsettled|balance|settle|admin|only|member|cannot|reminder/i.test(rawMessage) &&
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
  const [expenseLimit, setExpenseLimit] = useState(EXPENSE_PAGE_SIZE);
  const [hasMoreExpenses, setHasMoreExpenses] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [groupBalances, setGroupBalances] = useState<
    Array<{ other_user_id: string; net_paise: number }>
  >([]);
  const [memberBalances, setMemberBalances] = useState<MemberBalanceEdge[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [balanceError, setBalanceError] = useState<string | null>(null);
  const [showInviteModal, setShowInviteModal] = useState(false);

  // Filter / search state
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');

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
  const [showGroupControls, setShowGroupControls] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [controlError, setControlError] = useState<string | null>(null);
  const [showLeaveConfirm, setShowLeaveConfirm] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [leaveError, setLeaveError] = useState<string | null>(null);

  // Delete group controls
  const [showDeleteGroupConfirm, setShowDeleteGroupConfirm] = useState(false);
  const [deletingGroup, setDeletingGroup] = useState(false);
  const [deleteGroupError, setDeleteGroupError] = useState<string | null>(null);

  // Edit group modal
  const [showEditModal, setShowEditModal] = useState(false);
  const [editName, setEditName] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editType, setEditType] = useState<Group['type']>('trip');
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  // Add friend directly modal
  const [showAddFriendModal, setShowAddFriendModal] = useState(false);
  const [availableFriends, setAvailableFriends] = useState<Profile[]>([]);
  const [loadingFriends, setLoadingFriends] = useState(false);
  const [addingFriendId, setAddingFriendId] = useState<string | null>(null);
  const [addFriendError, setAddFriendError] = useState<string | null>(null);

  // Member management modal
  const [selectedMember, setSelectedMember] = useState<(GroupMember & { profile: Profile }) | null>(
    null
  );
  const [memberActionLoading, setMemberActionLoading] = useState(false);
  const [memberActionError, setMemberActionError] = useState<string | null>(null);

  // Payment reminder state (per friend ID)
  const [remindingFriendId, setRemindingFriendId] = useState<string | null>(null);
  const [remindedFriendIds, setRemindedFriendIds] = useState<Set<string>>(new Set());
  const [reminderError, setReminderError] = useState<string | null>(null);

  const load = useCallback(
    async (forceRefresh = false, targetLimit = EXPENSE_PAGE_SIZE) => {
      if (!groupId) return;
      const cacheUserId = user?.id ?? '';
      const cached =
        cacheUserId && targetLimit === EXPENSE_PAGE_SIZE
          ? readCache<GroupDetailCache>(cacheUserId, CacheKey.groupDetail(groupId))
          : { data: null, isStale: true };

      if (cached.data !== null) {
        setGroup(cached.data.group);
        setMembers(cached.data.members);
        setExpenses(cached.data.expenses);
        setHasMoreExpenses(Boolean(cached.data.hasMoreExpenses));
        setGroupBalances(cached.data.groupBalances);
        setMemberBalances(cached.data.memberBalances ?? []);
        setLoading(false);
        if (!cached.isStale && !forceRefresh) {
          return;
        }
        setRefreshing(true);
      } else if (targetLimit === EXPENSE_PAGE_SIZE) {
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

        const memberBalancesPromise: Promise<{ data: unknown; error: unknown }> =
          typeof db?.rpc === 'function'
            ? Promise.resolve(db.rpc('get_group_member_balances', { p_group_id: groupId })).catch(
                () => ({
                  data: null,
                  error: null,
                })
              )
            : Promise.resolve({ data: null, error: null });

        const [groupResult, membersResult, expensesResult, balancesResult, memberBalancesResult] =
          await Promise.all([
            supabase.from('groups').select('*').eq('id', groupId).single(),
            supabase
              .from('group_members')
              .select('*, profile:user_id (id, display_name, avatar_url, username)')
              .eq('group_id', groupId)
              .is('removed_at', null),
            supabase
              .from('expenses')
              .select('id, title, amount_paise, expense_date, status, creator_id, category')
              .eq('group_id', groupId)
              .in('status', ['active', 'confirmed', 'pending_approval', 'disputed'])
              .order('expense_date', { ascending: false })
              .limit(targetLimit + 1),
            balancesPromise,
            memberBalancesPromise,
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
        const rawExpenses = (e ?? []) as Expense[];
        const nextHasMore = rawExpenses.length > targetLimit;
        const typedExpenses = nextHasMore ? rawExpenses.slice(0, targetLimit) : rawExpenses;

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

        const typedMemberBalances = memberBalancesResult?.error
          ? []
          : ((memberBalancesResult?.data ?? []) as Array<Partial<MemberBalanceEdge>>)
              .map((row) => ({
                from_user_id: String(row.from_user_id ?? ''),
                to_user_id: String(row.to_user_id ?? ''),
                amount_paise: Number(row.amount_paise ?? 0),
              }))
              .filter(
                (row) =>
                  row.from_user_id.length > 0 &&
                  row.to_user_id.length > 0 &&
                  row.from_user_id !== row.to_user_id &&
                  Number.isSafeInteger(row.amount_paise) &&
                  row.amount_paise !== 0
              );

        setGroup(g);
        setMembers(typedMembers);
        setExpenses(typedExpenses);
        setHasMoreExpenses(nextHasMore);
        setGroupBalances(typedBalances);
        setMemberBalances(typedMemberBalances);

        if (cacheUserId) {
          writeCache<GroupDetailCache>(cacheUserId, CacheKey.groupDetail(groupId), {
            group: g,
            members: typedMembers,
            expenses: typedExpenses,
            hasMoreExpenses: nextHasMore,
            groupBalances: typedBalances,
            memberBalances: typedMemberBalances,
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
        setLoadingMore(false);
      }
    },
    [groupId, user?.id]
  );

  useEffect(() => {
    const timer = Promise.resolve().then(() => {
      void load(false, EXPENSE_PAGE_SIZE);
    });
    void timer;
  }, [load]);

  const userId = user?.id;

  // Full-group debt simplification via get_group_member_balances + simplifyDebts,
  // with graceful fallback to caller's pairwise balances from get_group_balances.
  const simplifiedDebts = useMemo<SimplifiedDebt[]>(() => {
    if (memberBalances.length > 0) {
      const netMap = new Map<string, number>();
      for (const edge of memberBalances) {
        netMap.set(edge.from_user_id, (netMap.get(edge.from_user_id) ?? 0) - edge.amount_paise);
        netMap.set(edge.to_user_id, (netMap.get(edge.to_user_id) ?? 0) + edge.amount_paise);
      }
      const balances = Array.from(netMap.entries())
        .filter(([, netPaise]) => netPaise !== 0)
        .map(([memberId, netPaise]) => ({ userId: memberId, netPaise }));
      if (balances.length > 0) {
        try {
          return simplifyDebts(balances).sort((a, b) => b.amountPaise - a.amountPaise);
        } catch {
          // Fall through to pairwise fallback if server rows fail invariant check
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
  }, [memberBalances, groupBalances, userId]);

  const memberProfileMap = useMemo(() => {
    const map = new Map<string, Profile>();
    for (const m of members) {
      if (m.profile) map.set(m.user_id, m.profile);
    }
    return map;
  }, [members]);

  const callerBalanceByMember = useMemo(() => {
    const map = new Map<string, number>();
    for (const b of groupBalances) {
      map.set(b.other_user_id, b.net_paise);
    }
    return map;
  }, [groupBalances]);

  const memberHasUnsettledBalance = useCallback(
    (targetUserId: string) => {
      if (
        memberBalances.some(
          (edge) =>
            (edge.from_user_id === targetUserId || edge.to_user_id === targetUserId) &&
            edge.amount_paise !== 0
        )
      ) {
        return true;
      }
      const callerPairNet = callerBalanceByMember.get(targetUserId) ?? 0;
      return callerPairNet !== 0;
    },
    [memberBalances, callerBalanceByMember]
  );

  const myNetPaise = useMemo(() => {
    if (!userId) return 0;
    return groupBalances
      .filter((b) => b.other_user_id !== userId)
      .reduce((sum, b) => sum + b.net_paise, 0);
  }, [groupBalances, userId]);

  const availableCategories = useMemo(() => {
    const seen = new Set<string>(CATEGORIES);
    const extras: string[] = [];
    for (const exp of expenses) {
      if (exp.category && !seen.has(exp.category)) {
        seen.add(exp.category);
        extras.push(exp.category);
      }
    }
    return [...CATEGORIES, ...extras];
  }, [expenses]);

  const filteredExpenses = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return expenses.filter((exp) => {
      if (categoryFilter !== 'all' && exp.category !== categoryFilter) {
        return false;
      }
      if (q) {
        const titleMatch = exp.title.toLowerCase().includes(q);
        const catMatch = exp.category?.toLowerCase().includes(q) ?? false;
        if (!titleMatch && !catMatch) return false;
      }
      return true;
    });
  }, [expenses, searchQuery, categoryFilter]);

  const ownedExpenseIds = filteredExpenses
    .filter((e) => e.creator_id === user?.id)
    .map((e) => e.id);

  const handleLoadMore = async () => {
    if (loadingMore || !hasMoreExpenses) return;
    const nextLimit = expenseLimit + EXPENSE_PAGE_SIZE;
    setLoadingMore(true);
    setExpenseLimit(nextLimit);
    await load(true, nextLimit);
  };

  const exportCSV = () => {
    if (!group) return;
    const headers = ['Date', 'Title', 'Category', 'Status', 'Amount (INR)'];
    const rows = filteredExpenses.map((exp) => [
      sanitizeCsvCell(exp.expense_date.substring(0, 10)),
      sanitizeCsvCell(exp.title),
      sanitizeCsvCell(exp.category ?? ''),
      sanitizeCsvCell(exp.status),
      (exp.amount_paise / 100).toFixed(2),
    ]);
    const csv = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const slug = group.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '');
    void exportCsvDocument(
      `fall-split-${slug || 'group'}-${getNowIso().substring(0, 10)}.csv`,
      csv
    );
  };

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
      await load(true, expenseLimit);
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
        prev ? { ...prev, archived_at: nextArchived ? getNowIso() : null } : prev
      );
      if (user?.id) invalidateLedgerCaches(user.id);
      await load(true, expenseLimit);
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

  const handleDeleteGroup = async () => {
    if (!group || deletingGroup || typeof db?.rpc !== 'function') return;
    setDeletingGroup(true);
    setDeleteGroupError(null);
    try {
      const { error: rpcError } = await db.rpc('delete_group', {
        p_group_id: group.id,
      });
      if (rpcError) throw rpcError;
      setShowDeleteGroupConfirm(false);
      if (user?.id) invalidateLedgerCaches(user.id);
      navigate('/groups');
    } catch (err) {
      setDeleteGroupError(
        toGroupActionErrorMessage(
          err,
          'Could not delete this group. Settle any open balances and try again.'
        )
      );
    } finally {
      setDeletingGroup(false);
    }
  };

  const openEditGroupModal = () => {
    if (!group) return;
    setEditName(group.name);
    setEditDescription(group.description ?? '');
    setEditType(group.type);
    setEditError(null);
    setShowEditModal(true);
  };

  const handleSaveGroupDetails = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!group || savingEdit || typeof db?.rpc !== 'function') return;
    const cleanName = editName.trim();
    if (!cleanName) {
      setEditError('Group name is required.');
      return;
    }
    setSavingEdit(true);
    setEditError(null);
    try {
      const { error: rpcError } = await db.rpc('update_group_details', {
        p_group_id: group.id,
        p_name: cleanName,
        p_description: editDescription.trim() || null,
        p_type: editType,
      });
      if (rpcError) throw rpcError;
      setShowEditModal(false);
      if (user?.id) invalidateLedgerCaches(user.id);
      await load(true, expenseLimit);
    } catch (err) {
      setEditError(toGroupActionErrorMessage(err, 'Could not update group details.'));
    } finally {
      setSavingEdit(false);
    }
  };

  const openAddFriendModal = async () => {
    if (!user) return;
    setShowAddFriendModal(true);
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
      const friendIds = ((reqData ?? []) as Array<{ sender_id: string; receiver_id: string }>)
        .map((r) => (r.sender_id === user.id ? r.receiver_id : r.sender_id))
        .filter((id) => id && !existingIds.has(id));

      if (friendIds.length === 0) {
        setAvailableFriends([]);
        return;
      }

      const { data: profData, error: profErr } = await supabase
        .from('discoverable_profiles')
        .select('id, username, display_name, avatar_url')
        .in('id', friendIds);
      if (profErr) throw profErr;

      setAvailableFriends(
        ((profData ?? []) as unknown as Profile[]).sort((a, b) =>
          a.display_name.localeCompare(b.display_name)
        )
      );
    } catch (err) {
      setAddFriendError(toSafeErrorMessage(err, 'Could not load your friends list.'));
    } finally {
      setLoadingFriends(false);
    }
  };

  const handleAddFriendToGroup = async (friendId: string) => {
    if (!group || addingFriendId || typeof db?.rpc !== 'function') return;
    setAddingFriendId(friendId);
    setAddFriendError(null);
    try {
      const { error: rpcError } = await db.rpc('add_friend_to_group', {
        p_group_id: group.id,
        p_friend_id: friendId,
      });
      if (rpcError) throw rpcError;
      setAvailableFriends((prev) => prev.filter((f) => f.id !== friendId));
      if (user?.id) invalidateLedgerCaches(user.id);
      await load(true, expenseLimit);
    } catch (err) {
      setAddFriendError(toGroupActionErrorMessage(err, 'Could not add friend to group.'));
    } finally {
      setAddingFriendId(null);
    }
  };

  const handleSetMemberRole = async (nextRole: 'admin' | 'member') => {
    if (!group || !selectedMember || memberActionLoading || typeof db?.rpc !== 'function') return;
    setMemberActionLoading(true);
    setMemberActionError(null);
    try {
      const { error: rpcError } = await db.rpc('set_group_member_role', {
        p_group_id: group.id,
        p_member_id: selectedMember.user_id,
        p_role: nextRole,
      });
      if (rpcError) throw rpcError;
      setSelectedMember(null);
      if (user?.id) invalidateLedgerCaches(user.id);
      await load(true, expenseLimit);
    } catch (err) {
      setMemberActionError(toGroupActionErrorMessage(err, 'Could not update member role.'));
    } finally {
      setMemberActionLoading(false);
    }
  };

  const handleRemoveMember = async () => {
    if (!group || !selectedMember || memberActionLoading || typeof db?.rpc !== 'function') return;
    setMemberActionLoading(true);
    setMemberActionError(null);
    try {
      const { error: rpcError } = await db.rpc('remove_group_member', {
        p_group_id: group.id,
        p_member_id: selectedMember.user_id,
      });
      if (rpcError) throw rpcError;
      setSelectedMember(null);
      if (user?.id) invalidateLedgerCaches(user.id);
      await load(true, expenseLimit);
    } catch (err) {
      setMemberActionError(
        toGroupActionErrorMessage(
          err,
          'Could not remove member. Members with unsettled balances cannot be removed.'
        )
      );
    } finally {
      setMemberActionLoading(false);
    }
  };

  const handleSendGroupReminder = async (friendId: string) => {
    if (!group || remindingFriendId || remindedFriendIds.has(friendId)) return;
    if (typeof db?.rpc !== 'function') return;
    setRemindingFriendId(friendId);
    setReminderError(null);
    try {
      const { error: rpcErr } = await db.rpc('send_payment_reminder', {
        p_friend_id: friendId,
        p_group_id: group.id,
      });
      if (rpcErr) {
        const rawMsg =
          typeof rpcErr === 'object' && rpcErr !== null && 'message' in rpcErr
            ? String((rpcErr as { message: unknown }).message ?? '')
            : typeof rpcErr === 'string'
              ? rpcErr
              : '';
        if (/reminder already sent|recently|cooldown|12 hour/i.test(rawMsg)) {
          setReminderError('Reminder already sent recently. You can send another in 12 hours.');
          setRemindedFriendIds((prev) => new Set(prev).add(friendId));
        } else {
          setReminderError(
            toGroupActionErrorMessage(rpcErr, 'Could not send payment reminder. Please try again.')
          );
        }
        return;
      }
      setRemindedFriendIds((prev) => new Set(prev).add(friendId));
    } catch (err) {
      setReminderError(
        toGroupActionErrorMessage(err, 'Could not send payment reminder. Please try again.')
      );
    } finally {
      setRemindingFriendId(null);
    }
  };

  if (loading) {
    return (
      <div>
        <PageHeader title="Group" back />
        <div
          className="page-content space-y-4 pt-4"
          role="status"
          aria-label="Loading group details"
        >
          <div className="card space-y-3">
            <div className="skeleton h-4 w-32" />
            <div className="skeleton h-8 w-44" />
            <div className="skeleton h-3 w-28" />
          </div>
          <div className="card space-y-2">
            <div className="skeleton h-4 w-24" />
            <div className="flex gap-2">
              <div className="skeleton h-8 w-24 rounded-full" />
              <div className="skeleton h-8 w-24 rounded-full" />
            </div>
          </div>
          <div className="card space-y-3">
            <div className="skeleton h-10 w-full" />
            <div className="skeleton h-10 w-full" />
          </div>
        </div>
      </div>
    );
  }

  if (error || !group)
    return (
      <div className="p-4">
        <ErrorMessage
          message={error ?? 'Group not found.'}
          retry={
            error === 'Group details could not be loaded. Please try again.'
              ? () => void load(true, expenseLimit)
              : undefined
          }
        />
      </div>
    );

  const confirmedExpenses = expenses.filter(
    (e) => e.status === 'active' || e.status === 'confirmed'
  );
  const confirmedTotalPaise = confirmedExpenses.reduce((a, e) => a + e.amount_paise, 0);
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
            <button
              type="button"
              onClick={() => void load(true, expenseLimit)}
              className="btn-ghost min-h-10 rounded-full p-2"
              aria-label="Refresh group"
              disabled={refreshing}
            >
              <RefreshCw size={18} className={refreshing ? 'animate-spin' : ''} />
            </button>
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
              onClick={() => setShowGroupControls((prev) => !prev)}
              className="btn-ghost min-h-10 rounded-full p-2"
              aria-label="Group settings"
              aria-expanded={showGroupControls}
            >
              <Settings size={18} aria-hidden="true" />
            </button>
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

        {/* Group Controls (tucked cleanly behind Group settings gear) */}
        {showGroupControls && (
          <div
            className="card flex flex-wrap items-center gap-2"
            aria-label="Group controls"
          >
            {isAdmin && (
              <>
                <button
                  type="button"
                  onClick={openEditGroupModal}
                  className="btn-secondary inline-flex min-h-9 items-center gap-1.5 px-3 py-1.5 text-xs"
                >
                  <Pencil size={14} aria-hidden="true" />
                  Edit group
                </button>
                <button
                  type="button"
                  onClick={() => void openAddFriendModal()}
                  className="btn-secondary inline-flex min-h-9 items-center gap-1.5 px-3 py-1.5 text-xs"
                >
                  <Users size={14} aria-hidden="true" />
                  Add friend
                </button>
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
                <button
                  type="button"
                  onClick={() => {
                    setDeleteGroupError(null);
                    setShowDeleteGroupConfirm(true);
                  }}
                  className="btn-secondary inline-flex min-h-9 items-center gap-1.5 px-3 py-1.5 text-xs text-[rgb(var(--color-negative))]"
                >
                  <Trash2 size={14} aria-hidden="true" />
                  Delete group
                </button>
              </>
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
        )}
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

        <div>
          <p className="section-title mb-2">Members ({members.length})</p>
          <div className="flex flex-wrap gap-2">
            {members.map((m) => {
              const displayName = m.profile?.display_name ?? 'Member';
              const callerNetWithMember = callerBalanceByMember.get(m.user_id) ?? 0;
              const canManageMember = isAdmin && m.user_id !== user?.id;
              const isReminded = remindedFriendIds.has(m.user_id);
              const isReminding = remindingFriendId === m.user_id;

              return (
                <div
                  key={m.user_id}
                  className="bg-tertiary flex items-center gap-1.5 rounded-full px-3 py-1.5"
                >
                  {canManageMember ? (
                    <button
                      type="button"
                      onClick={() => {
                        setMemberActionError(null);
                        setSelectedMember(m);
                      }}
                      className="flex items-center gap-1.5 text-left hover:underline"
                      aria-label={`Manage ${displayName}`}
                    >
                      <Avatar src={m.profile?.avatar_url} name={displayName} size={20} />
                      <span className="text-primary text-xs font-medium">{displayName}</span>
                      {m.role === 'admin' && (
                        <span className="text-muted text-[10px] font-semibold">Admin</span>
                      )}
                    </button>
                  ) : (
                    <div className="flex items-center gap-1.5">
                      <Avatar src={m.profile?.avatar_url} name={displayName} size={20} />
                      <span className="text-primary text-xs">{displayName}</span>
                      {m.role === 'admin' && (
                        <span className="text-muted text-[10px] font-semibold">Admin</span>
                      )}
                    </div>
                  )}

                  {m.user_id !== user?.id && callerNetWithMember > 0 && (
                    <button
                      type="button"
                      disabled={isReminding || isReminded}
                      onClick={() => void handleSendGroupReminder(m.user_id)}
                      aria-label={`Remind ${displayName}`}
                      className="ml-1 inline-flex min-h-6 items-center gap-1 rounded-full bg-[rgb(var(--color-accent)/0.14)] px-2 py-0.5 text-[11px] font-medium text-[rgb(var(--color-accent))] disabled:opacity-60"
                    >
                      {isReminded ? (
                        <>
                          <Check size={11} aria-hidden="true" />
                          Sent
                        </>
                      ) : (
                        <>
                          <Bell size={11} aria-hidden="true" />
                          {isReminding ? 'Sending…' : 'Remind'}
                        </>
                      )}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
          {reminderError && (
            <div className="mt-2">
              <ErrorMessage message={reminderError} />
            </div>
          )}
        </div>

        {/* Group Ledger Hero */}
        <div className="balance-hero">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex min-w-0 items-center gap-3">
              <GroupBadge type={group.type} size={40} />
              <div className="min-w-0">
                <p className="text-xs font-medium whitespace-nowrap text-white/65">Group expenses</p>
                <p className="text-[26px] leading-tight font-extrabold tracking-[-0.03em] text-white tabular-nums">
                  {formatINR(confirmedTotalPaise)}
                </p>
              </div>
            </div>
            <span
              className={`rounded-full px-2.5 py-1 text-[11px] font-semibold whitespace-nowrap tabular-nums ${
                myNetPaise > 0
                  ? 'bg-emerald-500/20 text-emerald-300'
                  : myNetPaise < 0
                    ? 'bg-rose-500/20 text-rose-300'
                    : 'bg-white/12 text-white/75'
              }`}
            >
              Your net in this group:{' '}
              {myNetPaise > 0
                ? `+${formatINR(myNetPaise)}`
                : myNetPaise < 0
                  ? `-${formatINR(Math.abs(myNetPaise))}`
                  : 'Settled'}
            </span>
          </div>
          <p className="mt-3 border-t border-white/10 pt-2.5 text-xs text-white/60">
            {confirmedExpenses.length} expense{confirmedExpenses.length !== 1 ? 's' : ''}
          </p>
        </div>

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
              <span className="text-muted text-[11px]">Simplified on device</span>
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
                const debtorOwesYou = debt.toUserId === user?.id;
                const debtorReminded = remindedFriendIds.has(debt.fromUserId);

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
                      {debtorOwesYou && (
                        <button
                          type="button"
                          disabled={remindingFriendId === debt.fromUserId || debtorReminded}
                          onClick={() => void handleSendGroupReminder(debt.fromUserId)}
                          className="font-semibold text-[rgb(var(--color-pending))] hover:underline disabled:opacity-60"
                        >
                          {debtorReminded ? 'Nudged' : 'Nudge'}
                        </button>
                      )}
                      {targetFriendId && (
                        <Link
                          to={`/friends/${targetFriendId}?settle=1&amount=${(debt.amountPaise / 100).toFixed(2)}&groupId=${group.id}`}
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
            <div className="flex items-center gap-2">
              {expenses.length > 0 && (
                <button
                  type="button"
                  onClick={exportCSV}
                  className="btn-secondary inline-flex min-h-8 items-center gap-1.5 px-2.5 py-1 text-xs"
                  aria-label="Export group expenses as CSV"
                >
                  <Download size={14} aria-hidden="true" /> Export CSV
                </button>
              )}
              {(ownedExpenseIds.length > 0 || selectMode) && (
                <>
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
                </>
              )}
            </div>
          </div>

          {expenses.length > 0 && (
            <div className="mb-3 flex flex-col gap-2 sm:flex-row">
              <div className="relative flex-1">
                <Search
                  size={15}
                  className="text-muted absolute top-1/2 left-3 -translate-y-1/2"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search group expenses…"
                  aria-label="Search group expenses"
                  className="input pl-9"
                />
              </div>
              <select
                value={categoryFilter}
                onChange={(e) => setCategoryFilter(e.target.value)}
                aria-label="Filter by category"
                className="input sm:w-44"
              >
                <option value="all">All categories</option>
                {availableCategories.map((cat) => (
                  <option key={cat} value={cat}>
                    {cat}
                  </option>
                ))}
              </select>
            </div>
          )}

          {selectMode && ownedExpenseIds.length > 0 && (
            <div className="mb-2 flex items-center justify-between">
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

          {expenses.length === 0 ? (
            <EmptyState
              icon={IndianRupee}
              title="No expenses"
              description="Add the first expense for this group"
            />
          ) : filteredExpenses.length === 0 ? (
            <div className="card py-6 text-center">
              <p className="text-secondary text-sm font-medium">
                No expenses match your current filter.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="card overflow-hidden p-0">
                {filteredExpenses.map((e) => {
                  const isOwned = e.creator_id === user?.id;
                  if (selectMode) {
                    return (
                      <button
                        key={e.id}
                        type="button"
                        disabled={!isOwned}
                        onClick={() => isOwned && toggleSelect(e.id)}
                        className={`fs-list-item w-full text-left ${!isOwned ? 'opacity-50' : ''}`}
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
                            {e.category ? ` · ${e.category}` : ''}
                          </p>
                        </div>
                        <p className="text-primary text-sm font-semibold tabular-nums">
                          {formatINR(e.amount_paise)}
                        </p>
                      </button>
                    );
                  }
                  return (
                    <Link key={e.id} to={`/expenses/${e.id}`} className="fs-list-item">
                      <CategoryBadge category={e.category} size={36} />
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
                          {e.category ? ` · ${e.category}` : ''}
                        </p>
                      </div>
                      <p className="text-primary text-sm font-semibold tabular-nums">
                        {formatINR(e.amount_paise)}
                      </p>
                    </Link>
                  );
                })}
              </div>

              {hasMoreExpenses && (
                <button
                  type="button"
                  onClick={() => void handleLoadMore()}
                  disabled={loadingMore}
                  className="btn-secondary w-full text-xs"
                >
                  {loadingMore ? 'Loading more…' : 'Load more'}
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      <Suspense fallback={null}>
        {showInviteModal && (
          <ShareInviteModal
            type="group"
            groupId={group.id}
            onClose={() => setShowInviteModal(false)}
          />
        )}
      </Suspense>

      {/* Edit Group Details Dialog */}
      {showEditModal && (
        <SheetDialog
          title="Edit group details"
          onClose={() => !savingEdit && setShowEditModal(false)}
        >
          <form onSubmit={(e) => void handleSaveGroupDetails(e)} className="space-y-4 p-6">
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-primary text-base font-semibold">Edit group details</h2>
              <button
                type="button"
                onClick={() => setShowEditModal(false)}
                disabled={savingEdit}
                className="btn-ghost rounded-full p-1"
                aria-label="Close edit group dialog"
              >
                <X size={18} />
              </button>
            </div>

            <div className="space-y-3">
              <div>
                <label
                  htmlFor="edit-group-name"
                  className="text-secondary mb-1 block text-xs font-medium"
                >
                  Group name
                </label>
                <input
                  id="edit-group-name"
                  type="text"
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                  maxLength={60}
                  className="input"
                  required
                />
              </div>

              <div>
                <label
                  htmlFor="edit-group-description"
                  className="text-secondary mb-1 block text-xs font-medium"
                >
                  Description
                </label>
                <textarea
                  id="edit-group-description"
                  value={editDescription}
                  onChange={(e) => setEditDescription(e.target.value)}
                  maxLength={240}
                  rows={2}
                  className="input"
                />
              </div>

              <div>
                <label
                  htmlFor="edit-group-type"
                  className="text-secondary mb-1 block text-xs font-medium"
                >
                  Group type
                </label>
                <select
                  id="edit-group-type"
                  value={editType}
                  onChange={(e) => setEditType(e.target.value as Group['type'])}
                  className="input"
                >
                  <option value="trip">Trip</option>
                  <option value="household">Household</option>
                  <option value="event">Event</option>
                  <option value="custom">Custom</option>
                </select>
              </div>
            </div>

            {editError && <ErrorMessage message={editError} />}

            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => setShowEditModal(false)}
                disabled={savingEdit}
                className="btn-secondary flex-1"
              >
                Cancel
              </button>
              <button type="submit" disabled={savingEdit} className="btn-primary flex-1">
                {savingEdit ? 'Saving…' : 'Save details'}
              </button>
            </div>
          </form>
        </SheetDialog>
      )}

      {/* Add Friend Directly Dialog */}
      {showAddFriendModal && (
        <SheetDialog
          title="Add friend to group"
          onClose={() => !addingFriendId && setShowAddFriendModal(false)}
        >
          <div className="space-y-4 p-6">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h2 className="text-primary text-base font-semibold">Add friend to group</h2>
                <p className="text-muted text-xs">
                  Add an existing friend directly without an invite link.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowAddFriendModal(false)}
                disabled={Boolean(addingFriendId)}
                className="btn-ghost rounded-full p-1"
                aria-label="Close add friend dialog"
              >
                <X size={18} />
              </button>
            </div>

            {addFriendError && <ErrorMessage message={addFriendError} />}

            {loadingFriends ? (
              <div className="flex justify-center py-6">
                <Spinner size={24} />
              </div>
            ) : availableFriends.length === 0 ? (
              <p className="text-muted py-4 text-center text-sm">
                All of your accepted friends are already in this group.
              </p>
            ) : (
              <ul className="divide-y divide-[rgb(var(--color-border))]">
                {availableFriends.map((friend) => (
                  <li key={friend.id} className="flex items-center justify-between gap-3 py-2.5">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <Avatar src={friend.avatar_url} name={friend.display_name} size={32} />
                      <div className="min-w-0">
                        <p className="text-primary truncate text-sm font-medium">
                          {friend.display_name}
                        </p>
                        <p className="text-muted truncate text-xs">@{friend.username}</p>
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={addingFriendId !== null}
                      onClick={() => void handleAddFriendToGroup(friend.id)}
                      className="btn-primary min-h-9 px-3 py-1.5 text-xs"
                    >
                      {addingFriendId === friend.id ? 'Adding…' : 'Add'}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </SheetDialog>
      )}

      {/* Manage Member Dialog (Admin) */}
      {selectedMember && (
        <SheetDialog
          title={`Manage ${selectedMember.profile?.display_name ?? 'Member'}`}
          onClose={() => !memberActionLoading && setSelectedMember(null)}
        >
          <div className="space-y-4 p-6">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <Avatar
                  src={selectedMember.profile?.avatar_url}
                  name={selectedMember.profile?.display_name ?? 'Member'}
                  size={40}
                />
                <div>
                  <h2 className="text-primary text-base font-semibold">
                    {selectedMember.profile?.display_name ?? 'Member'}
                  </h2>
                  <p className="text-muted text-xs">
                    Current role: {selectedMember.role === 'admin' ? 'Admin' : 'Member'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedMember(null)}
                disabled={memberActionLoading}
                className="btn-ghost rounded-full p-1"
                aria-label="Close member management dialog"
              >
                <X size={18} />
              </button>
            </div>

            {memberHasUnsettledBalance(selectedMember.user_id) && (
              <div className="rounded-xl border border-[rgb(var(--color-pending)/0.35)] bg-[rgb(var(--color-pending)/0.08)] p-3 text-xs text-[rgb(var(--color-pending))]">
                This member has an unsettled balance in this group and cannot be removed until
                settled.
              </div>
            )}

            {memberActionError && <ErrorMessage message={memberActionError} />}

            <div className="space-y-2">
              {selectedMember.role === 'member' ? (
                <button
                  type="button"
                  disabled={memberActionLoading}
                  onClick={() => void handleSetMemberRole('admin')}
                  className="btn-secondary w-full justify-start text-sm"
                >
                  <Shield size={16} aria-hidden="true" />
                  Promote to admin
                </button>
              ) : (
                <button
                  type="button"
                  disabled={memberActionLoading}
                  onClick={() => void handleSetMemberRole('member')}
                  className="btn-secondary w-full justify-start text-sm"
                >
                  <ShieldOff size={16} aria-hidden="true" />
                  Demote to member
                </button>
              )}

              <button
                type="button"
                disabled={memberActionLoading || memberHasUnsettledBalance(selectedMember.user_id)}
                onClick={() => void handleRemoveMember()}
                className="btn-danger w-full justify-start text-sm disabled:opacity-50"
              >
                <UserMinus size={16} aria-hidden="true" />
                {memberActionLoading ? 'Updating…' : 'Remove from group'}
              </button>
            </div>
          </div>
        </SheetDialog>
      )}

      {/* Delete group confirmation dialog */}
      {showDeleteGroupConfirm && (
        <SheetDialog
          title="Delete group"
          onClose={() => !deletingGroup && setShowDeleteGroupConfirm(false)}
        >
          <div className="space-y-4 p-6">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-full bg-[rgb(var(--color-negative)/0.1)]">
                <Trash2 size={20} className="text-[rgb(var(--color-negative))]" />
              </div>
              <div>
                <h2 className="text-primary text-base font-semibold">Delete {group.name}?</h2>
                <p className="text-muted text-sm">
                  This permanently deletes the group when all balances are settled.
                </p>
              </div>
            </div>

            {deleteGroupError && <ErrorMessage message={deleteGroupError} />}

            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => setShowDeleteGroupConfirm(false)}
                disabled={deletingGroup}
                className="btn-secondary flex-1"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleDeleteGroup()}
                disabled={deletingGroup}
                className="btn-danger flex-1"
              >
                {deletingGroup ? 'Deleting…' : 'Confirm delete'}
              </button>
            </div>
          </div>
        </SheetDialog>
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
